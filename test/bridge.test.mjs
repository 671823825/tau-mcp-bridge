import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { build } from "esbuild";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "tau-bridge-unit-"));

try {
  // Compile TS modules with esbuild for fast native Node execution
  const bundleBackend = path.join(tmpRoot, "backend.mjs");
  const bundleRouter = path.join(tmpRoot, "router.mjs");
  const bundleConfig = path.join(tmpRoot, "config-file.mjs");
  const bundleTables = path.join(tmpRoot, "tables.mjs");
  const bundleNodes = path.join(tmpRoot, "nodes.mjs");

  const commonMockPlugins = {
    name: "mock-tau-plugins",
    setup(builder) {
      builder.onResolve({ filter: /^@tau\/plugins(\/backend)?$/ }, (args) => ({
        path: args.path,
        namespace: "mock-tau",
      }));
      builder.onLoad({ filter: /.*/, namespace: "mock-tau" }, () => ({
        contents: `
          export class PluginConflictError extends Error {
            constructor(msg = "Conflict") { super(msg); this.name = "PluginConflictError"; }
          }
          export class PluginPermissionError extends Error {
            constructor(permission, reason) { super(permission + ":" + reason); this.permission = permission; this.reason = reason; }
          }
          export function defineBackend(b) { return b; }
        `,
        loader: "js",
      }));
    },
  };

  await build({
    entryPoints: ["src/backend.ts"],
    outfile: bundleBackend,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "es2022",
    plugins: [commonMockPlugins],
  });
  await build({
    entryPoints: ["src/router.ts"],
    outfile: bundleRouter,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    plugins: [commonMockPlugins],
  });
  await build({
    entryPoints: ["src/lib/config-file.ts"],
    outfile: bundleConfig,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "es2022",
  });
  await build({
    entryPoints: ["src/actions/tables.ts"],
    outfile: bundleTables,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    plugins: [commonMockPlugins],
  });
  await build({
    entryPoints: ["src/lib/nodes.ts"],
    outfile: bundleNodes,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    plugins: [commonMockPlugins],
  });

  const { startBridgeServer } = await import(pathToFileURL(bundleBackend).href);
  const { handleBridgeAction } = await import(pathToFileURL(bundleRouter).href);
  const { writeBridgeConfigAtomic, tightenConfigFilePermissions } = await import(
    pathToFileURL(bundleConfig).href
  );
  const { convertCell, createTableWithInvoker } = await import(pathToFileURL(bundleTables).href);
  const { markdownToTauNodes } = await import(pathToFileURL(bundleNodes).href);

  /* ================================================================ */
  /* 1. Issue #1-1: 正文条件写入修订校验，严禁覆盖并发修改              */
  /* ================================================================ */
  {
    const articles = new Map([
      [
        "a1",
        {
          id: "a1",
          revision: "meta-1",
          title: "原题",
          tags: [],
          wordCount: 5,
          pinned: false,
          contentRef: "c1",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    ]);
    const contents = new Map([
      [
        "c1",
        {
          ref: "c1",
          revision: "rev-2",
          markdown: "用户刚保存的新正文 B",
          nodes: [{ type: "paragraph", children: [{ text: "新正文 B" }] }],
          contracts: { "k1": { version: 1 } },
          wordCount: 8,
          updatedAt: 2,
        },
      ],
    ]);
    let editCalls = 0;
    let lastEditOp = null;
    let lastEditContracts = undefined;

    const mockPlugin = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-test",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      data: {
        articles: {
          get: async (id) => articles.get(id) ?? null,
          update: async (id, patch, opts) => {
            const cur = articles.get(id);
            if (cur.revision !== opts.expectedRevision) throw new Error("META_CONFLICT");
            const next = { ...cur, ...patch, revision: "meta-2" };
            articles.set(id, next);
            return next;
          },
        },
      },
      content: {
        read: async (ref, opts) => {
          const c = contents.get(ref);
          if (!c) return null;
          return opts?.format === "nodes" ? { ...c } : { ...c };
        },
        edit: async (ref, edit, opts) => {
          editCalls += 1;
          lastEditOp = edit.op;
          lastEditContracts = edit.content?.contracts;
          const cur = contents.get(ref);
          if (opts.expectedRevision !== cur.revision) {
            const err = new Error("CONFLICT");
            err.name = "PluginConflictError";
            throw err;
          }
          cur.revision = "rev-3";
          if (edit.content?.markdown !== undefined) cur.markdown = edit.content.markdown;
          return { revision: "rev-3" };
        },
      },
    };
    const ctx = { plugin: mockPlugin, signal: new AbortController().signal };

    // 1a. 未传 contentRevision 执行 replaceAll 必须报错
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", markdown: "盲覆盖", mode: "replaceAll" },
          { pluginVersion: "1.1.0" },
        ),
      /contentRevision/,
    );
    assert.equal(editCalls, 0);

    // 1b. 传过期 rev-1 执行 replaceAll 必须冲突拒绝，不能覆盖 rev-2
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", markdown: "旧稿覆盖", mode: "replaceAll", contentRevision: "rev-1" },
          { pluginVersion: "1.1.0" },
        ),
      /CONFLICT/,
    );
    assert.equal(contents.get("c1").markdown, "用户刚保存的新正文 B");

    // 1c. Issue #1-2: 非法 mode="appned" 连带 title 更新，必须零写入报错
    const beforeMetaCalls = articles.get("a1").title;
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", title: "不该被修改的标题", markdown: "追加", mode: "appned" },
          { pluginVersion: "1.1.0" },
        ),
      /非法/,
    );
    assert.equal(articles.get("a1").title, beforeMetaCalls);
    assert.equal(editCalls, 1); // 只有刚才 1b 校验失败的那次，1c 没有进入 edit

    // 1d. content_edit 节点级操作必须传驼峰 op: "replaceAll" 并保留 contracts
    await handleBridgeAction(
      ctx,
      "content_edit",
      {
        kind: "article",
        id: "a1",
        operation: "replace_text",
        find: "新正文 B",
        replace: "已精准编辑 B",
        contentRevision: "rev-2",
      },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(lastEditOp, "replaceAll");
    assert.deepEqual(lastEditContracts, { k1: { version: 1 } });

    console.log("  [OK] Issue #1-1 & #1-2 & content_edit op/contracts passed.");
  }

  /* ================================================================ */
  /* 2. Issue #1-3: 配置文件原子写入与权限收紧                          */
  /* ================================================================ */
  {
    const cfgDir = path.join(tmpRoot, "cfg");
    const cfgPath = path.join(cfgDir, "tau-mcp-bridge.json");
    await writeBridgeConfigAtomic(cfgPath, {
      port: 27124,
      token: "secret-token-1234567890",
      workspaceId: "ws-1",
      pid: process.pid,
      updatedAt: Date.now(),
    });
    const files = await readdir(cfgDir);
    assert.deepEqual(files, ["tau-mcp-bridge.json"], "原子写入后不应残留 .tmp 文件");
    const parsed = JSON.parse(await readFile(cfgPath, "utf8"));
    assert.equal(parsed.token, "secret-token-1234567890");

    // 模拟已有文件权限收紧
    await tightenConfigFilePermissions(cfgPath);
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync("icacls", [cfgPath], { windowsHide: true });
      assert.ok(!/Everyone|BUILTIN\\Users/i.test(stdout), `ACL 不应包含 Everyone/Users: ${stdout}`);
    } else {
      const st = await stat(cfgPath);
      assert.equal(st.mode & 0o777, 0o600);
    }
    console.log("  [OK] Issue #1-3 atomic config write & permissions passed.");
  }

  /* ================================================================ */
  /* 3. Issue #1-4: 超时 unknown 语义、取消发射、requestId 幂等与核实   */
  /* ================================================================ */
  {
    const emittedCancels = [];
    const emittedRequests = [];
    const ctrl = await startBridgeServer({
      port: 0,
      token: "tok-test-1234567890123456",
      workspaceId: "ws-1",
      timeoutMs: 120,
      isFrontendReady: () => true,
      emitRequest: (p) => emittedRequests.push(p),
      emitCancel: (p) => emittedCancels.push(p),
    });
    const base = `http://127.0.0.1:${ctrl.getPort()}`;
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer tok-test-1234567890123456",
    };

    try {
      // 3a. 模拟超时 -> outcome: "unknown" + emitCancel("timeout")
      const r1 = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "create_article",
          params: { title: "慢请求" },
          requestId: "idem-1",
        }),
      });
      const j1 = await r1.json();
      assert.equal(j1.ok, false);
      assert.equal(j1.outcome, "unknown");
      assert.equal(j1.requestId, "idem-1");
      assert.ok(emittedCancels.some((c) => c.requestId === "idem-1" && c.reason === "timeout"));

      // 3b. 同 requestId 再次请求处于 unknown 状态 -> 不重复派发
      const dispatchCountAfterTimeout = emittedRequests.length;
      const r2 = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "create_article",
          params: { title: "慢请求" },
          requestId: "idem-1",
        }),
      });
      const j2 = await r2.json();
      assert.equal(j2.outcome, "unknown");
      assert.equal(emittedRequests.length, dispatchCountAfterTimeout, "unknown 状态不得重复派发");

      // 3c. 模拟前端迟到回传 -> check_request 查到 completed，后续同 requestId 幂等返回缓存
      ctrl.respond({ id: j1.rpcId, ok: true, result: { id: "art-late-1" } });
      const checkRes = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "check_request", params: { requestId: "idem-1" } }),
      });
      const checkJson = await checkRes.json();
      assert.equal(checkJson.result.status, "completed");
      assert.equal(checkJson.result.result.id, "art-late-1");

      const retryRes = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "create_article",
          params: { title: "慢请求" },
          requestId: "idem-1",
        }),
      });
      const retryJson = await retryRes.json();
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.deduplicated, true);
      assert.equal(retryJson.result.id, "art-late-1");
      assert.equal(emittedRequests.length, dispatchCountAfterTimeout);

      // 3d. 同 requestId 换参数 -> 409 拒绝
      const conflictRes = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "create_article",
          params: { title: "另一个标题" },
          requestId: "idem-1",
        }),
      });
      assert.equal(conflictRes.status, 409);

      console.log("  [OK] Issue #1-4 timeout unknown, cancel, late resolve & idempotency passed.");
    } finally {
      await ctrl.dispose();
    }
  }

  /* ================================================================ */
  /* 4. 表格修复专项：image 补 id、progress/attachment、两步建表        */
  /* ================================================================ */
  {
    const state = { columnsChanged: false, createdOptions: [] };
    const imgs = convertCell(
      { id: "c-img", title: "图片", type: "image" },
      ["https://example.com/a.png", { url: "https://example.com/b.png", alt: "图B" }, { url: "" }],
      state,
    );
    assert.equal(imgs.length, 2, "空 url 应被剔除");
    assert.ok(imgs[0].id && imgs[1].id && imgs[0].id !== imgs[1].id, "每张图必须自动补齐唯一 id");
    assert.equal(imgs[1].alt, "图B");

    const prog = convertCell({ id: "c-prog", title: "进度", type: "progress" }, 65, state);
    assert.deepEqual(prog, { current: 65, target: 100 });

    const att = convertCell(
      { id: "c-att", title: "附件", type: "attachment" },
      [{ filePath: "F:/docs/spec.pdf" }],
      state,
    );
    assert.equal(att.length, 1);
    assert.ok(att[0].id);
    assert.equal(att[0].fileName, "spec.pdf");
    assert.equal(att[0].isLocal, true);

    // 验证两步建表
    const ipcCalls = [];
    const mockIpc = async (channel, payload) => {
      ipcCalls.push({ channel, payload });
      if (channel === "database-item:create") {
        // 模拟 Tau 主进程硬拦截：只能接收 8 种基础列
        for (const col of payload.initialData.columns) {
          assert.ok(
            ["text", "number", "select", "multiSelect", "date", "checkbox", "link", "star"].includes(
              col.type,
            ),
            `database-item:create 不应收到扩展列 ${col.type}`,
          );
        }
        return { id: 10, dataTableId: 99, title: payload.title };
      }
      if (channel === "data-table:get-detail") {
        return {
          table: { id: 99, columns: ipcCalls[0].payload.initialData.columns, rows: [] },
          views: [],
        };
      }
      if (channel === "data-table:apply-changes") {
        return { id: 99 };
      }
      throw new Error(`unexpected channel: ${channel}`);
    };

    const created = await createTableWithInvoker(mockIpc, {
      title: "两步测试表",
      columns: [
        { title: "名称", type: "text", isPrimary: true },
        { title: "封面", type: "image" },
        { title: "完成度", type: "progress" },
      ],
      rows: [{ 名称: "行1", 封面: [{ url: "https://example.com/1.png" }], 完成度: 80 }],
    });
    assert.equal(created.twoStep, true);
    assert.equal(ipcCalls.length, 3);
    assert.equal(ipcCalls[0].channel, "database-item:create");
    assert.equal(ipcCalls[0].payload.initialData.columns.length, 1);
    assert.equal(ipcCalls[2].channel, "data-table:apply-changes");
    assert.equal(ipcCalls[2].payload.columns.length, 3);
    const imgColId = ipcCalls[2].payload.columns[1].id;
    const savedImgs = ipcCalls[2].payload.rows.upsert[0][imgColId];
    assert.equal(savedImgs.length, 1);
    assert.ok(savedImgs[0].id, "两步建表初始行图片也必须补齐 id");

    console.log("  [OK] Table image/progress/attachment & two-step create passed.");
  }

  /* ================================================================ */
  /* 5. 闪卡字符串转 Slate 节点 + 批量创建部分失败明细                  */
  /* ================================================================ */
  {
    const saved = [];
    const mockPlugin = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-test",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      flashcards: {
        createCard: async (input) => {
          saved.push(input);
          return { id: saved.length, ...input };
        },
      },
    };
    const ctx = { plugin: mockPlugin, signal: new AbortController().signal };
    const batchRes = await handleBridgeAction(
      ctx,
      "create_flashcards",
      {
        deckId: 1,
        cards: [
          { type: "qa", prompt: "第一段\n\n第二段", data: { answer: "答案" } },
          { type: "boolean", prompt: "缺少 booleanAnswer", data: {} },
        ],
      },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(batchRes.createdCount, 1);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(saved[0].prompt.length, 2, "双换行应拆为两个 Slate 段落节点");
    assert.equal(saved[0].prompt[0].type, "paragraph");
    console.log("  [OK] Flashcard string->Slate & batch partial failure passed.");
  }

  /* ================================================================ */
  /* 6. 全量交叉审计 9 项回归验证                                        */
  /* ================================================================ */
  {
    // 6a. Bug 2: failed 请求不锁死 requestId，修复后可同 requestId 重试成功
    const emitted = [];
    const ctrl2 = await startBridgeServer({
      port: 0,
      token: "tok-retry-1234567890",
      workspaceId: "ws-retry",
      timeoutMs: 2000,
      isFrontendReady: () => true,
      emitRequest: (p) => {
        emitted.push(p);
        // 首次失败，第二次成功
        if (emitted.length === 1) {
          queueMicrotask(() => ctrl2.respond({ id: p.id, ok: false, error: "临时权限不足" }));
        } else {
          queueMicrotask(() => ctrl2.respond({ id: p.id, ok: true, result: { id: "ok-after-retry" } }));
        }
      },
      emitCancel: () => {},
    });
    try {
      const base = `http://127.0.0.1:${ctrl2.getPort()}`;
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer tok-retry-1234567890",
      };
      const first = await (
        await fetch(`${base}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "create_article", params: { title: "重试测试" }, requestId: "r-fail-1" }),
        })
      ).json();
      assert.equal(first.ok, false);
      const second = await (
        await fetch(`${base}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "create_article", params: { title: "重试测试" }, requestId: "r-fail-1" }),
        })
      ).json();
      assert.equal(second.ok, true, "failed 状态后同 requestId 必须允许重新执行");
      assert.equal(second.result.id, "ok-after-retry");
      assert.equal(emitted.length, 2);
    } finally {
      await ctrl2.dispose();
    }

    // 6b. Bug 3: update_article 同时改 title + 过期 contentRevision 必须零写入（标题未被改）
    let metaUpdated = false;
    const partialMock = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-test",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      data: {
        articles: {
          get: async () => ({
            id: "a1",
            revision: "m1",
            title: "原标题",
            tags: [],
            wordCount: 5,
            pinned: false,
            contentRef: "c1",
            createdAt: 1,
            updatedAt: 1,
          }),
          update: async () => {
            metaUpdated = true;
            throw new Error("不应执行到 metadata update");
          },
        },
        calendars: {
          get: async () => ({ id: "cal1", revision: "r1", title: "日历" }),
          create: async (i) => ({ id: "cal1", ...i }),
          update: async (_id, p) => ({ id: "cal1", ...p }),
        },
        todoLists: {
          get: async () => ({ id: "l1", revision: "r1", title: "清单" }),
          create: async (i) => ({ id: "l1", ...i }),
          update: async (_id, p) => ({ id: "l1", ...p }),
        },
      },
      content: {
        read: async () => ({
          ref: "c1",
          revision: "rev-latest",
          markdown: "最新正文",
          nodes: [{ type: "paragraph", children: [{ text: "唯一块" }] }],
          wordCount: 3,
          updatedAt: 1,
        }),
        edit: async (_ref, edit) => ({ revision: "rev-next", edit }),
      },
      flashcards: {
        createCard: async (input) => ({ id: 9, ...input }),
      },
    };
    const pCtx = { plugin: partialMock, signal: new AbortController().signal };

    await assert.rejects(
      () =>
        handleBridgeAction(
          pCtx,
          "update_article",
          { id: "a1", title: "新标题", markdown: "新正文", mode: "replaceAll", contentRevision: "rev-old" },
          { pluginVersion: "1.1.0" },
        ),
      /已被修改|Conflict/,
    );
    assert.equal(metaUpdated, false, "正文冲突预检失败时不得先改写标题");

    // 6c. Bug 4: 日历/待办目录禁止 archived，color 校验 17 色板
    await assert.rejects(
      () => handleBridgeAction(pCtx, "update_calendar", { id: "cal1", archived: true }, { pluginVersion: "1.1.0" }),
      /archived/,
    );
    await assert.rejects(
      () => handleBridgeAction(pCtx, "create_calendar", { title: "测试", color: "#123456" }, { pluginVersion: "1.1.0" }),
      /宿主色板/,
    );
    const validCal = await handleBridgeAction(
      pCtx,
      "create_calendar",
      { title: "测试", color: "sky-blue" },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(validCal.color, "sky-blue");

    // 6d. Bug 5: content_edit 删光所有块自动兜底一个空段落
    const emptied = await handleBridgeAction(
      pCtx,
      "content_edit",
      { kind: "article", id: "a1", operation: "delete_block", index: 0, contentRevision: "rev-latest" },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(emptied.emptiedToParagraph, true);
    assert.equal(emptied.blockCountAfter, 1);

    // 6e. Bug 6: 两步建表第二步失败自动调用 database-item:delete 回滚
    let rolledBackId = null;
    await assert.rejects(
      () =>
        createTableWithInvoker(
          async (channel, payload) => {
            if (channel === "database-item:create") return { id: 777, dataTableId: 888, title: payload.title };
            if (channel === "data-table:get-detail") return { table: { id: 888, columns: [], rows: [] }, views: [] };
            if (channel === "data-table:apply-changes") throw new Error("MOCK_STEP2_FAIL");
            if (channel === "database-item:delete") {
              rolledBackId = payload;
              return 1;
            }
          },
          {
            title: "回滚测试",
            columns: [
              { title: "名称", type: "text", isPrimary: true },
              { title: "封面", type: "image" },
            ],
          },
        ),
      /MOCK_STEP2_FAIL/,
    );
    assert.equal(rolledBackId, 777, "两步建表第二步失败必须回滚删除第一步建出的空表");

    // 6f. Bug 9: content-link 校验与 cloze blanks 自动补 id/placeholder
    const cl = convertCell(
      { id: "c-cl", title: "关联内容", type: "content-link" },
      [{ kind: "article", id: "42", title: "示例文章" }],
      { columnsChanged: false, createdOptions: [] },
    );
    assert.deepEqual(cl, [{ kind: "article", id: 42, title: "示例文章" }]);
    assert.throws(() =>
      convertCell({ id: "c-cl", title: "关联内容", type: "content-link" }, [{ kind: "invalid", id: 1 }], {
        columnsChanged: false,
        createdOptions: [],
      }),
    );

    const clozeCard = await handleBridgeAction(
      pCtx,
      "create_flashcard",
      { deckId: 1, type: "cloze", prompt: "TCP 使用 {{c1::三次握手::连接建立}} 建立连接，{{c2::四次挥手}} 断开。", data: {} },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(clozeCard.data.blanks.length, 2);
    assert.equal(clozeCard.data.blanks[0].answer, "三次握手");
    assert.equal(clozeCard.data.blanks[0].placeholder, "连接建立");
    assert.equal(clozeCard.data.blanks[0].group, 1);
    const blankNodes = clozeCard.prompt[0].children.filter((c) => c.type === "flashcard-blank");
    assert.equal(blankNodes.length, 2, "cloze prompt 必须包含真实 flashcard-blank Slate 行内节点");
    assert.equal(blankNodes[0].blankId, "blank-1");

    // single-choice 选项不足或无正确项必须在调用 createCard 前拦截
    await assert.rejects(
      () =>
        handleBridgeAction(
          pCtx,
          "create_flashcard",
          { deckId: 1, type: "single-choice", prompt: "Q", data: { options: [{ label: "只有一项", isCorrect: true }] } },
          { pluginVersion: "1.1.0" },
        ),
      /至少需要 2 个/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          pCtx,
          "create_flashcard",
          {
            deckId: 1,
            type: "single-choice",
            prompt: "Q",
            data: { options: [{ label: "A", isCorrect: true }, { label: "B", isCorrect: true }] },
          },
          { pluginVersion: "1.1.0" },
        ),
      /只能标记 1 个/,
    );

    // 6g. Bug 7: table_view_update 默认浅合并 config，不丢失原 columnOrder/sorts；replaceConfig=true 整块替换
    const prevWin = globalThis.window;
    let lastViewUpdate = null;
    globalThis.window = {
      electron: {
        invoke: async (channel, payload) => {
          if (channel === "data-table:get-detail") {
            return {
              table: { id: 1, columns: [], rows: [] },
              views: [{ id: 5, name: "主视图", type: "table", order: 0, config: { columnOrder: ["c1", "c2"], sorts: [{ id: "s1" }] } }],
            };
          }
          if (channel === "data-table-view:update") {
            lastViewUpdate = payload;
            return payload;
          }
        },
      },
    };
    try {
      await handleBridgeAction(
        pCtx,
        "table_view_update",
        { tableId: 1, viewId: 5, config: { hiddenColumnIds: ["c2"] } },
        { pluginVersion: "1.1.0" },
      );
      assert.deepEqual(lastViewUpdate.config, {
        columnOrder: ["c1", "c2"],
        sorts: [{ id: "s1" }],
        hiddenColumnIds: ["c2"],
      });
      await handleBridgeAction(
        pCtx,
        "table_view_update",
        { tableId: 1, viewId: 5, config: { hiddenColumnIds: ["c1"] }, replaceConfig: true },
        { pluginVersion: "1.1.0" },
      );
      assert.deepEqual(lastViewUpdate.config, { hiddenColumnIds: ["c1"] });
    } finally {
      globalThis.window = prevWin;
    }

    console.log("  [OK] All 9 cross-audit bug regression tests passed.");
  }

  /* ================================================================ */
  /* 7. 第二轮显微镜深审 8 类回归验证                                    */
  /* ================================================================ */
  {
    // 7a. markdownToTauNodes 原生块解析 + Tau assertContentNodes 约束校验
    const assertNodesValid = (nodes) => {
      assert.ok(Array.isArray(nodes) && nodes.length > 0);
      const visit = (n, top) => {
        assert.equal(typeof n, "object");
        if ("text" in n) {
          assert.equal(top, false, "顶层不能是文本节点");
          assert.equal(typeof n.text, "string");
          assert.equal("children" in n, false, "文本节点不能有 children");
          return;
        }
        assert.equal(typeof n.type, "string");
        assert.ok(Array.isArray(n.children) && n.children.length > 0, `${n.type} children 必须非空`);
        n.children.forEach((c) => visit(c, false));
      };
      nodes.forEach((n) => visit(n, true));
    };

    const parsed = markdownToTauNodes(
      "# 主标题\n\n普通 **粗体** 和 `code` 段落\n\n---\n\n> 引用一句\n\n- [x] 已办\n- [ ] 待办\n\n- 项A\n- 项B\n\n1. 一\n2. 二\n\n```ts\nconst x = 1;\n```",
    );
    assertNodesValid(parsed);
    const types = parsed.map((b) => b.type);
    assert.deepEqual(types, [
      "header",
      "paragraph",
      "divide-line",
      "blockquote",
      "check-list",
      "bulleted-list",
      "numbered-list",
      "code-block",
    ]);
    assert.equal(parsed[0].level, 1);
    assert.equal(parsed[4].children[0].type, "check-list-item");
    assert.equal(parsed[4].children[0].checked, true);
    assert.equal(parsed[4].children[1].checked, false);
    assert.equal(parsed[7].language, "ts");
    assert.equal(parsed[7].code, "const x = 1;");

    // 7b. optRevision / optStr 严禁静默吞掉非字符串或空串
    const strictMock = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-test",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      data: {
        articles: {
          get: async () => ({ id: "a1", revision: "m1", title: "T", tags: [], wordCount: 1, pinned: false, contentRef: "c1", createdAt: 1, updatedAt: 1 }),
          query: async ({ cursor, limit = 50 }) => {
            const start = cursor ? Number(cursor) : 0;
            const total = 125;
            const end = Math.min(total, start + limit);
            const items = Array.from({ length: end - start }, (_, i) => {
              const idx = start + i;
              return {
                id: `art-${idx}`,
                revision: "m1",
                title: idx === 120 ? "TARGET_NEEDLE_120" : `普通文章 ${idx}`,
                tags: [],
                wordCount: 1,
                pinned: false,
                contentRef: `c-${idx}`,
                createdAt: 1,
                updatedAt: 1,
              };
            });
            return { items, cursor: end < total ? String(end) : undefined };
          },
        },
      },
      content: {
        read: async () => ({
          ref: "c1",
          revision: "r1",
          markdown: "hello",
          nodes: [{ type: "paragraph", children: [{ text: "hello" }] }],
          wordCount: 1,
          updatedAt: 1,
        }),
        edit: async () => ({ revision: "r2" }),
      },
    };
    const sCtx = { plugin: strictMock, signal: new AbortController().signal };

    await assert.rejects(
      () => handleBridgeAction(sCtx, "delete_article", { id: "a1", expectedRevision: "" }, { pluginVersion: "1.1.0" }),
      /非空字符串/,
    );
    await assert.rejects(
      () => handleBridgeAction(sCtx, "delete_article", { id: "a1", expectedRevision: 123 }, { pluginVersion: "1.1.0" }),
      /非空字符串/,
    );

    // 7c. insert_at / delete_block 严格整数 index（拒绝 "" 与 false）
    await assert.rejects(
      () => handleBridgeAction(sCtx, "content_edit", { kind: "article", id: "a1", operation: "insert_at", index: "", markdown: "x" }, { pluginVersion: "1.1.0" }),
      /非负整数/,
    );
    await assert.rejects(
      () => handleBridgeAction(sCtx, "content_edit", { kind: "article", id: "a1", operation: "delete_block", index: false }, { pluginVersion: "1.1.0" }),
      /非负整数/,
    );

    // 7d. failed 后改参数重用同一 requestId 允许放行（不报 409）& 超长 requestId 报 400
    let seqRun = 0;
    const ctrl3 = await startBridgeServer({
      port: 0,
      token: "tok-deep-1234567890",
      workspaceId: "ws-deep",
      timeoutMs: 2000,
      isFrontendReady: () => true,
      emitRequest: (p) => {
        seqRun += 1;
        queueMicrotask(() =>
          ctrl3.respond(
            seqRun === 1
              ? { id: p.id, ok: false, error: "参数错误" }
              : { id: p.id, ok: true, result: { fixed: true } },
          ),
        );
      },
      emitCancel: () => {},
    });
    try {
      const base = `http://127.0.0.1:${ctrl3.getPort()}`;
      const headers = { "Content-Type": "application/json", Authorization: "Bearer tok-deep-1234567890" };
      const tooLong = await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "create_article", params: { title: "x" }, requestId: "a".repeat(129) }),
      });
      assert.equal(tooLong.status, 400);

      const fail1 = await (await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "create_article", params: { title: "BAD" }, requestId: "fix-reuse" }),
      })).json();
      assert.equal(fail1.ok, false);

      const fix2 = await (await fetch(`${base}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "create_article", params: { title: "GOOD_AFTER_FIX" }, requestId: "fix-reuse" }),
      })).json();
      assert.equal(fix2.ok, true, "failed 后修正参数复用原 requestId 不应报 409");
      assert.equal(fix2.result.fixed, true);
    } finally {
      await ctrl3.dispose();
    }

    // 7e. tables.ts: 双主列拦截、非法 width/targetTableId、view reorder 校验、列名 cells 不误拆包
    const prevW = globalThis.window;
    globalThis.window = {
      electron: {
        invoke: async (channel) => {
          if (channel === "data-table:get-detail") {
            return {
              table: { id: 1, columns: [{ id: "c1", title: "名称", type: "text", isPrimary: true }], rows: [] },
              views: [{ id: 1, name: "v1", type: "table", order: 0 }, { id: 2, name: "v2", type: "table", order: 1 }],
            };
          }
          return null;
        },
      },
    };
    try {
      await assert.rejects(
        () => handleBridgeAction(sCtx, "table_columns_add", { tableId: 1, columns: [{ title: "第二主列", type: "text", isPrimary: true }] }, { pluginVersion: "1.1.0" }),
        /已存在主列/,
      );
      await assert.rejects(
        () => handleBridgeAction(sCtx, "table_columns_update", { tableId: 1, columnId: "c1", width: -10 }, { pluginVersion: "1.1.0" }),
        /正数/,
      );
      await assert.rejects(
        () => handleBridgeAction(sCtx, "table_view_reorder", { tableId: 1, orderedIds: [1, 999] }, { pluginVersion: "1.1.0" }),
        /不属于/,
      );
      await assert.rejects(
        () => handleBridgeAction(sCtx, "table_view_reorder", { tableId: 1, orderedIds: [1, 1] }, { pluginVersion: "1.1.0" }),
        /重复/,
      );
    } finally {
      globalThis.window = prevW;
    }

    const cellsNameCreated = await createTableWithInvoker(
      async (ch, payload) => {
        if (ch === "database-item:create") return { id: 1, dataTableId: 2, title: payload.title };
        return null;
      },
      {
        title: "名为cells列测试",
        columns: [{ title: "cells", type: "text", isPrimary: true }],
        rows: [{ cells: "纯文本值而非包裹对象" }],
      },
    );
    assert.equal(cellsNameCreated.rowCount, 1);

    // 7f. search_notes 分页命中第 120 篇文章
    const searchRes = await handleBridgeAction(
      sCtx,
      "search_notes",
      { query: "TARGET_NEEDLE_120", scope: "articles", deep: false },
      { pluginVersion: "1.1.0" },
    );
    assert.equal(searchRes.scanned.articles, 125);
    assert.equal(searchRes.count, 1);
    assert.equal(searchRes.items[0].id, "art-120");

    console.log("  [OK] Round-2 deep audit: all 8 bug-class regressions passed.");
  }

  console.log("BRIDGE_UNIT_TESTS_PASSED");
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
