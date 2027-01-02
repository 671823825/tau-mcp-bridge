import type { JsonValue } from "@tau/plugins";

const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

interface CachedResult {
  fingerprint: string;
  ok: boolean;
  result?: JsonValue;
  error?: string;
  at: number;
}

export interface BatchProgressEntry {
  fingerprint: string;
  completedByIndex: Map<number, JsonValue>;
  updatedAt: number;
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * 归一化业务参数（剥离顶层控制字段 requestId），保证首次省略 requestId（由 MCP 自动生成）
 * 与后续显式回传该 requestId 续建/去重时，参数指纹 100% 一致。
 */
export function normalizeBusinessParams(params: unknown): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params;
  }
  const copy = { ...(params as Record<string, unknown>) };
  delete copy.requestId;
  return copy;
}

export function buildActionFingerprint(action: string, params: unknown): string {
  return `${action}:${stableStringify(normalizeBusinessParams(params))}`;
}

/**
 * 前端请求取消控制器、在途 requestId 互斥保护、短时幂等缓存与批量操作断点进度账本。
 * 必须在插件 create() 闭包内实例化，确保按资料库与启用生命周期彻底隔离。
 */
export class FrontendExecutionRegistry {
  private readonly controllers = new Map<string, AbortController>();
  private readonly aliasToRpcId = new Map<string, string>();
  private readonly cache = new Map<string, CachedResult>();
  private readonly batchProgress = new Map<string, BatchProgressEntry>();

  isRequestIdInFlight(requestId: string | undefined): boolean {
    if (!requestId) return false;
    const activeRpcId = this.aliasToRpcId.get(requestId);
    return Boolean(activeRpcId && this.controllers.has(activeRpcId));
  }

  start(rpcId: string, requestId?: string): AbortController {
    if (requestId && this.isRequestIdInFlight(requestId)) {
      throw new Error(
        `requestId '${requestId}' 正在当前资料库前端执行中，请等待前序请求完成或稍后调用 tau_check_request 核实进度，切勿并发重复提交。`,
      );
    }
    const controller = new AbortController();
    this.controllers.set(rpcId, controller);
    if (requestId) {
      this.aliasToRpcId.set(requestId, rpcId);
    }
    return controller;
  }

  finish(rpcId: string, requestId?: string): void {
    this.controllers.delete(rpcId);
    if (requestId && this.aliasToRpcId.get(requestId) === rpcId) {
      this.aliasToRpcId.delete(requestId);
    }
  }

  cancel(id: string): boolean {
    const direct = this.controllers.get(id);
    if (direct) {
      direct.abort();
      return true;
    }
    const mapped = this.aliasToRpcId.get(id);
    if (mapped) {
      const c = this.controllers.get(mapped);
      if (c) {
        c.abort();
        return true;
      }
    }
    return false;
  }

  dispose(): void {
    for (const c of this.controllers.values()) {
      c.abort();
    }
    this.controllers.clear();
    this.aliasToRpcId.clear();
    this.cache.clear();
    this.batchProgress.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.cache.entries()) {
      if (now - v.at > DEFAULT_CACHE_TTL_MS) {
        this.cache.delete(k);
      }
    }
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const entries = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at);
      const drop = entries.length - MAX_CACHE_ENTRIES;
      for (let i = 0; i < drop; i += 1) {
        this.cache.delete(entries[i][0]);
      }
    }
    for (const [k, v] of this.batchProgress.entries()) {
      if (now - v.updatedAt > DEFAULT_CACHE_TTL_MS) {
        this.batchProgress.delete(k);
      }
    }
    if (this.batchProgress.size > MAX_CACHE_ENTRIES) {
      const entries = [...this.batchProgress.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const drop = entries.length - MAX_CACHE_ENTRIES;
      for (let i = 0; i < drop; i += 1) {
        this.batchProgress.delete(entries[i][0]);
      }
    }
  }

  lookupCached(
    requestId: string | undefined,
    action: string,
    params: unknown,
  ): { hit: false } | { hit: true; ok: boolean; result?: JsonValue; error?: string } {
    if (!requestId) return { hit: false };
    this.prune();
    const entry = this.cache.get(requestId);
    if (!entry) return { hit: false };
    const fp = buildActionFingerprint(action, params);
    if (entry.fingerprint !== fp) {
      throw new Error(`requestId '${requestId}' 已被不同操作或参数使用，请更换新的 requestId。`);
    }
    return { hit: true, ok: entry.ok, result: entry.result, error: entry.error };
  }

  saveCached(
    requestId: string | undefined,
    action: string,
    params: unknown,
    outcome: { ok: boolean; result?: JsonValue; error?: string },
  ): void {
    if (!requestId) return;
    this.prune();
    this.cache.set(requestId, {
      fingerprint: buildActionFingerprint(action, params),
      ok: outcome.ok,
      result: outcome.result,
      error: outcome.error,
      at: Date.now(),
    });
  }

  /**
   * 按 requestId 获取或创建批量执行进度条目（校验去除了 requestId 的业务参数指纹），
   * 用于中断后按项跳过已成功记录，避免重复创建。
   */
  getOrCreateBatchProgress(
    requestId: string | undefined,
    action: string,
    params: unknown,
  ): BatchProgressEntry | null {
    if (!requestId) return null;
    this.prune();
    const fp = buildActionFingerprint(action, params);
    const existing = this.batchProgress.get(requestId);
    if (existing) {
      if (existing.fingerprint !== fp) {
        throw new Error(`requestId '${requestId}' 已被不同操作或参数使用，请更换新的 requestId。`);
      }
      existing.updatedAt = Date.now();
      return existing;
    }
    const created: BatchProgressEntry = {
      fingerprint: fp,
      completedByIndex: new Map(),
      updatedAt: Date.now(),
    };
    this.batchProgress.set(requestId, created);
    return created;
  }

  clearBatchProgress(requestId: string | undefined): void {
    if (!requestId) return;
    this.batchProgress.delete(requestId);
  }
}
