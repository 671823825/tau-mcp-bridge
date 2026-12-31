import {
  definePlugin,
  PluginConflictError,
  PluginPermissionError,
  SIDEBAR_GROUPS,
  type JsonValue,
  type PluginContext,
} from "@tau/plugins";
import { FrontendExecutionRegistry } from "./lib/idempotency";
import { handleBridgeAction } from "./router";
import { BridgePage, bridgeStore, connectAndRefresh, queryAllPermissions } from "./ui/BridgePage";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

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

const registry = new FrontendExecutionRegistry();

function toStrictJson(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  const serialized = JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "number" && !Number.isFinite(v)) return null;
    return v;
  });
  return serialized === undefined ? null : (JSON.parse(serialized) as JsonValue);
}

async function dispatchRequest(
  context: PluginContext,
  req: { id: string; action: string; params: unknown; requestId?: string },
): Promise<void> {
  const { id, action, params, requestId } = req;

  // 前端短时幂等保护（与后台账本双保险）
  try {
    const cached = registry.lookupCached(requestId, action, params);
    if (cached.hit) {
      await context.backend.call("bridge.respond", {
        id,
        ok: cached.ok,
        ...(cached.ok
          ? { result: toStrictJson(cached.result) }
          : { error: cached.error ?? "执行失败" }),
      });
      bridgeStore.pushLog({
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
      .call("bridge.respond", { id, ok: false, error: reason })
      .catch(() => {});
    bridgeStore.pushLog({ id, at: Date.now(), action, ok: false, summary: reason });
    return;
  }

  const controller = registry.start(id, requestId);
  try {
    const rawResult = await handleBridgeAction(
      { plugin: context, signal: controller.signal, requestId },
      action,
      params,
      {
        pluginVersion: __PLUGIN_META__.version,
        queryAllPermissions,
      },
    );
    const result = toStrictJson(rawResult);
    registry.saveCached(requestId, action, params, { ok: true, result });
    await context.backend.call("bridge.respond", { id, ok: true, result });
    bridgeStore.pushLog({ id, at: Date.now(), action, ok: true, summary: "执行成功" });
  } catch (err) {
    const reason = formatError(err);
    // 失败与被取消请求均不写入幂等缓存，避免锁死相同 requestId 重试
    await context.backend
      .call("bridge.respond", { id, ok: false, error: reason })
      .catch(() => {});
    bridgeStore.pushLog({ id, at: Date.now(), action, ok: false, summary: reason });
  } finally {
    registry.finish(id, requestId);
  }
}

export default definePlugin({
  ...__PLUGIN_META__,
  create: () => ({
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
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const req = raw as {
          id?: unknown;
          action?: unknown;
          params?: unknown;
          requestId?: unknown;
        };
        const id = typeof req.id === "string" ? req.id : "";
        const action = typeof req.action === "string" ? req.action : "";
        const requestId =
          typeof req.requestId === "string" && req.requestId.trim()
            ? req.requestId.trim()
            : undefined;
        if (!id || !action) return;
        void dispatchRequest(context, { id, action, params: req.params, requestId });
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

      await connectAndRefresh(context);
      const timer = setInterval(() => {
        void context.backend
          .call("bridge.hello", null, { signal: context.signal })
          .then((res) => {
            bridgeStore.backendStatus = res as typeof bridgeStore.backendStatus;
            bridgeStore.backendStateText = "running";
          })
          .catch(() => {
            // ignore transient heartbeat failure
          });
      }, 4000);
      context.register({
        dispose() {
          clearInterval(timer);
        },
      });
    },
  }),
});
