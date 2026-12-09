import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function startMockBridge(token) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, frontendReady: true }));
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
        res.end(JSON.stringify({ ok: true, result: { connected: true, permissions: { "articles:write": "granted" } } }));
      } else if (body.action === "create_article") {
        res.end(JSON.stringify({ ok: true, result: { id: "art-1", title: body.params.title } }));
      } else if (body.action === "create_project_doc") {
        res.end(JSON.stringify({ ok: true, result: { id: "doc-1", projectId: body.params.projectId, title: body.params.title } }));
      } else {
        res.end(JSON.stringify({ ok: true, result: { echo: body } }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return { server, port: addr.port, calls };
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
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
        waiters.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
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
const { server, port, calls } = await startMockBridge(token);

try {
  await writeFile(cfgPath, JSON.stringify({ port, token }), "utf8");
  const client = createRpcClient(cfgPath);

  const initRes = await client.call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1.0" },
  });
  assert.equal(initRes.result.serverInfo.name, "tau-notes-mcp");
  client.notify("notifications/initialized", {});

  const listRes = await client.call("tools/list", {});
  assert.equal(listRes.result.tools.length, 14);

  const pingRes = await client.call("tools/call", { name: "tau_ping", arguments: {} });
  assert.equal(pingRes.result.isError, undefined);
  assert.match(pingRes.result.content[0].text, /"connected": true/);

  const artRes = await client.call("tools/call", {
    name: "tau_create_article",
    arguments: { title: "测试文章", markdown: "# Hello Tau", tags: ["test"] },
  });
  assert.match(artRes.result.content[0].text, /"id": "art-1"/);

  const docRes = await client.call("tools/call", {
    name: "tau_create_project_doc",
    arguments: { projectId: "proj-1", title: "测试项目文档", markdown: "内容" },
  });
  assert.match(docRes.result.content[0].text, /"id": "doc-1"/);
  assert.equal(calls.length, 3);

  // Stop mock bridge and verify graceful error message (isError: true, no crash)
  await new Promise((resolve) => server.close(resolve));
  const downRes = await client.call("tools/call", { name: "tau_ping", arguments: {} });
  assert.equal(downRes.result.isError, true);
  assert.match(downRes.result.content[0].text, /无法连接 Tau 本地桥接服务/);

  client.close();
  console.log("SMOKE_TEST_PASSED: 14 tools, RPC auth, error fallback verified.");
} finally {
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(tmpDir, { recursive: true, force: true });
}
