import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

async function startMockBridge(token) {
  const calls = [];
  const cancels = [];
  let holdTimer = null;

  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, frontendReady: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/cancel") {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      cancels.push(body);
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, cancelled: true, id: body.id }));
      return;
    }
    if (req.method === "POST" && req.url === "/rpc") {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.action === "ping") {
        res.end(
          JSON.stringify({
            ok: true,
            result: { connected: true, pluginVersion: "1.1.0", dataTableChannel: true },
          }),
        );
      } else if (body.action === "create_article" && body.params?.title === "SIMULATE_UNKNOWN") {
        res.end(
          JSON.stringify({
            ok: false,
            outcome: "unknown",
            requestId: body.requestId,
            error: "模拟前端超时",
          }),
        );
      } else if (body.action === "create_article" && body.params?.title === "SIMULATE_SLOW") {
        holdTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.end(JSON.stringify({ ok: true, result: { id: "slow-1" } }));
          }
        }, 5000);
      } else if (body.action === "create_article") {
        res.end(JSON.stringify({ ok: true, result: { id: "art-1", title: body.params.title } }));
      } else if (body.action === "create_project_doc") {
        res.end(
          JSON.stringify({
            ok: true,
            result: { id: "doc-1", projectId: body.params.projectId, title: body.params.title },
          }),
        );
      } else if (body.action === "check_request") {
        res.end(
          JSON.stringify({
            ok: true,
            result: { found: true, status: "completed", requestId: body.params.requestId },
          }),
        );
      } else {
        res.end(JSON.stringify({ ok: true, result: { echo: body } }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return { server, port: addr.port, calls, cancels };
}

function createRpcClient(cfgPath) {
  const serverPath = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const child = spawn("node", [serverPath], {
    env: { ...process.env, TAU_BRIDGE_CONFIG: cfgPath },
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

const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tau-mcp-smoke-"));
const cfgPath = path.join(tmpDir, "bridge.json");
const token = crypto.randomBytes(16).toString("hex");
const { server, port, calls, cancels } = await startMockBridge(token);

try {
  await writeFile(cfgPath, JSON.stringify({ port, token }), "utf8");
  const client = createRpcClient(cfgPath);

  const initRes = await client.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1.1.1" },
  }).promise;
  assert.equal(initRes.result.serverInfo.name, "tau-notes-mcp");
  assert.equal(initRes.result.serverInfo.version, "1.1.1");
  client.notify("notifications/initialized", {});

  const listRes = await client.call("tools/list", {}).promise;
  const toolNames = new Set(listRes.result.tools.map((t) => t.name));
  for (const legacy of LEGACY_14_TOOLS) {
    assert.ok(toolNames.has(legacy), `缺少旧兼容工具：${legacy}`);
  }
  for (const required of [
    "tau_check_request",
    "tau_content_read",
    "tau_content_edit",
    "tau_list_flashcard_decks",
    "tau_create_flashcard",
    "tau_list_flashcards",
    "tau_submit_flashcard_review",
    "tau_list_calendars",
    "tau_create_calendar_event",
    "tau_list_todo_lists",
    "tau_create_todo",
    "tau_set_todo_completed",
    "tau_table_create",
    "tau_table_rows_upsert",
  ]) {
    assert.ok(toolNames.has(required), `缺少新工具：${required}`);
  }

  const pingRes = await client.call("tools/call", { name: "tau_ping", arguments: {} }).promise;
  assert.equal(pingRes.result.isError, undefined);
  assert.match(pingRes.result.content[0].text, /"connected": true/);

  const artRes = await client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "测试文章", markdown: "# Hello Tau", tags: ["test"], requestId: "req-art-1" },
  }).promise;
  assert.match(artRes.result.content[0].text, /"id": "art-1"/);

  const docRes = await client.call("tools/call", {
    name: "tau_create_project_doc",
    arguments: { projectId: "proj-1", title: "测试项目文档", markdown: "内容" },
  }).promise;
  assert.match(docRes.result.content[0].text, /"id": "doc-1"/);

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

  // Verify notifications/cancelled forwards POST /cancel & returns [OUTCOME: CANCELLED]
  const slowReq = client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "SIMULATE_SLOW", markdown: "y", requestId: "req-slow-1" },
  });
  await new Promise((r) => setTimeout(r, 80));
  client.notify("notifications/cancelled", { requestId: slowReq.id });
  const slowRes = await slowReq.promise;
  assert.equal(slowRes.result.isError, true);
  assert.match(slowRes.result.content[0].text, /\[OUTCOME: CANCELLED\]/, "Node 22/24 自定义 abort reason 必须被识别为 CANCELLED");
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(cancels.some((c) => c.id === "req-slow-1"), "应将取消转发至 POST /cancel");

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
  const splitPoint = framedHeader.length + framedBody.indexOf("中") + 2; // 刻意在汉字 UTF-8 字节中间截断
  const serverPath = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const fChild = spawn("node", [serverPath], {
    env: { ...process.env, TAU_BRIDGE_CONFIG: cfgPath },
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
  assert.match(fText, /^Content-Length:\s*\d+/i, "framed 请求应以 framed 格式回复");
  assert.match(fText, /中文拆包测试🎉/, "UTF-8 多字节拆包后应完整无乱码解析");

  // Stop mock bridge and verify graceful error message
  await new Promise((resolve) => server.close(resolve));
  const downRes = await client.call("tools/call", { name: "tau_ping", arguments: {} }).promise;
  assert.equal(downRes.result.isError, true);
  assert.match(downRes.result.content[0].text, /无法连接 Tau 本地桥接服务/);

  client.close();
  console.log(`SMOKE_TEST_PASSED: ${listRes.result.tools.length} tools, legacy compat, unknown outcome, cancel forwarding, offline fallback verified.`);
} finally {
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(tmpDir, { recursive: true, force: true });
}
