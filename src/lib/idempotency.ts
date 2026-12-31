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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * 前端请求取消控制器与短时 requestId 幂等缓存（与后台账本形成双保险）。
 */
export class FrontendExecutionRegistry {
  private readonly controllers = new Map<string, AbortController>();
  private readonly aliasToRpcId = new Map<string, string>();
  private readonly cache = new Map<string, CachedResult>();

  start(rpcId: string, requestId?: string): AbortController {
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
    const fp = `${action}:${stableStringify(params)}`;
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
      fingerprint: `${action}:${stableStringify(params)}`,
      ok: outcome.ok,
      result: outcome.result,
      error: outcome.error,
      at: Date.now(),
    });
  }
}
