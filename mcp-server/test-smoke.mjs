import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LEGACY_14_TOOLS = [
  "tau_ping",
  "tau_list_articles",
  "tau_get_article",
  "tau_create_article",
  "tau_update_article",
  "tau_list_cards",
  "tau_create_card",
  "tau_list_projects",
  "tau_create_project",
  "tau_get_project_tree",
  "tau_create_project_doc",
  "tau_get_project_doc",
  "tau_update_project_doc",
  "tau_search_notes",
];

function workspaceConfigFilename(workspaceId) {
  const raw = workspaceId && workspaceId.trim() ? workspaceId.trim() : "__default__";
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const safePrefix = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 32);
  return `${safePrefix || "ws"}-${hash}.json`;
}

async function startMockBridge({ workspaceId, token, instanceId = crypto.randomUUID() }) {
  const calls = [];
  const cancels = [];
  const partialSeen = new Map();
  let holdTimer = null;

  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      const addr = server.address();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          frontendReady: true,
          workspaceId,
          instanceId,
          port: addr.port,
        }),
      );
      return;
    }

    const reqWs = req.headers["x-tau-workspace-id"];
    if (!reqWs) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          outcome: "not_executed",
          code: "WORKSPACE_ID_REQUIRED",
          error: "Missing X-Tau-Workspace-Id",
        }),
      );
      return;
    }
    if (reqWs !== workspaceId) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          outcome: "not_executed",
          code: "WORKSPACE_MISMATCH",
          expectedWorkspaceId: reqWs,
          actualWorkspaceId: workspaceId,
          error: `Workspace mismatch: expected ${reqWs}, actual ${workspaceId}`,
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/cancel") {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      cancels.push({ ...body, headerWorkspaceId: reqWs });
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, cancelled: true, id: body.id, workspaceId }));
      return;
    }

    if (req.method === "POST" && req.url === "/rpc") {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      // 断言 MCP 发往 /rpc 的 params（非 check_request）已剥离顶层 requestId，避免前后指纹冲突
      if (body.action !== "check_request" && body.params && typeof body.params === "object") {
        assert.equal("requestId" in body.params, false, "发往 /rpc 的 params 应剥离 requestId 控制键");
      }
      calls.push({ ...body, headerWorkspaceId: reqWs });
      res.writeHead(200, { "Content-Type": "application/json" });

      if (body.action === "ping") {
        res.end(
          JSON.stringify({
            ok: true,
            workspaceId,
            result: { connected: true, pluginVersion: "1.2.0", workspaceId },
          }),
        );
      } else if (body.action === "create_article" && body.params?.title === "SIMULATE_UNKNOWN") {
        res.end(
          JSON.stringify({
            ok: false,
            outcome: "unknown",
            requestId: body.requestId,
            workspaceId,
            error: "模拟前端超时",
          }),
        );
      } else if (body.action === "create_flashcards" && body.params?.deckId === 999) {
        const rid = body.requestId;
        const hash = JSON.stringify(body.params);
        if (!partialSeen.has(rid)) {
          partialSeen.set(rid, hash);
          res.end(
            JSON.stringify({
              ok: false,
              outcome: "partial",
              resumable: true,
              requestId: rid,
              workspaceId,
              result: { createdCount: 2, remainingCount: 1, cards: [{ id: 1 }, { id: 2 }] },
              error: "[PARTIAL_COMMIT] 批量制卡在第 3 张前中断",
            }),
          );
        } else {
          assert.equal(partialSeen.get(rid), hash, "续建 params 必须与首次完全一致");
          res.end(
            JSON.stringify({
              ok: true,
              requestId: rid,
              workspaceId,
              result: { createdCount: 3, resumedCount: 2, cards: [{ id: 1 }, { id: 2 }, { id: 3 }] },
            }),
          );
        }
      } else if (body.action === "create_article" && body.params?.title === "SIMULATE_SLOW") {
        holdTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.end(JSON.stringify({ ok: true, workspaceId, result: { id: "slow-1", workspaceId } }));
          }
        }, 5000);
      } else if (body.action === "create_article") {
        res.end(
          JSON.stringify({
            ok: true,
            workspaceId,
            result: { id: `art-${workspaceId}`, workspaceId, title: body.params.title },
          }),
        );
      } else if (body.action === "create_project_doc") {
        res.end(
          JSON.stringify({
            ok: true,
            workspaceId,
            result: {
              id: `doc-${workspaceId}`,
              workspaceId,
              projectId: body.params.projectId,
              title: body.params.title,
            },
          }),
        );
      } else if (body.action === "check_request") {
        res.end(
          JSON.stringify({
            ok: true,
            workspaceId,
            result: { found: true, status: "completed", requestId: body.params.requestId, workspaceId },
          }),
        );
      } else {
        res.end(JSON.stringify({ ok: true, workspaceId, result: { echo: body, workspaceId } }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return { server, port: addr.port, workspaceId, token, instanceId, calls, cancels };
}

function createRpcClient(extraEnv) {
  const serverPath = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const env = { ...process.env };
  delete env.TAU_BRIDGE_CONFIG;
  delete env.TAU_BRIDGE_DIR;
  delete env.TAU_WORKSPACE_ID;
  Object.assign(env, extraEnv);

  const child = spawn("node", [serverPath], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    while (true) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });
  let seq = 1;
  return {
    child,
    call(method, params) {
      const id = seq++;
      const promise = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
        waiters.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
      return { id, promise };
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    close() {
      child.stdin.end();
    },
  };
}

async function writeWorkspaceReg(wsDir, bridge) {
  const filePath = path.join(wsDir, workspaceConfigFilename(bridge.workspaceId));
  await writeFile(
    filePath,
    JSON.stringify({
      version: 2,
      port: bridge.port,
      token: bridge.token,
      workspaceId: bridge.workspaceId,
      instanceId: bridge.instanceId,
      pid: process.pid,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }),
    "utf8",
  );
  return filePath;
}

const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tau-mcp-smoke-"));
const bridgeDir = path.join(tmpDir, "bridge-home");
const wsDir = path.join(bridgeDir, "workspaces");
await mkdir(wsDir, { recursive: true });

const bridgeA = await startMockBridge({
  workspaceId: "ws-alpha",
  token: crypto.randomBytes(16).toString("hex"),
});
const bridgeB = await startMockBridge({
  workspaceId: "ws-beta",
  token: crypto.randomBytes(16).toString("hex"),
});

try {
  /* ================================================================ */
  /* 场景 1: 单库自动锁定、自动 requestId 续建、切库后迟到取消防跨库    */
  /* ================================================================ */
  await writeWorkspaceReg(wsDir, bridgeA);

  const client = createRpcClient({ TAU_BRIDGE_DIR: bridgeDir });
  const initRes = await client.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1.2.0" },
  }).promise;
  assert.equal(initRes.result.serverInfo.name, "tau-notes-mcp");
  assert.equal(initRes.result.serverInfo.version, "1.2.0");
  client.notify("notifications/initialized", {});

  const listRes = await client.call("tools/list", {}).promise;
  const toolNames = new Set(listRes.result.tools.map((t) => t.name));
  assert.equal(listRes.result.tools.length, 67, `预期 67 个 MCP 工具，实际 ${listRes.result.tools.length}`);
  for (const legacy of LEGACY_14_TOOLS) {
    assert.ok(toolNames.has(legacy), `缺少旧兼容工具：${legacy}`);
  }
  for (const required of [
    "tau_list_workspaces",
    "tau_select_workspace",
    "tau_check_request",
    "tau_content_read",
    "tau_content_edit",
    "tau_list_flashcard_decks",
    "tau_create_flashcard",
    "tau_create_flashcards",
    "tau_list_calendars",
    "tau_create_calendar_event",
    "tau_list_todo_lists",
    "tau_create_todo",
    "tau_set_todo_completed",
  ]) {
    assert.ok(toolNames.has(required), `缺少必要工具：${required}`);
  }
  for (const name of toolNames) {
    assert.equal(name.startsWith("tau_table_"), false, `不应再暴露表格工具：${name}`);
  }

  // 首次 ping 自动锁定唯一在线资料库 ws-alpha
  const pingRes = await client.call("tools/call", { name: "tau_ping", arguments: {} }).promise;
  assert.equal(pingRes.result.isError, undefined);
  assert.match(pingRes.result.content[0].text, /"connected": true/);
  assert.match(pingRes.result.content[0].text, /"boundWorkspaceId": "ws-alpha"/);

  // 现在同时上线第二个资料库 ws-beta；验证已绑定会话不会漂移到 ws-beta
  await writeWorkspaceReg(wsDir, bridgeB);

  const artCall = client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "测试文章", markdown: "# Hello Tau", tags: ["test"], requestId: "req-art-1" },
  });
  const artRes = await artCall.promise;
  assert.match(artRes.result.content[0].text, /"id": "art-ws-alpha"/);
  assert.equal(bridgeB.calls.length, 0, "新上线 ws-beta 不得截获已绑定 ws-alpha 的连续操作");
  assert.equal(bridgeA.calls[bridgeA.calls.length - 1].headerWorkspaceId, "ws-alpha");

  // [B-P0-1] 端到端验证：首次不传 requestId -> 中断返回 mcp-<uuid> -> 把该 requestId 放入参数二次续建成功
  const fcFirst = await client.call("tools/call", {
    name: "tau_create_flashcards",
    arguments: {
      deckId: 999,
      cards: [{ type: "qa", prompt: "Q", data: { answer: "A" } }],
    },
  }).promise;
  assert.equal(fcFirst.result.isError, true);
  const fcErrText = fcFirst.result.content[0].text;
  assert.match(fcErrText, /\[OUTCOME: PARTIAL_COMMIT\]/);
  assert.match(fcErrText, /resumable: true/);
  const autoReqMatch = fcErrText.match(/requestId:\s*(mcp-[0-9a-f-]+)/i);
  assert.ok(autoReqMatch, `返回中必须包含自动生成的 mcp-<uuid> requestId: ${fcErrText}`);
  const autoReqId = autoReqMatch[1];

  const fcResume = await client.call("tools/call", {
    name: "tau_create_flashcards",
    arguments: {
      deckId: 999,
      cards: [{ type: "qa", prompt: "Q", data: { answer: "A" } }],
      requestId: autoReqId,
    },
  }).promise;
  assert.equal(fcResume.result.isError, undefined, "用自动生成的 requestId 放进参数续建必须成功");
  assert.match(fcResume.result.content[0].text, /"createdCount": 3/);

  // Verify [OUTCOME: UNKNOWN] propagation & check_request
  const unkRes = await client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "SIMULATE_UNKNOWN", markdown: "x", requestId: "req-unk-1" },
  }).promise;
  assert.equal(unkRes.result.isError, true);
  assert.match(unkRes.result.content[0].text, /\[OUTCOME: UNKNOWN\]/);
  assert.match(unkRes.result.content[0].text, /tau_check_request/);

  const checkRes = await client.call("tools/call", {
    name: "tau_check_request",
    arguments: { requestId: "req-unk-1" },
  }).promise;
  assert.equal(checkRes.result.isError, undefined);
  assert.match(checkRes.result.content[0].text, /"status": "completed"/);

  // Verify notifications/cancelled forwards POST /cancel to bound workspace & returns [OUTCOME: CANCELLED]
  const slowReq = client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "SIMULATE_SLOW", markdown: "y", requestId: "req-slow-1" },
  });
  await new Promise((r) => setTimeout(r, 80));
  client.notify("notifications/cancelled", { requestId: slowReq.id });
  const slowRes = await slowReq.promise;
  assert.equal(slowRes.result.isError, true);
  assert.match(slowRes.result.content[0].text, /\[OUTCOME: CANCELLED\]/);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(
    bridgeA.cancels.some((c) => c.id === "req-slow-1" && c.headerWorkspaceId === "ws-alpha"),
    "取消信号必须准确发往已绑定资料库 ws-alpha 并带 X-Tau-Workspace-Id",
  );
  assert.equal(bridgeB.cancels.length, 0);

  // [A-P0-2] 切库到 ws-beta 后，若客户端对原 ws-alpha 的已完成请求发迟到取消，绝不可错发至 ws-beta
  await client.call("tools/call", { name: "tau_select_workspace", arguments: { workspaceId: "ws-beta" } }).promise;
  client.notify("notifications/cancelled", { requestId: artCall.id });
  client.notify("notifications/cancelled", { requestId: "unknown-old-rpc-id" });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bridgeB.cancels.length, 0, "原 ws-alpha 的迟到取消及未知取消绝不得错发到新绑定的 ws-beta");

  /* ================================================================ */
  /* 场景 2: 多资料库同时在线时，新会话拒绝盲选、离线防漂移与显式切换   */
  /* ================================================================ */
  const multiClient = createRpcClient({ TAU_BRIDGE_DIR: bridgeDir });
  await multiClient.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "multi-smoke", version: "1.2.0" },
  }).promise;

  const wsListRes = await multiClient.call("tools/call", { name: "tau_list_workspaces", arguments: {} }).promise;
  assert.equal(wsListRes.result.isError, undefined);
  const wsListText = wsListRes.result.content[0].text;
  assert.match(wsListText, /ws-alpha/);
  assert.match(wsListText, /ws-beta/);
  assert.equal(wsListText.includes(bridgeA.token), false, "严禁暴露 token");
  assert.equal(wsListText.includes(bridgeB.token), false, "严禁暴露 token");

  const multiPing = await multiClient.call("tools/call", { name: "tau_ping", arguments: {} }).promise;
  assert.match(multiPing.result.content[0].text, /"needsWorkspaceSelection": true/);

  const blindWrite = await multiClient.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "盲写", markdown: "x" },
  }).promise;
  assert.equal(blindWrite.result.isError, true);
  assert.match(blindWrite.result.content[0].text, /tau_select_workspace/);

  const selA = await multiClient.call("tools/call", {
    name: "tau_select_workspace",
    arguments: { workspaceId: "ws-alpha" },
  }).promise;
  assert.equal(selA.result.isError, undefined);
  assert.match(selA.result.content[0].text, /"boundWorkspaceId": "ws-alpha"/);

  // 关闭 ws-alpha（ws-beta 仍在线）-> 操作必须报错，绝不静默漂移到 ws-beta
  await new Promise((resolve) => bridgeA.server.close(resolve));
  const betaCallsBefore = bridgeB.calls.length;
  const afterAlphaDown = await multiClient.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "离线测试", markdown: "x" },
  }).promise;
  assert.equal(afterAlphaDown.result.isError, true);
  assert.match(afterAlphaDown.result.content[0].text, /ws-alpha/);
  assert.match(afterAlphaDown.result.content[0].text, /拒绝自动切换/);
  assert.equal(bridgeB.calls.length, betaCallsBefore, "ws-alpha 离线后绝不得静默漂移写入 ws-beta");

  // 显式切换到 ws-beta 后恢复正常写入
  const selB = await multiClient.call("tools/call", {
    name: "tau_select_workspace",
    arguments: { workspaceId: "ws-beta" },
  }).promise;
  assert.equal(selB.result.isError, undefined);
  assert.match(selB.result.content[0].text, /"boundWorkspaceId": "ws-beta"/);

  const writeB = await multiClient.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "写入B库", markdown: "ok" },
  }).promise;
  assert.equal(writeB.result.isError, undefined);
  assert.match(writeB.result.content[0].text, /"id": "art-ws-beta"/);

  // Verify framed Content-Length mode with multi-header and split multi-byte UTF-8 Chinese payload
  const framedBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 901,
    method: "tools/call",
    params: { name: "tau_create_article", arguments: { title: "中文拆包测试🎉", markdown: "内容" } },
  });
  const framedBuf = Buffer.from(framedBody, "utf8");
  const framedHeader = Buffer.from(
    `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${framedBuf.length}\r\n\r\n`,
    "ascii",
  );
  const fullPacket = Buffer.concat([framedHeader, framedBuf]);
  const splitPoint = framedHeader.length + framedBody.indexOf("中") + 2;
  const serverPath = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const fEnv = { ...process.env, TAU_BRIDGE_DIR: bridgeDir, TAU_WORKSPACE_ID: "ws-beta" };
  delete fEnv.TAU_BRIDGE_CONFIG;
  const fChild = spawn("node", [serverPath], {
    env: fEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let fOut = Buffer.alloc(0);
  const frameDone = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Framed response timeout")), 5000);
    fChild.stdout.on("data", (d) => {
      fOut = Buffer.concat([fOut, d]);
      const sep = fOut.indexOf(Buffer.from("\r\n\r\n", "ascii"));
      if (sep !== -1) {
        const hdr = fOut.subarray(0, sep).toString("ascii");
        const m = hdr.match(/Content-Length:\s*(\d+)/i);
        if (m && fOut.length >= sep + 4 + Number.parseInt(m[1], 10)) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });
  fChild.stdin.write(fullPacket.subarray(0, splitPoint));
  await new Promise((r) => setTimeout(r, 30));
  fChild.stdin.write(fullPacket.subarray(splitPoint));
  await frameDone;
  fChild.stdin.end();
  await new Promise((r) => fChild.on("close", r));
  const fText = fOut.toString("utf8");
  assert.match(fText, /^Content-Length:\s*\d+/i);
  assert.match(fText, /中文拆包测试🎉/);

  client.close();
  multiClient.close();
  console.log(
    `SMOKE_TEST_PASSED: ${listRes.result.tools.length} tools, auto-requestId resume, cross-workspace cancel isolation, sticky binding & UTF-8 framing verified.`,
  );
} finally {
  if (bridgeA.server.listening) await new Promise((resolve) => bridgeA.server.close(resolve));
  if (bridgeB.server.listening) await new Promise((resolve) => bridgeB.server.close(resolve));
  await rm(tmpDir, { recursive: true, force: true });
}
