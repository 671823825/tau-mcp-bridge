import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { validateBackendManifest } from "@tau/plugins/package";

const execFileAsync = promisify(execFile);
const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "tau-bridge-unit-"));

try {
  const bundleBackend = path.join(tmpRoot, "backend.mjs");
  const bundleRouter = path.join(tmpRoot, "router.mjs");
  const bundleConfig = path.join(tmpRoot, "config-file.mjs");
  const bundleNodes = path.join(tmpRoot, "nodes.mjs");
  const bundleIdem = path.join(tmpRoot, "idempotency.mjs");
  const bundleIndex = path.join(tmpRoot, "index.mjs");

  const commonMockPlugins = {
    name: "mock-tau-plugins",
    setup(builder) {
      builder.onResolve({ filter: /^(@tau\/plugins(\/backend)?|@tau\/ui|react(\/.*)?)$/ }, (args) => ({
        path: args.path,
        namespace: "mock-tau",
      }));
      builder.onLoad({ filter: /.*/, namespace: "mock-tau" }, (args) => {
        if (args.path.startsWith("react")) {
          return {
            contents: `export const useCallback = (f)=>f; export const useEffect = ()=>{}; export const useState = (v)=>[v,()=>{}]; export const jsx = ()=>null; export const jsxs = ()=>null; export const Fragment = Symbol("F"); export default {};`,
            loader: "js",
          };
        }
        if (args.path === "@tau/ui") {
          return { contents: `export const Button = ()=>null;`, loader: "js" };
        }
        return {
          contents: `
            export class PluginConflictError extends Error {
              constructor(msg = "Conflict") { super(msg); this.name = "PluginConflictError"; }
            }
            export class PluginPermissionError extends Error {
              constructor(permission, reason) { super(permission + ":" + reason); this.permission = permission; this.reason = reason; }
            }
            export const SIDEBAR_GROUPS = { ai: "ai" };
            export function defineBackend(b) { return b; }
            export function definePlugin(p) { return p; }
          `,
          loader: "js",
        };
      });
    },
  };

  await Promise.all([
    build({
      entryPoints: ["src/backend.ts"],
      outfile: bundleBackend,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "es2022",
      plugins: [commonMockPlugins],
    }),
    build({
      entryPoints: ["src/router.ts"],
      outfile: bundleRouter,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      plugins: [commonMockPlugins],
    }),
    build({
      entryPoints: ["src/lib/config-file.ts"],
      outfile: bundleConfig,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "es2022",
    }),
    build({
      entryPoints: ["src/lib/nodes.ts"],
      outfile: bundleNodes,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      plugins: [commonMockPlugins],
    }),
    build({
      entryPoints: ["src/lib/idempotency.ts"],
      outfile: bundleIdem,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
    }),
    build({
      entryPoints: ["src/index.tsx"],
      outfile: bundleIndex,
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      jsx: "automatic",
      define: {
        __PLUGIN_META__: JSON.stringify({ id: "nichi.tau-mcp-bridge", name: "Tau MCP 桥接", version: "1.2.0" }),
      },
      plugins: [commonMockPlugins],
    }),
  ]);

  const { startBridgeServer } = await import(pathToFileURL(bundleBackend).href);
  const { handleBridgeAction, getRegisteredActions } = await import(
    pathToFileURL(bundleRouter).href
  );
  const {
    writeBridgeConfigAtomic,
    tightenConfigFilePermissions,
    removeBridgeConfigIfOwned,
    workspaceConfigFilename,
    resolveWorkspaceConfigPath,
  } = await import(pathToFileURL(bundleConfig).href);
  const { markdownToTauNodes } = await import(pathToFileURL(bundleNodes).href);
  const { FrontendExecutionRegistry, buildActionFingerprint } = await import(
    pathToFileURL(bundleIdem).href
  );
  const { fitResultForBackendRpc, dispatchBridgeRequest } = await import(
    pathToFileURL(bundleIndex).href
  );

  /* ================================================================ */
  /* 1. 审核项 1 & 2 & 6 静态与契约校验                                */
  /* ================================================================ */
  {
    assert.equal(existsSync("src/actions/tables.ts"), false, "src/actions/tables.ts 必须已移除");
    const actions = getRegisteredActions();
    assert.equal(
      actions.some((a) => a.startsWith("table_")),
      false,
      "路由器不得再注册任何 table_* 动作",
    );

    const walkFiles = async (dir) => {
      const out = [];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...(await walkFiles(full)));
        else if (entry.isFile()) out.push(full);
      }
      return out;
    };
    const sourceFiles = [...(await walkFiles("src")), "mcp-server/index.mjs"];
    for (const file of sourceFiles) {
      const text = await readFile(file, "utf8");
      assert.doesNotMatch(text, /window\.electron|electron\.invoke/i, `${file} 不得调用 window.electron.invoke`);
      assert.doesNotMatch(text, /database-item:|data-table:/i, `${file} 不得包含宿主内部表格 IPC 通道`);
      assert.doesNotMatch(text, /node:child_process|["']child_process["']/, `${file} 不得直接调用 child_process`);
    }

    const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
    const pkg = JSON.parse(await readFile("package.json", "utf8"));
    assert.equal(manifest.version, pkg.version);
    const validatedBackend = validateBackendManifest(manifest.backend);
    assert.ok(validatedBackend.systemAccess.includes("process"), "backend.systemAccess 必须包含 process");
    assert.ok(
      validatedBackend.tools?.some((t) => t.id === "icacls" && t.command === "icacls.exe"),
      "backend.tools 必须声明 icacls -> icacls.exe",
    );

    for (const readmePath of ["README.md", "README.en-US.md"]) {
      const text = await readFile(readmePath, "utf8");
      assert.doesNotMatch(
        text,
        /(?:refs\/heads\/)?(?:main|master|HEAD)\/mcp-server\/index\.mjs/i,
        `${readmePath} 不得引用浮动分支或 HEAD 脚本`,
      );
      assert.ok(
        text.includes(`/tau-mcp-bridge/v${manifest.version}/mcp-server/index.mjs`),
        `${readmePath} 必须固定引用 v${manifest.version} 脚本`,
      );
      assert.doesNotMatch(
        text,
        /所有数据仅在本机回环通信，不经过第三方服务器|zero third-party servers/i,
        `${readmePath} 不得误导宣称所有数据绝不经过第三方模型服务商`,
      );
    }

    console.log("  [OK] Audit #1, #2 manifest/SDK contract & #6 pinned version/data-flow checks passed.");
  }

  /* ================================================================ */
  /* 2. 审核项 2: 配置文件原子写与通过官方 process SDK 执行 icacls      */
  /* ================================================================ */
  {
    const cfgDir = path.join(tmpRoot, "cfg");
    const cfgPath = path.join(cfgDir, "ws-test.json");
    const sdkCalls = [];

    const sdkProcessRunner = async (toolId, args, options) => {
      sdkCalls.push({ toolId, args: [...(args ?? [])], options });
      assert.equal(toolId, "icacls");
      if (process.platform === "win32") {
        try {
          const { stdout, stderr } = await execFileAsync("icacls.exe", args ?? [], {
            windowsHide: true,
            timeout: options?.timeoutMs ?? 5000,
          });
          return { exitCode: 0, stdout, stderr };
        } catch (err) {
          return { exitCode: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const snapshot = {
      version: 2,
      port: 27124,
      token: "secret-token-1234567890",
      workspaceId: "ws-1",
      instanceId: "inst-1",
      pid: process.pid,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    const permRes = await writeBridgeConfigAtomic(cfgPath, snapshot, { runProcess: sdkProcessRunner });
    assert.equal(permRes.tightened, true);

    const files = await readdir(cfgDir);
    assert.deepEqual(files, ["ws-test.json"], "原子写入后不应残留 .tmp 文件");
    const parsed = JSON.parse(await readFile(cfgPath, "utf8"));
    assert.equal(parsed.token, "secret-token-1234567890");
    assert.equal(parsed.workspaceId, "ws-1");

    if (process.platform === "win32") {
      assert.equal(sdkCalls.length, 1, "Windows 原子写入应通过官方 process SDK 调用 1 次 icacls");
      assert.equal(sdkCalls[0].toolId, "icacls");
      assert.ok(sdkCalls[0].args.includes("/inheritance:r"));
      const { stdout } = await execFileAsync("icacls.exe", [cfgPath], { windowsHide: true });
      assert.ok(!/Everyone|BUILTIN\\Users/i.test(stdout), `rename 后 ACL 必须仍不含 Everyone/Users: ${stdout}`);

      // 验证 icacls 失败时返回明确 warning 而非静默吞掉
      const warnRes = await writeBridgeConfigAtomic(path.join(cfgDir, "warn.json"), snapshot, {
        runProcess: async () => ({ exitCode: 5, stdout: "", stderr: "Access Denied" }),
      });
      assert.equal(warnRes.tightened, false);
      assert.match(warnRes.warning ?? "", /Access Denied/);
    } else {
      const st = await stat(cfgPath);
      assert.equal(st.mode & 0o777, 0o600);
    }

    const wrongOwner = await removeBridgeConfigIfOwned(cfgPath, {
      pid: process.pid,
      instanceId: "inst-other",
      workspaceId: "ws-1",
    });
    assert.equal(wrongOwner, false);
    assert.equal(existsSync(cfgPath), true);

    const rightOwner = await removeBridgeConfigIfOwned(cfgPath, {
      pid: process.pid,
      instanceId: "inst-1",
      workspaceId: "ws-1",
    });
    assert.equal(rightOwner, true);
    assert.equal(existsSync(cfgPath), false);

    const f1 = workspaceConfigFilename("ws/alpha:1");
    const f2 = workspaceConfigFilename("ws/alpha:2");
    assert.notEqual(f1, f2);
    assert.doesNotMatch(f1, /[\\/:*?"<>|]/);
    await tightenConfigFilePermissions(path.join(cfgDir, "missing.json"), { runProcess: sdkProcessRunner });
    console.log("  [OK] Audit #2 official process SDK icacls, ACL warning surface & owner cleanup passed.");
  }

  /* ================================================================ */
  /* 3. 审核项 3: 正文替换参数缺失/空串/错配严禁误删或误覆写            */
  /* ================================================================ */
  {
    const contentState = {
      ref: "c1",
      revision: "rev-2",
      markdown: "# 第一节\n\n重要原文内容",
      nodes: [
        { type: "header", level: 1, children: [{ text: "第一节" }] },
        { type: "paragraph", children: [{ text: "重要原文内容" }] },
      ],
      contracts: { k1: { version: 1 } },
      wordCount: 10,
      updatedAt: 2,
    };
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
          get: async () => ({
            id: "a1",
            revision: "meta-1",
            title: "原题",
            tags: [],
            wordCount: 10,
            pinned: false,
            contentRef: "c1",
            createdAt: 1,
            updatedAt: 1,
          }),
          update: async (_id, patch) => ({
            id: "a1",
            revision: "meta-2",
            title: patch.title ?? "原题",
            tags: patch.tags ?? [],
            wordCount: 10,
            pinned: patch.pinned ?? false,
            contentRef: "c1",
            createdAt: 1,
            updatedAt: 2,
          }),
        },
      },
      content: {
        read: async () => ({ ...contentState }),
        edit: async (_ref, edit, opts) => {
          editCalls += 1;
          lastEditOp = edit.op;
          lastEditContracts = edit.content?.contracts;
          if (opts.expectedRevision !== contentState.revision) {
            const err = new Error("CONFLICT");
            err.name = "PluginConflictError";
            throw err;
          }
          contentState.revision = "rev-3";
          if (edit.content?.nodes) contentState.nodes = edit.content.nodes;
          if (edit.content?.markdown !== undefined) contentState.markdown = edit.content.markdown;
          return { revision: "rev-3" };
        },
      },
    };
    const ctx = { plugin: mockPlugin, signal: new AbortController().signal };

    // 3a. replace_text 缺失 / 空串 / 非字符串 / 同时传矛盾 replace 与 markdown 均报错
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_text", find: "重要原文内容" },
          { pluginVersion: "1.2.0" },
        ),
      /replace_text 必须提供非空字符串/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_text", find: "重要原文内容", replace: "" },
          { pluginVersion: "1.2.0" },
        ),
      /不接受空字符串/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          {
            kind: "article",
            id: "a1",
            operation: "replace_text",
            find: "重要原文内容",
            replace: "甲",
            markdown: "乙",
          },
          { pluginVersion: "1.2.0" },
        ),
      /不能同时传入值不同/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_text", find: "重要原文内容", replace: 42 },
          { pluginVersion: "1.2.0" },
        ),
      /必须为字符串/,
    );
    // 3b. replaceText 缺失或空串 markdown 必须报错
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replaceText", find: "重要原文内容" },
          { pluginVersion: "1.2.0" },
        ),
      /replaceText 必须提供非空字符串/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replaceText", find: "重要原文内容", markdown: "" },
          { pluginVersion: "1.2.0" },
        ),
      /replaceText 必须提供非空字符串/,
    );
    // 3c. replace_block / replace_section 缺失或空白 markdown 必须报错
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_block", index: 1 },
          { pluginVersion: "1.2.0" },
        ),
      /replace_block 必须提供非空字符串/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_block", index: 1, markdown: "   " },
          { pluginVersion: "1.2.0" },
        ),
      /replace_block 必须提供非空字符串/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "content_edit",
          { kind: "article", id: "a1", operation: "replace_section", heading: "第一节" },
          { pluginVersion: "1.2.0" },
        ),
      /replace_section 必须提供非空字符串/,
    );
    // 3d. [B-P1-2] update_article 传 find + markdown + contentRevision 漏传 mode="replaceText" 必须拦截，防整篇误覆写
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", find: "重要原文内容", markdown: "新句", contentRevision: "rev-2" },
          { pluginVersion: "1.2.0" },
        ),
      /必须显式设置 mode='replaceText'/,
    );
    // 3e. update_article 传 find 未传 markdown 或 append 传纯空白均报错
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", title: "不该提交", find: "重要原文内容" },
          { pluginVersion: "1.2.0" },
        ),
      /指定了 find 但未提供 markdown/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          ctx,
          "update_article",
          { id: "a1", mode: "append", markdown: "   " },
          { pluginVersion: "1.2.0" },
        ),
      /不能为空白字符串/,
    );
    assert.equal(editCalls, 0, "所有参数拦截后均不得触发任何正文写入");
    assert.equal(contentState.nodes[1].children[0].text, "重要原文内容");

    // 3f. 正常 replace_text 保留 contracts 且传驼峰 replaceAll
    await handleBridgeAction(
      ctx,
      "content_edit",
      {
        kind: "article",
        id: "a1",
        operation: "replace_text",
        find: "重要原文内容",
        replace: "更新后的内容",
        contentRevision: "rev-2",
      },
      { pluginVersion: "1.2.0" },
    );
    assert.equal(lastEditOp, "replaceAll");
    assert.deepEqual(lastEditContracts, { k1: { version: 1 } });
    assert.equal(contentState.nodes[1].children[0].text, "更新后的内容");

    console.log("  [OK] Audit #3 missing/empty replacement & find-without-mode overwrite protection passed.");
  }

  /* ================================================================ */
  /* 4. 审核项 4A: 批量制卡防重、续建指纹对齐、前后端分裂恢复与在途互斥  */
  /* ================================================================ */
  {
    // 4a. [B-P0-1] 验证参数指纹剥离 requestId：有无 params.requestId 指纹必须完全一致
    assert.equal(
      buildActionFingerprint("create_flashcards", { deckId: 7, cards: [{ type: "qa" }] }),
      buildActionFingerprint("create_flashcards", {
        deckId: 7,
        cards: [{ type: "qa" }],
        requestId: "mcp-1234",
      }),
      "含/不含 requestId 的业务参数指纹必须一致",
    );

    // 4b. [B-P0-3] 前端按 requestId 在途互斥锁，绝不覆盖旧取消映射
    const lockReg = new FrontendExecutionRegistry();
    const c1 = lockReg.start("rpc-1", "req-lock");
    assert.throws(
      () => lockReg.start("rpc-2", "req-lock"),
      /正在当前资料库前端执行中/,
    );
    assert.equal(lockReg.cancel("req-lock"), true);
    assert.equal(c1.signal.aborted, true, "互斥拒绝后原有取消映射必须完好");
    lockReg.finish("rpc-1", "req-lock");

    // 4c. 批量制卡中断 + [B-P0-2] 前端重载（新空 Registry）通过 resumeState 续建零重复
    const createdCalls = [];
    const abortCtrl = new AbortController();
    const mockFlashcardPlugin = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-fc",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      flashcards: {
        createCard: async (input) => {
          createdCalls.push(input);
          const id = createdCalls.length;
          if (id === 2) abortCtrl.abort();
          return { id, deckId: input.deckId, answer: input.data.answer };
        },
      },
    };
    const batchParams = {
      deckId: 7,
      cards: [
        { type: "qa", prompt: "Q1", data: { answer: "A1" } },
        { type: "qa", prompt: "Q2", data: { answer: "A2" } },
        { type: "qa", prompt: "Q3", data: { answer: "A3" } },
        { type: "qa", prompt: "Q4", data: { answer: "A4" } },
      ],
    };

    const reg1 = new FrontendExecutionRegistry();
    let caughtPartial = null;
    try {
      await handleBridgeAction(
        { plugin: mockFlashcardPlugin, signal: abortCtrl.signal, requestId: "fc-batch-1", registry: reg1 },
        "create_flashcards",
        batchParams,
        { pluginVersion: "1.2.0" },
      );
    } catch (err) {
      caughtPartial = err;
    }
    assert.ok(caughtPartial && caughtPartial.code === "PARTIAL_COMMIT");
    assert.equal(caughtPartial.resumable, true);
    assert.equal(caughtPartial.partialResult.createdCount, 2);

    // 模拟前端重载（全新的空 reg2），依靠后台下发 resumeState 恢复前 2 张不重复建卡
    const reg2 = new FrontendExecutionRegistry();
    const resumed = await handleBridgeAction(
      {
        plugin: mockFlashcardPlugin,
        signal: new AbortController().signal,
        requestId: "fc-batch-1",
        registry: reg2,
        resumeState: {
          createdCount: caughtPartial.partialResult.createdCount,
          createdIndices: caughtPartial.partialResult.createdIndices,
          cards: caughtPartial.partialResult.cards,
        },
      },
      "create_flashcards",
      { ...batchParams, requestId: "fc-batch-1" },
      { pluginVersion: "1.2.0" },
    );
    assert.equal(resumed.createdCount, 4);
    assert.equal(resumed.resumedCount, 2);
    assert.equal(createdCalls.length, 4, "前端重载后通过 resumeState 续建仍绝不重复创建前 2 张");
    assert.deepEqual(
      resumed.cards.map((c) => c.answer),
      ["A1", "A2", "A3", "A4"],
    );

    // 4d. [B-P1-1] 前序项格式失败（index=0）+ 后序项成功（index=1）+ 续建在 index=0 处中止不丢进度
    const mixedCalls = [];
    const mixedReg = new FrontendExecutionRegistry();
    const mixedAbort1 = new AbortController();
    const mixedPlugin = {
      ...mockFlashcardPlugin,
      flashcards: {
        createCard: async (input) => {
          mixedCalls.push(input);
          if (mixedCalls.length === 1) mixedAbort1.abort();
          return { id: 100 + mixedCalls.length, deckId: input.deckId, answer: input.data.answer };
        },
      },
    };
    const mixedParams = {
      deckId: 7,
      cards: [
        { type: "boolean", prompt: "非法缺答案", data: {} },
        { type: "qa", prompt: "合法1", data: { answer: "OK1" } },
        { type: "qa", prompt: "合法2", data: { answer: "OK2" } },
      ],
    };
    let p1 = null;
    try {
      await handleBridgeAction(
        { plugin: mixedPlugin, signal: mixedAbort1.signal, requestId: "fc-mixed-1", registry: mixedReg },
        "create_flashcards",
        mixedParams,
        { pluginVersion: "1.2.0" },
      );
    } catch (err) {
      p1 = err;
    }
    assert.ok(p1 && p1.code === "PARTIAL_COMMIT");
    assert.deepEqual(p1.partialResult.createdIndices, [1]);

    // 第 2 轮在 index=0 处直接带已中止 signal 进入 -> 仍须抛出 PartialCommitError 保留 index=1 进度
    const preAborted = new AbortController();
    preAborted.abort();
    let p2 = null;
    try {
      await handleBridgeAction(
        { plugin: mixedPlugin, signal: preAborted.signal, requestId: "fc-mixed-1", registry: mixedReg },
        "create_flashcards",
        mixedParams,
        { pluginVersion: "1.2.0" },
      );
    } catch (err) {
      p2 = err;
    }
    assert.ok(p2 && p2.code === "PARTIAL_COMMIT", "前序失败+后序成功在首项中止时不得丢失已建进度");
    assert.equal(p2.resumable, true);
    assert.deepEqual(p2.partialResult.createdIndices, [1]);

    // 4e. [B-P0-1 + B-P0-2] 后台端到端：首次 params 无 requestId -> partial -> 二次 params 带 requestId 续建且下发 resumeState
    const emitted = [];
    const ctrl = await startBridgeServer({
      port: 0,
      token: "tok-fc-ledger-1234567890",
      workspaceId: "ws-fc",
      timeoutMs: 2000,
      isFrontendReady: () => true,
      emitRequest: (p) => {
        emitted.push(p);
        if (emitted.length === 1) {
          queueMicrotask(() =>
            ctrl.respond({
              id: p.id,
              ok: false,
              partialCommit: true,
              resumable: true,
              result: { createdCount: 2, createdIndices: [0, 1], cards: [{ id: 1 }, { id: 2 }], remainingCount: 2 },
              error: "[PARTIAL_COMMIT] 已创建 2 张",
            }),
          );
        } else {
          queueMicrotask(() =>
            ctrl.respond({
              id: p.id,
              ok: true,
              result: { createdCount: 4, resumedCount: 2 },
            }),
          );
        }
      },
      emitCancel: () => {},
    });
    try {
      const base = `http://127.0.0.1:${ctrl.getPort()}`;
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer tok-fc-ledger-1234567890",
        "X-Tau-Workspace-Id": "ws-fc",
      };
      // 首次调用：params 不带 requestId，仅顶层带 auto requestId
      const r1 = await (
        await fetch(`${base}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "create_flashcards", params: batchParams, requestId: "mcp-auto-1" }),
        })
      ).json();
      assert.equal(r1.outcome, "partial");
      assert.equal(r1.resumable, true);

      // 二次调用：params 里也带上 requestId="mcp-auto-1" -> 必须不报 409，且 emitRequest 下发 resumeState
      const r2 = await (
        await fetch(`${base}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "create_flashcards",
            params: { ...batchParams, requestId: "mcp-auto-1" },
            requestId: "mcp-auto-1",
          }),
        })
      ).json();
      assert.equal(r2.ok, true, "带回自动 requestId 续建绝不能 409");
      assert.equal(r2.result.createdCount, 4);
      assert.deepEqual(emitted[1].resumeState.createdIndices, [0, 1]);

      // [B-P1-4] 终态保护：completed 后迟到错误 respond 不得覆盖 completed
      ctrl.respond({ id: emitted[1].id, ok: false, error: "迟到的错误" });
      const chkAfter = await (
        await fetch(`${base}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "check_request", params: { requestId: "mcp-auto-1" } }),
        })
      ).json();
      assert.equal(chkAfter.result.status, "completed");
    } finally {
      await ctrl.dispose();
    }

    // 4f. [B-P1-4] 验证超大返回载荷自动裁剪至 1 MiB 以下，且 dispatchBridgeRequest 不把成功误标为 failed
    const hugeCards = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      deckId: 7,
      type: "qa",
      prompt: [{ type: "paragraph", children: [{ text: "长".repeat(4000) }] }],
    }));
    const fitted = fitResultForBackendRpc(
      { deckId: 7, createdCount: 100, failedCount: 0, cards: hugeCards, failed: [] },
      "create_flashcards",
    );
    assert.equal(fitted.truncated, true);
    assert.equal(fitted.cards.length, 100);
    assert.ok(Buffer.byteLength(JSON.stringify(fitted), "utf8") < 900 * 1024);

    // 验证 dispatchBridgeRequest：即使第一次 bridge.respond 抛错，也降级发送 ok:true 而绝不发 ok:false
    const respondPayloads = [];
    let respondCalls = 0;
    const mockCtxForDispatch = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-disp",
      signal: new AbortController().signal,
      permissions: { query: async () => "granted" },
      backend: {
        call: async (method, payload) => {
          if (method === "bridge.respond") {
            respondCalls += 1;
            respondPayloads.push(payload);
            if (respondCalls === 1) throw new Error("后台消息超过大小限制");
            return { ack: true };
          }
          return null;
        },
      },
      flashcards: {
        listDecks: async () => [{ id: 1, name: "D" }],
      },
    };
    const dispReg = new FrontendExecutionRegistry();
    const dispStore = { pushLog: () => {} };
    await dispatchBridgeRequest(
      mockCtxForDispatch,
      dispReg,
      dispStore,
      { id: "d1", action: "list_flashcard_decks", params: {}, requestId: "disp-r1" },
      "1.2.0",
    );
    assert.equal(respondPayloads.length, 2);
    assert.equal(respondPayloads[1].ok, true, "业务成功后降级回传必须仍为 ok:true，绝不能回传 ok:false");
    assert.equal(respondPayloads[1].result.truncated, true);

    console.log("  [OK] Audit #4A fingerprint stripping, split-brain resume, mutex lock & 1MiB cap passed.");
  }

  /* ================================================================ */
  /* 5. 审核项 4B: 文章/卡片/项目文档 元数据+正文双阶段提交与回滚测试    */
  /* ================================================================ */
  {
    const makeEntityMock = (entityType, { failRollback = false, contentRef = "c1" } = {}) => {
      let current = {
        id: "e1",
        revision: "m1",
        title: "原标题",
        kind: "document",
        tags: ["旧标签"],
        projectIds: ["p1"],
        wordCount: 5,
        pinned: false,
        contentRef,
        createdAt: 1,
        updatedAt: 1,
      };
      let updateCount = 0;
      const storeApi = {
        get: async () => ({ ...current, tags: [...current.tags] }),
        update: async (_id, patch, opts) => {
          // 确认不包含显式 undefined 键
          for (const [k, v] of Object.entries(patch)) {
            assert.notEqual(v, undefined, `update patch.${k} 不应为显式 undefined`);
          }
          updateCount += 1;
          if (opts.expectedRevision !== current.revision) {
            throw new Error("META_REV_MISMATCH");
          }
          if (updateCount === 2 && failRollback) {
            throw new Error("ROLLBACK_CONFLICT");
          }
          current = {
            ...current,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
            ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
            revision: `m${updateCount + 1}`,
          };
          return { ...current, tags: [...current.tags] };
        },
      };
      const plugin = {
        pluginId: "nichi.tau-mcp-bridge",
        workspaceId: "ws-partial",
        permissions: { query: async () => "granted" },
        backend: { call: async () => null },
        data: {
          articles: storeApi,
          cards: storeApi,
          documents: storeApi,
        },
        content: {
          read: async () => ({
            ref: "c1",
            revision: "c-rev-1",
            markdown: "旧正文",
            wordCount: 3,
            updatedAt: 1,
          }),
          edit: async () => {
            throw new Error("CONTENT_WRITE_RACE_CONFLICT");
          },
        },
      };
      return { plugin, getCurrent: () => current, getUpdateCount: () => updateCount, entityType };
    };

    for (const [action, metaArgs] of [
      ["update_article", { title: "新标题", tags: ["新标签"] }],
      ["update_card", { tags: ["新标签"], pinned: true }],
      ["update_project_doc", { title: "新文档名", tags: ["新标签"] }],
    ]) {
      // 回滚成功
      {
        const { plugin, getCurrent, getUpdateCount } = makeEntityMock(action, { failRollback: false });
        await assert.rejects(
          () =>
            handleBridgeAction(
              { plugin, signal: new AbortController().signal },
              action,
              { id: "e1", ...metaArgs, markdown: "新正文", mode: "replaceAll", contentRevision: "c-rev-1" },
              { pluginVersion: "1.2.0" },
            ),
          /已自动回滚恢复.*revision=m3/,
        );
        assert.equal(getUpdateCount(), 2);
        assert.deepEqual(getCurrent().tags, ["旧标签"]);
      }

      // 回滚失败 -> PartialCommitError(resumable=false)
      {
        const { plugin } = makeEntityMock(action, { failRollback: true });
        let errCaught = null;
        try {
          await handleBridgeAction(
            { plugin, signal: new AbortController().signal },
            action,
            { id: "e1", ...metaArgs, markdown: "新正文", mode: "replaceAll", contentRevision: "c-rev-1" },
            { pluginVersion: "1.2.0" },
          );
        } catch (err) {
          errCaught = err;
        }
        assert.ok(errCaught && errCaught.code === "PARTIAL_COMMIT");
        assert.equal(errCaught.resumable, false);
        assert.equal(errCaught.partialResult.latestRevision, "m2");
        assert.equal(errCaught.partialResult.rollbackSucceeded, false);
      }
    }

    // 无正文项目文档带 markdown 写入必须零写入拒绝
    {
      const { plugin, getUpdateCount } = makeEntityMock("update_project_doc", { contentRef: null });
      await assert.rejects(
        () =>
          handleBridgeAction(
            { plugin, signal: new AbortController().signal },
            "update_project_doc",
            { id: "e1", title: "不该提交", markdown: "正文", mode: "append" },
            { pluginVersion: "1.2.0" },
          ),
        /没有可编辑的 Markdown 正文/,
      );
      assert.equal(getUpdateCount(), 0);
    }

    console.log("  [OK] Audit #4B article/card/doc two-phase rollback & partial-commit handling passed.");
  }

  /* ================================================================ */
  /* 6. 审核项 5 & 2 服务端边界：强制 workspaceId、Keep-Alive 快退、安全校验 */
  /* ================================================================ */
  {
    const emittedCancels = [];
    const emittedRequests = [];
    let throwOnNextEmit = false;

    const ctrlA = await startBridgeServer({
      port: 0,
      token: "tok-alpha-12345678901234",
      workspaceId: "ws-alpha",
      timeoutMs: 120,
      isFrontendReady: () => true,
      emitRequest: (p) => {
        if (throwOnNextEmit) {
          throwOnNextEmit = false;
          throw new Error("MOCK_EMIT_FAIL");
        }
        emittedRequests.push(p);
      },
      emitCancel: (p) => emittedCancels.push(p),
    });

    const baseA = `http://127.0.0.1:${ctrlA.getPort()}`;
    const headersA = {
      "Content-Type": "application/json",
      Authorization: "Bearer tok-alpha-12345678901234",
      "X-Tau-Workspace-Id": "ws-alpha",
    };

    try {
      // 6a. [A-P0-1] 缺失 X-Tau-Workspace-Id 必须返回 400 WORKSPACE_ID_REQUIRED，绝不放行
      const missingWs = await fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-alpha-12345678901234",
        },
        body: JSON.stringify({ action: "ping", params: {} }),
      });
      assert.equal(missingWs.status, 400);
      assert.equal((await missingWs.json()).code, "WORKSPACE_ID_REQUIRED");

      // 6b. [A-P0-1] Header 与 Body workspaceId 冲突必须返回 409 WORKSPACE_MISMATCH
      const conflictHeaderBody = await fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ action: "ping", params: {}, workspaceId: "ws-beta" }),
      });
      assert.equal(conflictHeaderBody.status, 409);
      assert.equal((await conflictHeaderBody.json()).code, "WORKSPACE_MISMATCH");

      // 6c. 跨资料库 X-Tau-Workspace-Id 返回 409
      const mismatchRpc = await fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: { ...headersA, "X-Tau-Workspace-Id": "ws-beta" },
        body: JSON.stringify({ action: "create_article", params: { title: "不该跨库" } }),
      });
      assert.equal(mismatchRpc.status, 409);
      assert.equal(emittedRequests.length, 0);

      // 6d. [A-P0-2] POST /cancel 查无记录时不得向前端盲发 emitCancel
      const cancelUnknown = await (
        await fetch(`${baseA}/cancel`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ id: "non-existent-id" }),
        })
      ).json();
      assert.equal(cancelUnknown.found, false);
      assert.equal(emittedCancels.length, 0, "未知取消 ID 不得盲发 emitCancel");

      // 6e. [A-P1-2] 保留字段（__proto__ / constructor）直接 400 拒绝且零污染账本
      const protoRes = await fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: headersA,
        body: '{"action":"create_article","params":{"constructor":{"bad":1}},"requestId":"proto-1"}',
      });
      assert.equal(protoRes.status, 400);
      assert.equal(emittedRequests.length, 0);

      // 6f. [A-P1-2] emitRequest 同步抛错必须回滚账本，后续同 requestId 仍可执行
      throwOnNextEmit = true;
      const emitFailRes = await fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ action: "create_article", params: { title: "x" }, requestId: "emit-rb-1" }),
      });
      assert.equal(emitFailRes.status, 400);
      const chkRb = await (
        await fetch(`${baseA}/rpc`, {
          method: "POST",
          headers: headersA,
          body: JSON.stringify({ action: "check_request", params: { requestId: "emit-rb-1" } }),
        })
      ).json();
      assert.equal(chkRb.result.found, false, "emit 抛错后账本不得残留脏条目");

      // 6g. [B-P2-3] 并发挂载在同一 pending 条目的多个 waiter，超时须同步唤醒
      const pFirst = fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ action: "create_article", params: { title: "并发超时" }, requestId: "conc-to-1" }),
      });
      await new Promise((r) => setTimeout(r, 30));
      const pSecond = fetch(`${baseA}/rpc`, {
        method: "POST",
        headers: headersA,
        body: JSON.stringify({ action: "create_article", params: { title: "并发超时" }, requestId: "conc-to-1" }),
      });
      const t0 = Date.now();
      const [resFirst, resSecond] = await Promise.all([pFirst, pSecond]);
      const elapsed = Date.now() - t0;
      const [jFirst, jSecond] = await Promise.all([resFirst.json(), resSecond.json()]);
      assert.equal(jFirst.outcome, "unknown");
      assert.equal(jSecond.outcome, "unknown");
      assert.ok(elapsed < 220, `并发等待者应随首个超时同步唤醒，实际耗时 ${elapsed}ms`);

      // 6h. 确认 resolveWorkspaceConfigPath 在设置 TAU_BRIDGE_DIR 时自动隔离文件
      const prevDir = process.env.TAU_BRIDGE_DIR;
      const prevCfg = process.env.TAU_BRIDGE_CONFIG;
      delete process.env.TAU_BRIDGE_CONFIG;
      process.env.TAU_BRIDGE_DIR = path.join(tmpRoot, "iso-dir");
      try {
        const pA = resolveWorkspaceConfigPath("ws-alpha");
        const pB = resolveWorkspaceConfigPath("ws-beta");
        assert.notEqual(pA, pB);
        assert.ok(pA.startsWith(path.join(tmpRoot, "iso-dir", "workspaces")));
      } finally {
        if (prevDir !== undefined) process.env.TAU_BRIDGE_DIR = prevDir;
        else delete process.env.TAU_BRIDGE_DIR;
        if (prevCfg !== undefined) process.env.TAU_BRIDGE_CONFIG = prevCfg;
      }
    } finally {
      // [A-P1-1] 验证存在 Keep-Alive 连接时 dispose() 必须在远低于官方 3000ms 内快速关闭
      const disposeStart = Date.now();
      await ctrlA.dispose();
      const disposeMs = Date.now() - disposeStart;
      assert.ok(disposeMs < 1000, `dispose() 存在 Keep-Alive 时须迅速退出，实际耗时 ${disposeMs}ms`);
    }

    // 6i. [A-P0-1] options.workspaceId === null 时若请求传 X-Tau-Workspace-Id 必须返回 409
    const ctrlNull = await startBridgeServer({
      port: 0,
      token: "tok-null-ws-123456789012",
      workspaceId: null,
      timeoutMs: 1000,
      isFrontendReady: () => true,
      emitRequest: () => {},
      emitCancel: () => {},
    });
    try {
      const rNull = await fetch(`http://127.0.0.1:${ctrlNull.getPort()}/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tok-null-ws-123456789012",
          "X-Tau-Workspace-Id": "ws-alpha",
        },
        body: JSON.stringify({ action: "ping", params: {} }),
      });
      assert.equal(rNull.status, 409);
    } finally {
      await ctrlNull.dispose();
    }

    console.log("  [OK] Audit #5/#2 strict workspaceId header, keep-alive fast dispose & payload guard passed.");
  }

  /* ================================================================ */
  /* 7. 核心回归：Markdown 转 Tau 节点、严格修订校验、日历色板与 Cloze  */
  /* ================================================================ */
  {
    const parsed = markdownToTauNodes(
      "# 主标题\n\n普通 **粗体** 和 `code` 段落\n\n---\n\n> 引用一句\n\n- [x] 已办\n- [ ] 待办\n\n- 项A\n\n1. 一\n\n```ts\nconst x = 1;\n```",
    );
    assert.deepEqual(
      parsed.map((b) => b.type),
      ["header", "paragraph", "divide-line", "blockquote", "check-list", "bulleted-list", "numbered-list", "code-block"],
    );

    // [BLOCKER-1] 回归测试：带属性围栏、4反引号嵌套围栏、单行三反引号、空标题不得触发同步死循环
    const attrFence = markdownToTauNodes('```ts title="demo"\nconst x = 1;\n```');
    assert.equal(attrFence[0].type, "code-block");
    assert.equal(attrFence[0].language, "ts");
    assert.equal(attrFence[0].code, "const x = 1;");

    const quadFence = markdownToTauNodes("````md\n```js\nalert(1)\n```\n````");
    assert.equal(quadFence[0].type, "code-block");
    assert.equal(quadFence[0].language, "md");
    assert.match(quadFence[0].code, /alert\(1\)/);

    const inlineTicks = markdownToTauNodes("```foo```");
    assert.equal(inlineTicks[0].type, "paragraph");

    const emptyH1 = markdownToTauNodes("# ");
    assert.equal(emptyH1[0].type, "paragraph");
    const emptyH2 = markdownToTauNodes("## \n正文行");
    assert.equal(emptyH2[0].type, "paragraph");

    const mockPlugin = {
      pluginId: "nichi.tau-mcp-bridge",
      workspaceId: "ws-reg",
      permissions: { query: async () => "granted" },
      backend: { call: async () => null },
      data: {
        articles: {
          get: async () => ({
            id: "a1",
            revision: "m1",
            title: "T",
            tags: [],
            wordCount: 1,
            pinned: false,
            contentRef: "c1",
            createdAt: 1,
            updatedAt: 1,
          }),
        },
        calendars: {
          create: async (i) => ({ id: "cal1", ...i }),
        },
        calendar: {
          create: async (i) => ({ id: "ev1", ...i }),
        },
        todos: {
          get: async () => ({ id: "t1", revision: "r1", title: "待办" }),
          create: async (i) => ({ id: "t1", ...i }),
          setRecurrence: async () => ({ id: "t1", revision: "r2" }),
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
      flashcards: {
        createCard: async (input) => ({ id: 1, ...input }),
      },
    };
    const sCtx = { plugin: mockPlugin, signal: new AbortController().signal };

    // [MINOR-1 & MINOR-2] 校验 set_todo_recurrence 缺 rule、create_todo / create_calendar_event 非法类型拦截
    await assert.rejects(
      () => handleBridgeAction(sCtx, "set_todo_recurrence", { id: "t1", effectiveFrom: "2027-01-02" }, { pluginVersion: "1.2.0" }),
      /rule/,
    );
    await assert.rejects(
      () => handleBridgeAction(sCtx, "create_todo", { title: "X", description: { markdown: "bad" } }, { pluginVersion: "1.2.0" }),
      /必须为字符串/,
    );
    await assert.rejects(
      () => handleBridgeAction(sCtx, "create_todo", { title: "X", recurrence: ["bad"] }, { pluginVersion: "1.2.0" }),
      /必须为重复规则对象/,
    );
    await assert.rejects(
      () =>
        handleBridgeAction(
          sCtx,
          "create_calendar_event",
          { title: "会", start: "2027-01-02", end: "2027-01-03", allDay: true, notes: 123 },
          { pluginVersion: "1.2.0" },
        ),
      /必须为字符串/,
    );

    await assert.rejects(
      () => handleBridgeAction(sCtx, "delete_article", { id: "a1", expectedRevision: "" }, { pluginVersion: "1.2.0" }),
      /非空字符串/,
    );
    await assert.rejects(
      () => handleBridgeAction(sCtx, "create_calendar", { title: "测试", color: "#123456" }, { pluginVersion: "1.2.0" }),
      /宿主色板/,
    );
    const cloze = await handleBridgeAction(
      sCtx,
      "create_flashcard",
      { deckId: 1, type: "cloze", prompt: "TCP 使用 {{c1::三次握手::连接建立}} 建立连接。", data: {} },
      { pluginVersion: "1.2.0" },
    );
    assert.equal(cloze.data.blanks.length, 1);
    assert.equal(cloze.prompt[0].children.filter((c) => c.type === "flashcard-blank").length, 1);

    const pingRes = await handleBridgeAction(sCtx, "ping", {}, { pluginVersion: "1.2.0" });
    assert.equal("dataTableChannel" in pingRes, false);

    console.log("  [OK] Core Markdown/Cloze/Calendar/Ping regression checks passed.");
  }

  console.log("BRIDGE_UNIT_TESTS_PASSED");
} finally {
  await rm(tmpRoot, { recursive: true, force: true });
}
