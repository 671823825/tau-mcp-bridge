import {
  definePlugin,
  PluginConflictError,
  PluginPermissionError,
  SIDEBAR_GROUPS,
  type JsonValue,
  type PluginContext,
} from "@tau/plugins";
import { FrontendExecutionRegistry } from "./lib/idempotency";
import { isPartialCommitError, type ActionResumeState } from "./lib/types";
import { handleBridgeAction } from "./router";
import {
  BridgeStateStore,
  connectAndRefresh,
  createBridgePage,
  queryAllPermissions,
} from "./ui/BridgePage";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

// 低于官方 BACKEND_LIMITS.messageBytes (1 MiB) 的安全阈值，为 RPC 外层封包留足余量
const SAFE_RPC_RESULT_BYTES = 860 * 1024;

function BridgeIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      width="16"
      height="16"
    >
      <path d="M7 8h10" />
      <path d="M5 12h14" />
      <path d="M8 16h8" />
      <circle cx="5" cy="8" r="2" />
      <circle cx="19" cy="16" r="2" />
    </svg>
  );
}

function formatError(err: unknown): string {
  if (err instanceof PluginPermissionError) {
    return `权限不足 (${err.permission}: ${err.reason})。请在 Tau「Tau MCP 桥接」页面点击对应分组授权或「一键授予全部权限」。`;
  }
  if (err instanceof PluginConflictError) {
    return err.message && err.message !== "Conflict"
      ? `写入冲突：${err.message}`
      : "写入冲突：目标内容刚在 Tau 内被修改，请先重新读取最新内容（含 revision / contentRevision）再重试。";
  }
  return err instanceof Error ? err.message : String(err);
}

function toStrictJson(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  const serialized = JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "number" && !Number.isFinite(v)) return null;
    return v;
  });
  return serialized === undefined ? null : (JSON.parse(serialized) as JsonValue);
}

function utf8ByteLength(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * 将超大返回值裁剪至官方 1 MiB RPC 限额内，确保已成功写入或部分提交的响应必达后台，
 * 绝不因回传体积超限导致已提交写入被误判为 failed 或永久丢失进度。
 */
export function fitResultForBackendRpc(value: JsonValue, action: string): JsonValue {
  if (utf8ByteLength(value) <= SAFE_RPC_RESULT_BYTES) {
    return value;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, JsonValue>;
    if (Array.isArray(rec.cards)) {
      const compactCards = rec.cards.map((c, idx) => {
        if (c && typeof c === "object" && !Array.isArray(c)) {
          const obj = c as Record<string, JsonValue>;
          return {
            ...(obj.id !== undefined ? { id: obj.id } : { index: idx }),
            ...(obj.deckId !== undefined ? { deckId: obj.deckId } : {}),
            ...(obj.type !== undefined ? { type: obj.type } : {}),
          };
        }
        return { index: idx };
      });
      const compacted: JsonValue = {
        ...rec,
        cards: compactCards,
        truncated: true,
        truncationNote: "返回载荷超过后台单条消息上限（1 MiB），cards 已精简为 ID 摘要；所有数据已按 createdCount 写入 Tau。",
      };
      if (utf8ByteLength(compacted) <= SAFE_RPC_RESULT_BYTES) {
        return compacted;
      }
    }
    if (Array.isArray(rec.items)) {
      const compactItems = rec.items.slice(0, 50).map((it) => {
        if (it && typeof it === "object" && !Array.isArray(it)) {
          const obj = it as Record<string, JsonValue>;
          return {
            ...(obj.id !== undefined ? { id: obj.id } : {}),
            ...(obj.title !== undefined ? { title: obj.title } : {}),
            ...(obj.kind !== undefined ? { kind: obj.kind } : {}),
          };
        }
        return it;
      });
      const compacted: JsonValue = {
        ...rec,
        items: compactItems,
        truncated: true,
        truncationNote: "返回列表超过后台单条消息上限（1 MiB），已精简展示前 50 项摘要，请缩小 limit 或分页查询。",
      };
      if (utf8ByteLength(compacted) <= SAFE_RPC_RESULT_BYTES) {
        return compacted;
      }
    }
  }
  return {
    ok: true,
    action,
    truncated: true,
    truncationNote: "操作已执行完成，但返回结果超过后台单条消息上限（1 MiB），请通过读取工具分段查询。",
  };
}

function safePushLog(
  context: PluginContext,
  store: BridgeStateStore,
  item: { id: string; at: number; action: string; ok: boolean; summary: string },
): void {
  if (!context.signal.aborted) {
    store.pushLog(item);
  }
}

export async function dispatchBridgeRequest(
  context: PluginContext,
  registry: FrontendExecutionRegistry,
  store: BridgeStateStore,
  req: {
    id: string;
    action: string;
    params: unknown;
    requestId?: string;
    resumeState?: ActionResumeState;
  },
  pluginVersion = __PLUGIN_META__.version,
): Promise<void> {
  const { id, action, params, requestId, resumeState } = req;

  // 1. 前端短时幂等保护（与后台账本双保险）
  try {
    const cached = registry.lookupCached(requestId, action, params);
    if (cached.hit) {
      const safeCachedResult = cached.ok
        ? fitResultForBackendRpc(toStrictJson(cached.result), action)
        : undefined;
      await context.backend
        .call("bridge.respond", {
          id,
          ok: cached.ok,
          ...(cached.ok
            ? { result: safeCachedResult! }
            : { error: cached.error ?? "执行失败" }),
        })
        .catch(() => {});
      safePushLog(context, store, {
        id,
        at: Date.now(),
        action,
        ok: cached.ok,
        summary: "命中 requestId 幂等缓存",
      });
      return;
    }
  } catch (err) {
    const reason = formatError(err);
    await context.backend
      .call("bridge.respond", { id, ok: false, error: reason, notExecuted: true })
      .catch(() => {});
    safePushLog(context, store, { id, at: Date.now(), action, ok: false, summary: reason });
    return;
  }

  // 2. 前端按 requestId 在途互斥锁，防止后台重启等场景下并发双循环重复写入
  let controller: AbortController;
  try {
    controller = registry.start(id, requestId);
  } catch (err) {
    const reason = formatError(err);
    await context.backend
      .call("bridge.respond", { id, ok: false, error: reason })
      .catch(() => {});
    safePushLog(context, store, { id, at: Date.now(), action, ok: false, summary: reason });
    return;
  }

  // 3. 业务执行与 bridge.respond 独立拆分为两段 try/catch，
  // 保证业务成功后即使回传异常也绝不误发 ok:false (failed) 诱发重复写入
  let execOk = false;
  let safeResult: JsonValue = null;
  let execErr: unknown = null;

  try {
    const rawResult = await handleBridgeAction(
      { plugin: context, signal: controller.signal, requestId, registry, resumeState },
      action,
      params,
      {
        pluginVersion,
        queryAllPermissions: (pluginCtx) => queryAllPermissions(pluginCtx, store),
      },
    );
    safeResult = fitResultForBackendRpc(toStrictJson(rawResult), action);
    execOk = true;
  } catch (err) {
    execErr = err;
  } finally {
    registry.finish(id, requestId);
  }

  if (execOk) {
    registry.saveCached(requestId, action, params, { ok: true, result: safeResult });
    try {
      await context.backend.call("bridge.respond", { id, ok: true, result: safeResult });
    } catch {
      // 若仍因极端体积失败，降级回传最小完成摘要，确保后台账本标记为 completed 而非 failed
      const fallback: JsonValue = {
        ok: true,
        action,
        truncated: true,
        truncationNote: "操作已成功完成，但回传体积受限已降级为最小摘要。",
      };
      await context.backend.call("bridge.respond", { id, ok: true, result: fallback }).catch(() => {});
    }
    safePushLog(context, store, { id, at: Date.now(), action, ok: true, summary: "执行成功" });
    return;
  }

  const reason = formatError(execErr);
  if (isPartialCommitError(execErr)) {
    const safePartial = fitResultForBackendRpc(toStrictJson(execErr.partialResult), action);
    try {
      await context.backend.call("bridge.respond", {
        id,
        ok: false,
        partialCommit: true,
        resumable: execErr.resumable,
        result: safePartial,
        error: reason,
      });
    } catch {
      const rawPartialObj =
        execErr.partialResult &&
        typeof execErr.partialResult === "object" &&
        !Array.isArray(execErr.partialResult)
          ? (execErr.partialResult as Record<string, JsonValue>)
          : null;
      const minimalPartial: JsonValue = {
        partialCommit: true,
        truncated: true,
        ...(typeof rawPartialObj?.createdCount === "number"
          ? { createdCount: rawPartialObj.createdCount }
          : {}),
        ...(Array.isArray(rawPartialObj?.createdIndices)
          ? { createdIndices: rawPartialObj.createdIndices }
          : {}),
        ...(requestId ? { requestId } : {}),
      };
      await context.backend
        .call("bridge.respond", {
          id,
          ok: false,
          partialCommit: true,
          resumable: execErr.resumable,
          result: minimalPartial,
          error: reason,
        })
        .catch(() => {});
    }
    safePushLog(context, store, {
      id,
      at: Date.now(),
      action,
      ok: false,
      summary: `[部分提交] ${reason}`,
    });
    return;
  }

  // 普通失败或取消不写入成功缓存；且不传 notExecuted=true，避免在后台已标记 cancelled/unknown 时被误覆写为可重放 failed
  await context.backend
    .call("bridge.respond", { id, ok: false, error: reason })
    .catch(() => {});
  safePushLog(context, store, { id, at: Date.now(), action, ok: false, summary: reason });
}

export default definePlugin({
  ...__PLUGIN_META__,
  create: () => {
    // 运行态均收归 create() 实例闭包，确保按资料库与启用生命周期完全隔离
    const registry = new FrontendExecutionRegistry();
    const store = new BridgeStateStore();
    const BridgePage = createBridgePage(store, __PLUGIN_META__.version);

    return {
      async activate(context) {
        const page = context.pages.register({
          id: "bridge-status",
          title: "Tau MCP 桥接",
          dockable: true,
          component: BridgePage,
        });
        context.register(page);

        const sidebar = context.sidebar.registerItem({
          id: "bridge-entry",
          title: "Tau MCP 桥接",
          icon: BridgeIcon,
          group: SIDEBAR_GROUPS.ai,
          page,
        });
        context.register(sidebar);

        const cmd = context.commands.register({
          id: "open-bridge-status",
          title: "打开 Tau MCP 桥接状态页",
          run: async () => {
            await page.open();
            return null;
          },
        });
        context.register(cmd);

        const subReq = context.backend.subscribe("bridge.request", (raw) => {
          if (context.signal.aborted) return;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
          const req = raw as {
            id?: unknown;
            action?: unknown;
            params?: unknown;
            requestId?: unknown;
            resumeState?: unknown;
          };
          const id = typeof req.id === "string" ? req.id : "";
          const action = typeof req.action === "string" ? req.action : "";
          const requestId =
            typeof req.requestId === "string" && req.requestId.trim()
              ? req.requestId.trim()
              : undefined;
          const resumeState =
            req.resumeState && typeof req.resumeState === "object" && !Array.isArray(req.resumeState)
              ? (req.resumeState as ActionResumeState)
              : undefined;
          if (!id || !action) return;
          void dispatchBridgeRequest(context, registry, store, {
            id,
            action,
            params: req.params,
            requestId,
            resumeState,
          });
        });
        context.register(subReq);

        const subCancel = context.backend.subscribe("bridge.cancel", (raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
          const payload = raw as { id?: unknown; requestId?: unknown };
          const id = typeof payload.id === "string" ? payload.id : "";
          const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
          if (id) registry.cancel(id);
          if (requestId) registry.cancel(requestId);
        });
        context.register(subCancel);

        await connectAndRefresh(context, store);
        const timer = setInterval(() => {
          if (context.signal.aborted) return;
          void context.backend
            .call("bridge.hello", null, { signal: context.signal })
            .then((res) => {
              if (context.signal.aborted) return;
              store.backendStatus = res as typeof store.backendStatus;
              store.backendStateText = "running";
              store.emit();
            })
            .catch(() => {
              // ignore transient heartbeat failure
            });
        }, 4000);
        context.register({
          dispose() {
            clearInterval(timer);
            registry.dispose();
            store.reset();
          },
        });
      },
    };
  },
});
