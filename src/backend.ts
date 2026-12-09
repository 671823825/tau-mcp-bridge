import { defineBackend, type BackendSchema, type JsonValue } from "@tau/plugins/backend";
import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

const DEFAULT_PORT = 27124;
const MAX_PORT_ATTEMPTS = 10;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const RPC_TIMEOUT_MS = 25_000;

interface BridgeConfigFile {
  port: number;
  token: string;
  workspaceId: string | null;
  pid: number;
  updatedAt: number;
}

interface PendingRequest {
  resolve: (value: { ok: boolean; result?: JsonValue; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

function getBridgeConfigPath(): string {
  return path.join(os.homedir(), ".editor", "tau-mcp-bridge.json");
}

function nullSchema(): BackendSchema<null> {
  return {
    parse(value: unknown): null {
      if (value !== null) {
        throw new Error("Expected null input");
      }
      return null;
    },
  };
}

function jsonRecordSchema(): BackendSchema<Record<string, JsonValue>> {
  return {
    parse(value: unknown): Record<string, JsonValue> {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Expected JSON object");
      }
      return value as Record<string, JsonValue>;
    },
  };
}

interface RespondPayload {
  id: string;
  ok: boolean;
  result?: JsonValue;
  error?: string;
}

function respondInputSchema(): BackendSchema<JsonValue> {
  return {
    parse(value: unknown): JsonValue {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Expected respond object");
      }
      const obj = value as Record<string, unknown>;
      if (typeof obj.id !== "string" || typeof obj.ok !== "boolean") {
        throw new Error("Invalid respond payload: id and ok are required");
      }
      return obj as JsonValue;
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<{ action: string; params: JsonValue }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 2 MiB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.action !== "string" || !obj.action) {
    throw new Error("Missing action field");
  }
  return {
    action: obj.action,
    params: (obj.params ?? {}) as JsonValue,
  };
}

function verifyBearer(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue || !headerValue.startsWith("Bearer ")) return false;
  const provided = headerValue.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function loadExistingConfig(configPath: string): Promise<Partial<BridgeConfigFile>> {
  try {
    const text = await readFile(configPath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Partial<BridgeConfigFile>;
    }
  } catch {
    // Ignore missing or unreadable existing config
  }
  return {};
}

async function writeBridgeConfig(configPath: string, data: BridgeConfigFile): Promise<void> {
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function listenOnAvailablePort(server: http.Server, startPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryNext = () => {
      const port = startPort + attempt;
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && attempt < MAX_PORT_ATTEMPTS) {
          attempt += 1;
          tryNext();
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : port;
        resolve(boundPort);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    };

    tryNext();
  });
}

export default defineBackend({
  create() {
    return {
      async activate(ctx) {
        const configPath = getBridgeConfigPath();
        const existing = await loadExistingConfig(configPath);
        let token =
          typeof existing.token === "string" && existing.token.length >= 16
            ? existing.token
            : crypto.randomBytes(24).toString("hex");
        const preferredPort =
          typeof existing.port === "number" && existing.port >= 1024 && existing.port <= 65535
            ? existing.port
            : DEFAULT_PORT;

        let frontendReady = false;
        let boundPort = preferredPort;
        let handledCount = 0;
        const pending = new Map<string, PendingRequest>();

        const persistConfig = async () => {
          await writeBridgeConfig(configPath, {
            port: boundPort,
            token,
            workspaceId: ctx.workspaceId,
            pid: process.pid,
            updatedAt: Date.now(),
          });
        };

        const server = http.createServer((req, res) => {
          if (req.method === "GET" && req.url === "/health") {
            sendJson(res, 200, {
              ok: true,
              frontendReady,
              workspaceId: ctx.workspaceId,
              port: boundPort,
            });
            return;
          }

          if (req.method === "POST" && req.url === "/rpc") {
            if (!verifyBearer(req.headers.authorization, token)) {
              sendJson(res, 401, { ok: false, error: "Unauthorized: invalid bridge token" });
              return;
            }
            if (!frontendReady) {
              sendJson(res, 503, {
                ok: false,
                error: "Tau 插件前端尚未连接，请保持当前 Tau 资料库窗口处于打开状态。",
              });
              return;
            }

            void readJsonBody(req)
              .then(({ action, params }) => {
                const requestId = crypto.randomUUID();
                const responsePromise = new Promise<{ ok: boolean; result?: JsonValue; error?: string }>(
                  (resolve) => {
                    const timer = setTimeout(() => {
                      pending.delete(requestId);
                      resolve({ ok: false, error: `操作 '${action}' 等待 Tau 前端响应超时（25s）` });
                    }, RPC_TIMEOUT_MS);
                    pending.set(requestId, { resolve, timer });
                  },
                );

                ctx.rpc.emit("bridge.request", {
                  id: requestId,
                  action,
                  params,
                });

                return responsePromise.then((reply) => {
                  handledCount += 1;
                  sendJson(res, 200, reply);
                });
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                sendJson(res, 400, { ok: false, error: msg });
              });
            return;
          }

          sendJson(res, 404, { ok: false, error: "Not Found" });
        });

        boundPort = await listenOnAvailablePort(server, preferredPort);
        await persistConfig();

        ctx.register(
          ctx.rpc.register(
            "bridge.hello",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => {
              frontendReady = true;
              return {
                running: true,
                port: boundPort,
                workspaceId: ctx.workspaceId,
                configPath,
                frontendReady,
                handledCount,
              };
            },
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.status",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => ({
              running: server.listening,
              port: boundPort,
              workspaceId: ctx.workspaceId,
              configPath,
              frontendReady,
              handledCount,
            }),
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.respond",
            { input: respondInputSchema(), output: jsonRecordSchema() },
            (raw) => {
              const payload = raw as unknown as RespondPayload;
              const entry = pending.get(payload.id);
              if (entry) {
                clearTimeout(entry.timer);
                pending.delete(payload.id);
                entry.resolve({
                  ok: payload.ok,
                  result: payload.result,
                  error: payload.error,
                });
              }
              return { ack: true };
            },
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.rotateToken",
            { input: nullSchema(), output: jsonRecordSchema() },
            async () => {
              token = crypto.randomBytes(24).toString("hex");
              await persistConfig();
              return {
                running: server.listening,
                port: boundPort,
                workspaceId: ctx.workspaceId,
                configPath,
                frontendReady,
                handledCount,
                rotatedAt: Date.now(),
              };
            },
          ),
        );

        ctx.register({
          async dispose() {
            frontendReady = false;
            for (const [reqId, entry] of pending.entries()) {
              clearTimeout(entry.timer);
              entry.resolve({ ok: false, error: "Tau 插件后台正在停止" });
              pending.delete(reqId);
            }
            await new Promise<void>((resolve) => {
              server.close(() => resolve());
            });
          },
        });
      },
    };
  },
});
