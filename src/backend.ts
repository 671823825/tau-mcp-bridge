import { defineBackend, type BackendSchema, type JsonValue } from "@tau/plugins/backend";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import {
  removeBridgeConfigIfOwned,
  resolveWorkspaceConfigPath,
  writeBridgeConfigAtomic,
  type BridgeConfigFile,
} from "./lib/config-file";
import type { ActionResumeState } from "./lib/types";

const DEFAULT_PORT = 27124;
const MAX_PORT_ATTEMPTS = 32;
// 对齐官方 BACKEND_LIMITS.messageBytes (1 MiB)，为 RPC 包装字段留出安全余量
const MAX_BODY_BYTES = 960 * 1024;
const MAX_JSON_DEPTH = 60;
const RPC_TIMEOUT_MS = 25_000;
const LEDGER_TTL_MS = 10 * 60 * 1000;
const MAX_LEDGER_ENTRIES = 500;

export type RpcOutcome =
  | "completed"
  | "failed"
  | "partial"
  | "unknown"
  | "cancelled"
  | "not_executed";

interface RpcReply {
  ok: boolean;
  result?: JsonValue;
  error?: string;
  outcome?: RpcOutcome;
  resumable?: boolean;
  rpcId: string;
  requestId?: string;
  workspaceId?: string | null;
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
  resumable?: boolean;
  waiters: PendingWaiter[];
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

export interface RespondPayload {
  id: string;
  ok: boolean;
  result?: JsonValue;
  error?: string;
  partialCommit?: boolean;
  resumable?: boolean;
  notExecuted?: boolean;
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
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

/**
 * 归一化业务参数：剥离顶层控制字段 requestId，确保首次省略 requestId（MCP 自动生成）
 * 与后续在参数中显式回传该 requestId 续建/去重时，参数指纹完全一致。
 */
function normalizeBusinessParams(params: JsonValue): JsonValue {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params;
  }
  const copy: Record<string, JsonValue> = { ...(params as Record<string, JsonValue>) };
  delete copy.requestId;
  return copy;
}

function computeParamsHash(action: string, params: JsonValue): string {
  return crypto
    .createHash("sha256")
    .update(`${action}\n${canonicalize(normalizeBusinessParams(params))}`)
    .digest("hex");
}

/**
 * 在写入账本与派发官方 RPC 之前预检载荷安全性，防止触发官方 backendJson 抛错污染账本。
 */
function assertSafeBackendPayload(value: unknown): void {
  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_JSON_DEPTH) {
      throw new Error(`请求载荷嵌套深度超过上限 (${MAX_JSON_DEPTH})`);
    }
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") {
        throw new Error(`请求载荷包含保留字段：${key}`);
      }
      visit(item, depth + 1);
    }
  };
  visit(value, 0);
  const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new Error(`请求载荷超出限制（${bytes} > ${MAX_BODY_BYTES} 字节）`);
  }
}

async function readRawJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes limit`);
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

function extractResumeState(partialResult: JsonValue | undefined): ActionResumeState | undefined {
  if (!partialResult || typeof partialResult !== "object" || Array.isArray(partialResult)) {
    return undefined;
  }
  const obj = partialResult as Record<string, unknown>;
  const createdCount = typeof obj.createdCount === "number" ? obj.createdCount : undefined;
  const createdIndices = Array.isArray(obj.createdIndices)
    ? obj.createdIndices.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
    : undefined;
  // 仅向前端下发精简卡片摘要（含 id/deckId/type），防止大批量续建时 params + cards 双倍叠加超 960 KiB 上限
  const compactCards = Array.isArray(obj.cards)
    ? obj.cards.map((item, idx) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, JsonValue>;
          return {
            ...(rec.id !== undefined ? { id: rec.id } : { index: idx }),
            ...(rec.deckId !== undefined ? { deckId: rec.deckId } : {}),
            ...(rec.type !== undefined ? { type: rec.type } : {}),
            ...(rec.answer !== undefined ? { answer: rec.answer } : {}),
          } as JsonValue;
        }
        return item as JsonValue;
      })
    : undefined;
  if (createdCount === undefined && !createdIndices?.length) return undefined;
  return {
    ...(createdCount !== undefined ? { createdCount } : {}),
    ...(createdIndices ? { createdIndices } : {}),
    ...(compactCards ? { cards: compactCards } : {}),
  };
}

async function loadExistingWorkspaceConfig(
  configPath: string,
  expectedWorkspaceId: string | null,
): Promise<Partial<BridgeConfigFile>> {
  try {
    const text = await readFile(configPath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const candidate = parsed as Partial<BridgeConfigFile>;
      // 严禁跨资料库复用 token 或端口：仅当已有配置明确属于同一 workspaceId 时才沿用
      if ((candidate.workspaceId ?? null) === expectedWorkspaceId) {
        return candidate;
      }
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
      const useEphemeral =
        startPort === 0 || attempt >= MAX_PORT_ATTEMPTS || startPort + attempt > 65535;
      const port = useEphemeral ? 0 : startPort + attempt;
      const onError = (err: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        if (err.code === "EADDRINUSE" && !useEphemeral) {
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
  instanceId?: string;
  timeoutMs?: number;
  isFrontendReady: () => boolean;
  emitRequest: (payload: {
    id: string;
    action: string;
    params: JsonValue;
    requestId?: string;
    resumeState?: ActionResumeState;
  }) => void;
  emitCancel: (payload: { id: string; requestId?: string; reason: string }) => void;
}

export interface BridgeServerController {
  server: http.Server;
  getPort: () => number;
  getHandledCount: () => number;
  getInstanceId: () => string;
  setToken: (next: string) => void;
  respond: (payload: RespondPayload) => void;
  dispose: () => Promise<void>;
}

/**
 * 独立可测的本地回环桥接 HTTP 服务控制器。
 * 支持：Bearer 鉴权、强制 X-Tau-Workspace-Id 多资料库隔离校验、requestId 剥离式参数指纹与幂等去重、
 * 取消传递（POST /cancel）、partial 部分提交状态（含前后端续建状态透传）、超时 unknown 账本与事后核实（check_request）。
 */
export async function startBridgeServer(
  options: BridgeServerOptions,
): Promise<BridgeServerController> {
  const timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
  const instanceId = options.instanceId ?? crypto.randomUUID();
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
      return { found: false, id, workspaceId: options.workspaceId };
    }
    return {
      found: true,
      workspaceId: options.workspaceId,
      rpcId: entry.rpcId,
      requestId: entry.clientRequestId ?? null,
      action: entry.action,
      status: entry.status,
      outcome: entry.outcome ?? (entry.status === "pending" ? null : entry.status),
      resumable: Boolean(entry.resumable),
      result: entry.result ?? null,
      error: entry.error ?? null,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  };

  /**
   * 强校验多资料库隔离身份：
   * 1. header 与 body 同时携带 workspaceId 且不一致 -> 409 WORKSPACE_MISMATCH
   * 2. 当前实例绑定了 workspaceId 但请求未携带任何 workspaceId -> 400 WORKSPACE_ID_REQUIRED
   * 3. 请求携带的 workspaceId 与当前实例 workspaceId 不等（含实例为 null 但请求指定了库）-> 409 WORKSPACE_MISMATCH
   */
  const rejectIfWorkspaceInvalid = (
    req: IncomingMessage,
    res: ServerResponse,
    body?: Record<string, unknown>,
  ): boolean => {
    const rawHeader = req.headers["x-tau-workspace-id"];
    const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const headerWs = typeof headerStr === "string" && headerStr.trim() ? headerStr.trim() : null;
    const bodyWs =
      body && typeof body.workspaceId === "string" && body.workspaceId.trim()
        ? body.workspaceId.trim()
        : null;

    if (headerWs && bodyWs && headerWs !== bodyWs) {
      sendJson(res, 409, {
        ok: false,
        outcome: "not_executed",
        code: "WORKSPACE_MISMATCH",
        expectedWorkspaceId: headerWs,
        actualWorkspaceId: options.workspaceId,
        error: `请求头 X-Tau-Workspace-Id ('${headerWs}') 与请求体 workspaceId ('${bodyWs}') 不一致，已拦截执行。`,
      });
      return true;
    }

    const requestedWorkspace = headerWs ?? bodyWs;
    if (options.workspaceId !== null) {
      if (!requestedWorkspace) {
        sendJson(res, 400, {
          ok: false,
          outcome: "not_executed",
          code: "WORKSPACE_ID_REQUIRED",
          actualWorkspaceId: options.workspaceId,
          error:
            "缺少目标资料库标识（X-Tau-Workspace-Id）。请升级至与插件匹配的固定版本 MCP 脚本（v1.2.0）并在请求中携带目标 workspaceId。",
        });
        return true;
      }
      if (requestedWorkspace !== options.workspaceId) {
        sendJson(res, 409, {
          ok: false,
          outcome: "not_executed",
          code: "WORKSPACE_MISMATCH",
          expectedWorkspaceId: requestedWorkspace,
          actualWorkspaceId: options.workspaceId,
          error: `目标资料库不匹配：请求绑定的资料库为 '${requestedWorkspace}'，但当前端口服务属于 '${options.workspaceId}'。已拦截执行以防跨库误操作，请使用 tau_list_workspaces / tau_select_workspace 核对绑定。`,
        });
        return true;
      }
    } else if (requestedWorkspace) {
      sendJson(res, 409, {
        ok: false,
        outcome: "not_executed",
        code: "WORKSPACE_MISMATCH",
        expectedWorkspaceId: requestedWorkspace,
        actualWorkspaceId: null,
        error: `当前桥接实例未绑定具体 workspaceId，但请求期望资料库 '${requestedWorkspace}'，已拦截执行。`,
      });
      return true;
    }
    return false;
  };

  const addWaiter = (entry: LedgerEntry): Promise<RpcReply> =>
    new Promise<RpcReply>((resolve) => {
      const timer = setTimeout(() => {
        if (entry.status === "pending") {
          entry.status = "unknown";
          entry.outcome = "unknown";
          entry.updatedAt = Date.now();
          entry.error = `操作 '${entry.action}' 等待 Tau 前端响应超时（${Math.round(timeoutMs / 1000)}s），结果未知（操作可能已在 Tau 中完成或部分提交）。请先调用 tau_check_request 查询 ${entry.clientRequestId ?? entry.rpcId} 核实状态，切勿盲目重复创建。`;
          options.emitCancel({
            id: entry.rpcId,
            ...(entry.clientRequestId ? { requestId: entry.clientRequestId } : {}),
            reason: "timeout",
          });
          // 同步唤醒挂载在同一 pending 条目上的所有并发等待者，避免后续 waiter 继续空等
          resolveEntryWaiters(entry, {
            ok: false,
            outcome: "unknown",
            ...(entry.resumable ? { resumable: true } : {}),
            ...(entry.result !== undefined ? { result: entry.result } : {}),
            rpcId: entry.rpcId,
            requestId: entry.clientRequestId,
            workspaceId: options.workspaceId,
            error: entry.error,
          });
          return;
        }
        const idx = entry.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) entry.waiters.splice(idx, 1);
        resolve({
          ok: false,
          outcome: entry.outcome ?? "unknown",
          ...(entry.resumable ? { resumable: true } : {}),
          ...(entry.result !== undefined ? { result: entry.result } : {}),
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          workspaceId: options.workspaceId,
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
        instanceId,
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
          if (rejectIfWorkspaceInvalid(req, res, obj)) return;
          const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : "";
          if (!id) {
            sendJson(res, 400, { ok: false, outcome: "not_executed", error: "Missing id field" });
            return;
          }
          const entry = lookupEntry(id);
          if (!entry) {
            // 账本中无此请求时不盲发前端取消信号，避免污染其他在途操作
            sendJson(res, 200, {
              ok: true,
              found: false,
              cancelled: false,
              id,
              workspaceId: options.workspaceId,
            });
            return;
          }
          if (entry.status === "pending" || entry.waiters.length > 0) {
            entry.status = "cancelled";
            entry.outcome = "cancelled";
            entry.updatedAt = Date.now();
            entry.error =
              "操作已收到取消请求（若写入已提交至 Tau，取消不会回滚已完成的写入；请用 tau_check_request 核实最终状态）。";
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
              workspaceId: options.workspaceId,
              error: entry.error,
            });
            sendJson(res, 200, {
              ok: true,
              found: true,
              cancelled: true,
              rpcId: entry.rpcId,
              requestId: entry.clientRequestId,
              workspaceId: options.workspaceId,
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
            workspaceId: options.workspaceId,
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
          if (rejectIfWorkspaceInvalid(req, res, obj)) return;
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
          const rawParams = (obj.params ?? {}) as JsonValue;
          assertSafeBackendPayload(rawParams);

          const clientRequestId =
            typeof obj.requestId === "string" && obj.requestId.trim()
              ? obj.requestId.trim()
              : typeof (rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                    ? (rawParams as Record<string, unknown>).requestId
                    : undefined) === "string" &&
                  String((rawParams as Record<string, unknown>).requestId).trim()
                ? String((rawParams as Record<string, unknown>).requestId).trim()
                : undefined;

          if (action === "check_request") {
            const targetId =
              rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                ? String(
                    (rawParams as Record<string, unknown>).requestId ??
                      (rawParams as Record<string, unknown>).id ??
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
              workspaceId: options.workspaceId,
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

          const params = normalizeBusinessParams(rawParams);
          const paramsHash = computeParamsHash(action, params);
          let inheritedResult: JsonValue | undefined;
          let resumeState: ActionResumeState | undefined;
          let previousRpcIdForRequest: string | undefined;

          if (clientRequestId) {
            const existing = lookupEntry(clientRequestId);
            if (existing && existing.status !== "failed") {
              if (existing.paramsHash !== paramsHash) {
                sendJson(res, 409, {
                  ok: false,
                  outcome: "not_executed",
                  requestId: clientRequestId,
                  rpcId: existing.rpcId,
                  workspaceId: options.workspaceId,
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
                  workspaceId: options.workspaceId,
                  deduplicated: true,
                });
                return;
              }
              if (existing.status === "pending") {
                void addWaiter(existing).then((reply) => sendJson(res, 200, reply));
                return;
              }
              if (existing.status === "partial") {
                if (!existing.resumable) {
                  sendJson(res, 200, {
                    ok: false,
                    outcome: "partial",
                    resumable: false,
                    result: existing.result,
                    rpcId: existing.rpcId,
                    requestId: clientRequestId,
                    workspaceId: options.workspaceId,
                    error:
                      existing.error ??
                      `requestId '${clientRequestId}' 上次请求已部分提交且不可自动重放，请先读取最新状态后再决定后续操作。`,
                  });
                  return;
                }
                // resumable=true：继承前轮已提交结果作为基线，并向前端下发 resumeState 防止前端重载后从头重跑
                inheritedResult = existing.result;
                resumeState = extractResumeState(existing.result);
                previousRpcIdForRequest = existing.rpcId;
              } else if (existing.status === "unknown") {
                sendJson(res, 200, {
                  ok: false,
                  outcome: "unknown",
                  ...(existing.result !== undefined ? { result: existing.result } : {}),
                  rpcId: existing.rpcId,
                  requestId: clientRequestId,
                  workspaceId: options.workspaceId,
                  error:
                    existing.error ??
                    `requestId '${clientRequestId}' 上次请求已超时且结果未知，请先调用 tau_check_request 核实状态。`,
                });
                return;
              } else if (existing.status === "cancelled") {
                sendJson(res, 200, {
                  ok: false,
                  outcome: "cancelled",
                  ...(existing.result !== undefined ? { result: existing.result } : {}),
                  rpcId: existing.rpcId,
                  requestId: clientRequestId,
                  workspaceId: options.workspaceId,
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
              workspaceId: options.workspaceId,
              error: "Tau 插件前端尚未连接，请保持当前 Tau 资料库窗口处于打开状态。",
            });
            return;
          }

          const rpcId = crypto.randomUUID();
          const now = Date.now();
          const emitPayload = {
            id: rpcId,
            action,
            params,
            ...(clientRequestId ? { requestId: clientRequestId } : {}),
            ...(resumeState ? { resumeState } : {}),
          };
          // 预检即将通过官方 RPC 发送的完整载荷，防止超 1 MiB 才在 emit 中途抛错
          assertSafeBackendPayload(emitPayload);

          const entry: LedgerEntry = {
            rpcId,
            clientRequestId,
            action,
            paramsHash,
            status: "pending",
            createdAt: now,
            updatedAt: now,
            ...(inheritedResult !== undefined ? { result: inheritedResult, resumable: true } : {}),
            waiters: [],
          };
          ledger.set(rpcId, entry);
          if (clientRequestId) {
            requestIdIndex.set(clientRequestId, rpcId);
          }

          const responsePromise = addWaiter(entry);
          try {
            options.emitRequest(emitPayload);
          } catch (emitErr) {
            // emit 失败立即回滚账本和定时器，绝不留 pending 脏条目
            for (const w of entry.waiters.splice(0, entry.waiters.length)) {
              clearTimeout(w.timer);
            }
            ledger.delete(rpcId);
            if (clientRequestId && requestIdIndex.get(clientRequestId) === rpcId) {
              if (previousRpcIdForRequest) {
                requestIdIndex.set(clientRequestId, previousRpcIdForRequest);
              } else {
                requestIdIndex.delete(clientRequestId);
              }
            }
            const msg = emitErr instanceof Error ? emitErr.message : String(emitErr);
            sendJson(res, 400, {
              ok: false,
              outcome: "not_executed",
              workspaceId: options.workspaceId,
              error: `派发请求到前端失败：${msg}`,
            });
            return;
          }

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
    getInstanceId: () => instanceId,
    setToken: (next: string) => {
      token = next;
    },
    respond: (payload: RespondPayload) => {
      const entry = ledger.get(payload.id);
      if (!entry) return;
      // 终态防回退保护：一旦 completed，不再被后续异常覆盖
      if (entry.status === "completed") return;
      entry.updatedAt = Date.now();

      if (payload.ok) {
        entry.status = "completed";
        entry.outcome = "completed";
        entry.result = payload.result;
        entry.error = undefined;
        entry.resumable = false;
        resolveEntryWaiters(entry, {
          ok: true,
          outcome: "completed",
          result: entry.result,
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          workspaceId: options.workspaceId,
        });
        return;
      }

      if (payload.partialCommit) {
        entry.status = "partial";
        entry.outcome = "partial";
        entry.result = payload.result;
        entry.error = payload.error ?? "操作仅部分提交";
        entry.resumable = Boolean(payload.resumable);
        resolveEntryWaiters(entry, {
          ok: false,
          outcome: "partial",
          resumable: entry.resumable,
          ...(entry.result !== undefined ? { result: entry.result } : {}),
          error: entry.error,
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          workspaceId: options.workspaceId,
        });
        return;
      }

      // 若请求已进入 cancelled / unknown，且前端未明确确认零副作用（notExecuted !== true），
      // 绝不降级覆写为可自由重放的 "failed"，杜绝中断后重放导致重复写入。
      if ((entry.status === "cancelled" || entry.status === "unknown") && !payload.notExecuted) {
        entry.error = payload.error ?? entry.error;
        resolveEntryWaiters(entry, {
          ok: false,
          outcome: entry.status,
          ...(entry.resumable ? { resumable: true } : {}),
          ...(entry.result !== undefined ? { result: entry.result } : {}),
          error: entry.error,
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          workspaceId: options.workspaceId,
        });
        return;
      }

      // 若本条目是续建请求且带有前序已建基线进度，绝不降级为可擦除历史进度的 failed
      if (entry.result !== undefined && entry.resumable) {
        entry.status = "partial";
        entry.outcome = "partial";
        entry.error = payload.error ?? "续建失败，保留前序已提交进度";
        resolveEntryWaiters(entry, {
          ok: false,
          outcome: "partial",
          resumable: true,
          result: entry.result,
          error: entry.error,
          rpcId: entry.rpcId,
          requestId: entry.clientRequestId,
          workspaceId: options.workspaceId,
        });
        return;
      }

      entry.status = "failed";
      entry.outcome = "failed";
      entry.result = undefined;
      entry.error = payload.error;
      entry.resumable = false;
      resolveEntryWaiters(entry, {
        ok: false,
        outcome: "failed",
        error: entry.error,
        rpcId: entry.rpcId,
        requestId: entry.clientRequestId,
        workspaceId: options.workspaceId,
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
            workspaceId: options.workspaceId,
            error: "Tau 插件后台正在停止",
          });
        }
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceCloseTimer);
          resolve();
        };
        server.close(finish);
        // 先立即关闭空闲 Keep-Alive 连接，给在途响应留 150ms 写出 JSON 后再兜底断开，稳控在官方 cleanupMs (3000ms) 内
        server.closeIdleConnections?.();
        const forceCloseTimer = setTimeout(() => {
          server.closeAllConnections?.();
        }, 150);
        forceCloseTimer.unref?.();
      });
    },
  };
}

export default defineBackend({
  create() {
    return {
      async activate(ctx) {
        if (typeof ctx.workspaceId !== "string" || !ctx.workspaceId.trim()) {
          throw new Error("缺少有效 workspaceId，拒绝启动多资料库隔离桥接服务。");
        }
        const workspaceId = ctx.workspaceId.trim();
        const configPath = resolveWorkspaceConfigPath(workspaceId);
        const existing = await loadExistingWorkspaceConfig(configPath, workspaceId);
        let token =
          typeof existing.token === "string" && existing.token.length >= 16
            ? existing.token
            : crypto.randomBytes(24).toString("hex");
        const preferredPort =
          typeof existing.port === "number" && existing.port >= 1024 && existing.port <= 65535
            ? existing.port
            : DEFAULT_PORT;

        const instanceId = crypto.randomUUID();
        const startedAt = Date.now();
        let frontendReady = false;
        let aclTightened = true;
        let aclWarning: string | null = null;

        const controller = await startBridgeServer({
          port: preferredPort,
          token,
          workspaceId,
          instanceId,
          timeoutMs: RPC_TIMEOUT_MS,
          isFrontendReady: () => frontendReady,
          emitRequest: (payload) => {
            ctx.rpc.emit("bridge.request", payload as unknown as JsonValue);
          },
          emitCancel: (payload) => {
            ctx.rpc.emit("bridge.cancel", payload as unknown as JsonValue);
          },
        });

        let persistQueue: Promise<void> = Promise.resolve();
        const persistConfig = (signal?: AbortSignal): Promise<void> => {
          const snapshot: BridgeConfigFile = {
            version: 2,
            port: controller.getPort(),
            token,
            workspaceId,
            instanceId,
            pid: process.pid,
            startedAt,
            updatedAt: Date.now(),
          };
          const task = persistQueue.then(async () => {
            const res = await writeBridgeConfigAtomic(configPath, snapshot, {
              runProcess: ctx.process.run,
              signal: signal ?? ctx.signal,
            });
            aclTightened = res.tightened;
            aclWarning = res.warning ?? null;
          });
          persistQueue = task.catch(() => {});
          return task;
        };

        await persistConfig(ctx.signal);

        const buildStatus = (extra?: Record<string, JsonValue>): Record<string, JsonValue> => ({
          running: controller.server.listening,
          port: controller.getPort(),
          workspaceId,
          instanceId,
          configPath,
          frontendReady,
          handledCount: controller.getHandledCount(),
          aclTightened,
          aclWarning,
          ...(extra ?? {}),
        });

        ctx.register(
          ctx.rpc.register(
            "bridge.hello",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => {
              frontendReady = true;
              return buildStatus({ running: true });
            },
          ),
        );

        ctx.register(
          ctx.rpc.register(
            "bridge.status",
            { input: nullSchema(), output: jsonRecordSchema() },
            () => buildStatus(),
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
            async (_input, { signal }) => {
              token = crypto.randomBytes(24).toString("hex");
              controller.setToken(token);
              await persistConfig(signal);
              return buildStatus({ rotatedAt: Date.now() });
            },
          ),
        );

        ctx.register({
          async dispose() {
            frontendReady = false;
            await controller.dispose();
            await persistQueue;
            await removeBridgeConfigIfOwned(configPath, {
              pid: process.pid,
              instanceId,
              workspaceId,
            });
          },
        });
      },
    };
  },
});
