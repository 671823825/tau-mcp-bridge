import { defineBackend, type BackendSchema, type JsonValue } from "@tau/plugins/backend";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  tightenConfigFilePermissions,
  writeBridgeConfigAtomic,
  type BridgeConfigFile,
} from "./lib/config-file";

const DEFAULT_PORT = 27124;
const MAX_PORT_ATTEMPTS = 10;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const RPC_TIMEOUT_MS = 25_000;
const LEDGER_TTL_MS = 10 * 60 * 1000;
const MAX_LEDGER_ENTRIES = 500;

export type RpcOutcome = "completed" | "failed" | "unknown" | "cancelled" | "not_executed";

interface RpcReply {
  ok: boolean;
  result?: JsonValue;
  error?: string;
  outcome?: RpcOutcome;
  rpcId: string;
  requestId?: string;
  deduplicated?: boolean;
}

interface PendingWaiter {
  resolve: (value: RpcReply) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LedgerEntry {
  rpcId: string;
  clientRequestId?: string;
  action: string;
  paramsHash: string;
  status: "pending" | RpcOutcome;
  createdAt: number;
  updatedAt: number;
  result?: JsonValue;
  error?: string;
  outcome?: RpcOutcome;
  waiters: PendingWaiter[];
}

function getBridgeConfigPath(): string {
  const override = process.env.TAU_BRIDGE_CONFIG;
  if (override && override.trim()) return override.trim();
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

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

function computeParamsHash(action: string, params: JsonValue): string {
  return crypto
    .createHash("sha256")
    .update(`${action}\n${canonicalize(params)}`)
    .digest("hex");
}

async function readRawJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 8 MiB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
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

export interface BridgeServerOptions {
  port?: number;
  token: string;
  workspaceId: string | null;
  timeoutMs?: number;
  isFrontendReady: () => boolean;
  emitRequest: (payload: {
    id: string;
    action: string;
    params: JsonValue;
    requestId?: string;
  }) => void;
  emitCancel: (payload: { id: string; requestId?: string; reason: string }) => void;
}

export interface BridgeServerController {
  server: http.Server;
  getPort: () => number;
  getHandledCount: () => number;
  setToken: (next: string) => void;
  respond: (payload: RespondPayload) => void;
  dispose: () => Promise<void>;
}

/**
 * 独立可测的本地回环桥接 HTTP 服务控制器。
 * 支持：Bearer 鉴权、requestId 幂等去重与参数指纹校验、取消传递（POST /cancel）、
 * 超时 unknown 状态账本与事后核实（action: check_request）。
 */
export async function startBridgeServer(
  options: BridgeServerOptions,
): Promise<BridgeServerController> {
  const timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
  let token = options.token;
  let boundPort = options.port ?? DEFAULT_PORT;
  let handledCount = 0;

  const ledger = new Map<string, LedgerEntry>();
  const requestIdIndex = new Map<string, string>();

  const pruneLedger = () => {
    const now = Date.now();
    for (const [rpcId, entry] of ledger.entries()) {
      if (entry.waiters.length > 0 || entry.status === "pending") continue;
      if (now - entry.updatedAt > LEDGER_TTL_MS) {
        ledger.delete(rpcId);
        if (entry.clientRequestId && requestIdIndex.get(entry.clientRequestId) === rpcId) {
          requestIdIndex.delete(entry.clientRequestId);
        }
      }
    }
    if (ledger.size > MAX_LEDGER_ENTRIES) {
      const removable = [...ledger.values()]
        .filter((e) => e.waiters.length === 0 && e.status !== "pending")
        .sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = ledger.size - MAX_LEDGER_ENTRIES;
      for (let i = 0; i < excess && i < removable.length; i += 1) {
        const entry = removable[i];
        ledger.delete(entry.rpcId);
        if (entry.clientRequestId && requestIdIndex.get(entry.clientRequestId) === entry.rpcId) {
          requestIdIndex.delete(entry.clientRequestId);
        }
      }
    }
  };

  const resolveEntryWaiters = (entry: LedgerEntry, reply: RpcReply) => {
    const waiters = entry.waiters.splice(0, entry.waiters.length);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(reply);
    }
  };

  const lookupEntry = (id: string): LedgerEntry | undefined => {
    const direct = ledger.get(id);
    if (direct) return direct;
    const mapped = requestIdIndex.get(id);
    return mapped ? ledger.get(mapped) : undefined;
  };

  const formatCheckRequest = (id: string): JsonValue => {
    const entry = lookupEntry(id);
    if (!entry) {
      return { found: false, id };
    }
    return {
      found: true,
      rpcId: entry.rpcId,
      requestId: entry.clientRequestId ?? null,
      action: entry.action,
      status: entry.status,
      outcome: entry.outcome ?? (entry.status === "pending" ? null : entry.status),
      result: entry.result ?? null,
      error: entry.error ?? null,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  };

  const addWaiter = (entry: LedgerEntry): Promise<RpcReply> =>
    new Promise<RpcReply>((resolve) => {
      const timer = setTimeout(() => {
        const idx = entry.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) entry.waiters.splice(idx, 1);
        if (entry.status === "pending") {
          entry.status = "unknown";
          entry.outcome = "unknown";
          entry.updatedAt = Date.now();
          entry.error = `操作 '${entry.action}' 等待 Tau 前端响应超时（${Math.round(timeoutMs / 1000)}s），结果未知（操作可能已在 Tau 中完成）。请先核实状态或用 tau_check_request 查询 ${entry.clientRequestId ?? entry.rpcId}，切勿盲目重复创建。`;
          options.emitCancel({
            id: entry.rpcId,
            ...(entry.clientRequestId ? { requestId: entry.clientRequestId } : {}),
            reason: "timeout",
          });
        }
        resolve({
          ok: false,
          outcome: "unknown",
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          error:
            entry.error ??
            `操作 '${entry.action}' 等待 Tau 前端响应超时，结果未知。`,
        });
      }, timeoutMs);
      entry.waiters.push({ resolve, timer });
    });

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, {
        ok: true,
        frontendReady: options.isFrontendReady(),
        workspaceId: options.workspaceId,
        port: boundPort,
      });
      return;
    }

    if (req.method === "POST" && req.url === "/cancel") {
      if (!verifyBearer(req.headers.authorization, token)) {
        sendJson(res, 401, {
          ok: false,
          outcome: "not_executed",
          error: "Unauthorized: invalid bridge token",
        });
        return;
      }
      void readRawJsonBody(req)
        .then((obj) => {
          const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : "";
          if (!id) {
            sendJson(res, 400, { ok: false, outcome: "not_executed", error: "Missing id field" });
            return;
          }
          const entry = lookupEntry(id);
          if (!entry) {
            // 仍尽力转发取消信号，以防请求刚被触发尚未登记或跨端标识
            options.emitCancel({ id, reason: "client_cancelled" });
            sendJson(res, 200, { ok: true, found: false, cancelled: false, id });
            return;
          }
          if (entry.status === "pending" || entry.waiters.length > 0) {
            entry.status = "cancelled";
            entry.outcome = "cancelled";
            entry.updatedAt = Date.now();
            entry.error = "操作已收到取消请求（若写入已提交至 Tau 数据库，取消不会回滚已完成的写入）。";
            options.emitCancel({
              id: entry.rpcId,
              ...(entry.clientRequestId ? { requestId: entry.clientRequestId } : {}),
              reason: "client_cancelled",
            });
            resolveEntryWaiters(entry, {
              ok: false,
              outcome: "cancelled",
              rpcId: entry.rpcId,
              requestId: entry.clientRequestId,
              error: entry.error,
            });
            sendJson(res, 200, {
              ok: true,
              found: true,
              cancelled: true,
              rpcId: entry.rpcId,
              requestId: entry.clientRequestId,
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            found: true,
            cancelled: false,
            status: entry.status,
            rpcId: entry.rpcId,
            requestId: entry.clientRequestId,
          });
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 400, { ok: false, outcome: "not_executed", error: msg });
        });
      return;
    }

    if (req.method === "POST" && req.url === "/rpc") {
      if (!verifyBearer(req.headers.authorization, token)) {
        sendJson(res, 401, {
          ok: false,
          outcome: "not_executed",
          error: "Unauthorized: invalid bridge token",
        });
        return;
      }

      void readRawJsonBody(req)
        .then((obj) => {
          pruneLedger();
          const action = typeof obj.action === "string" ? obj.action.trim() : "";
          if (!action) {
            sendJson(res, 400, {
              ok: false,
              outcome: "not_executed",
              error: "Missing action field",
            });
            return;
          }
          const params = (obj.params ?? {}) as JsonValue;
          const clientRequestId =
            typeof obj.requestId === "string" && obj.requestId.trim()
              ? obj.requestId.trim()
              : typeof (params && typeof params === "object" && !Array.isArray(params)
                    ? (params as Record<string, unknown>).requestId
                    : undefined) === "string" &&
                  String((params as Record<string, unknown>).requestId).trim()
                ? String((params as Record<string, unknown>).requestId).trim()
                : undefined;

          if (action === "check_request") {
            const targetId =
              params && typeof params === "object" && !Array.isArray(params)
                ? String(
                    (params as Record<string, unknown>).requestId ??
                      (params as Record<string, unknown>).id ??
                      "",
                  ).trim()
                : "";
            if (!targetId) {
              sendJson(res, 400, {
                ok: false,
                outcome: "not_executed",
                error: "check_request 需要 id 或 requestId 参数",
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              outcome: "completed",
              result: formatCheckRequest(targetId),
            });
            return;
          }

          if (clientRequestId && clientRequestId.length > 128) {
            sendJson(res, 400, {
              ok: false,
              outcome: "not_executed",
              error: "requestId 长度不能超过 128 个字符",
            });
            return;
          }

          const paramsHash = computeParamsHash(action, params);
          if (clientRequestId) {
            const existing = lookupEntry(clientRequestId);
            if (existing && existing.status !== "failed") {
              if (existing.paramsHash !== paramsHash) {
                sendJson(res, 409, {
                  ok: false,
                  outcome: "not_executed",
                  requestId: clientRequestId,
                  rpcId: existing.rpcId,
                  error: `requestId '${clientRequestId}' 已被不同操作或参数使用，请更换新的 requestId。`,
                });
                return;
              }
              if (existing.status === "completed") {
                sendJson(res, 200, {
                  ok: true,
                  outcome: "completed",
                  result: existing.result,
                  rpcId: existing.rpcId,
                  requestId: clientRequestId,
                  deduplicated: true,
                });
                return;
              }
              if (existing.status === "pending") {
                void addWaiter(existing).then((reply) => sendJson(res, 200, reply));
                return;
              }
              if (existing.status === "unknown") {
                sendJson(res, 200, {
                  ok: false,
                  outcome: "unknown",
                  rpcId: existing.rpcId,
                  requestId: clientRequestId,
                  error:
                    existing.error ??
                    `requestId '${clientRequestId}' 上次请求已超时且结果未知，请先调用 tau_check_request 核实状态。`,
                });
                return;
              }
              if (existing.status === "cancelled") {
                sendJson(res, 200, {
                  ok: false,
                  outcome: "cancelled",
                  rpcId: existing.rpcId,
                  requestId: clientRequestId,
                  error:
                    existing.error ??
                    `requestId '${clientRequestId}' 上次请求已取消（若写入已提交则不会回滚），请先核实状态再决定是否使用新 requestId 重试。`,
                });
                return;
              }
            }
          }

          if (!options.isFrontendReady()) {
            sendJson(res, 503, {
              ok: false,
              outcome: "not_executed",
              error: "Tau 插件前端尚未连接，请保持当前 Tau 资料库窗口处于打开状态。",
            });
            return;
          }

          const rpcId = crypto.randomUUID();
          const now = Date.now();
          const entry: LedgerEntry = {
            rpcId,
            clientRequestId,
            action,
            paramsHash,
            status: "pending",
            createdAt: now,
            updatedAt: now,
            waiters: [],
          };
          ledger.set(rpcId, entry);
          if (clientRequestId) {
            requestIdIndex.set(clientRequestId, rpcId);
          }

          const responsePromise = addWaiter(entry);
          options.emitRequest({
            id: rpcId,
            action,
            params,
            ...(clientRequestId ? { requestId: clientRequestId } : {}),
          });

          void responsePromise.then((reply) => {
            handledCount += 1;
            sendJson(res, 200, reply);
          });
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 400, { ok: false, outcome: "not_executed", error: msg });
        });
      return;
    }

    sendJson(res, 404, { ok: false, outcome: "not_executed", error: "Not Found" });
  });

  boundPort = await listenOnAvailablePort(server, boundPort);

  return {
    server,
    getPort: () => boundPort,
    getHandledCount: () => handledCount,
    setToken: (next: string) => {
      token = next;
    },
    respond: (payload: RespondPayload) => {
      const entry = ledger.get(payload.id);
      if (!entry) return;
      entry.status = payload.ok ? "completed" : "failed";
      entry.outcome = payload.ok ? "completed" : "failed";
      entry.result = payload.ok ? payload.result : undefined;
      entry.error = payload.ok ? undefined : payload.error;
      entry.updatedAt = Date.now();
      resolveEntryWaiters(entry, {
        ok: payload.ok,
        outcome: entry.outcome,
        result: entry.result,
        error: entry.error,
        rpcId: entry.rpcId,
        requestId: entry.clientRequestId,
      });
    },
    dispose: async () => {
      for (const entry of ledger.values()) {
        if (entry.waiters.length > 0) {
          resolveEntryWaiters(entry, {
            ok: false,
            outcome: entry.status === "pending" ? "not_executed" : entry.outcome ?? "unknown",
            rpcId: entry.rpcId,
            requestId: entry.clientRequestId,
            error: "Tau 插件后台正在停止",
          });
        }
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export default defineBackend({
  create() {
    return {
      async activate(ctx) {
        const configPath = getBridgeConfigPath();
        await tightenConfigFilePermissions(configPath);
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

        const controller = await startBridgeServer({
          port: preferredPort,
          token,
          workspaceId: ctx.workspaceId,
          timeoutMs: RPC_TIMEOUT_MS,
          isFrontendReady: () => frontendReady,
          emitRequest: (payload) => {
            ctx.rpc.emit("bridge.request", payload);
          },
          emitCancel: (payload) => {
            ctx.rpc.emit("bridge.cancel", payload);
          },
        });

        let persistQueue: Promise<void> = Promise.resolve();
        const persistConfig = (): Promise<void> => {
          const snapshot: BridgeConfigFile = {
            port: controller.getPort(),
            token,
            workspaceId: ctx.workspaceId,
            pid: process.pid,
            updatedAt: Date.now(),
          };
          const task = persistQueue.then(() => writeBridgeConfigAtomic(configPath, snapshot));
          persistQueue = task.catch(() => {});
          return task;
        };

        await persistConfig();

        ctx.register(
          ctx.rpc.register(
            "bridge.hello",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => {
              frontendReady = true;
              return {
                running: true,
                port: controller.getPort(),
                workspaceId: ctx.workspaceId,
                configPath,
                frontendReady,
                handledCount: controller.getHandledCount(),
              };
            },
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.status",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => ({
              running: controller.server.listening,
              port: controller.getPort(),
              workspaceId: ctx.workspaceId,
              configPath,
              frontendReady,
              handledCount: controller.getHandledCount(),
            }),
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.respond",
            { input: respondInputSchema(), output: jsonRecordSchema() },
            (raw) => {
              const payload = raw as unknown as RespondPayload;
              controller.respond(payload);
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
              controller.setToken(token);
              await persistConfig();
              return {
                running: controller.server.listening,
                port: controller.getPort(),
                workspaceId: ctx.workspaceId,
                configPath,
                frontendReady,
                handledCount: controller.getHandledCount(),
                rotatedAt: Date.now(),
              };
            },
          ),
        );

        ctx.register({
          async dispose() {
            frontendReady = false;
            await controller.dispose();
          },
        });
      },
    };
  },
});
