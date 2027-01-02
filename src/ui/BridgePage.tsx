import { useCallback, useEffect, useState } from "react";
import type { PluginContext, PluginPageProps, PluginPermission, PluginPermissionState } from "@tau/plugins";
import { Button } from "@tau/ui";
import { ALL_REQUIRED_PERMISSIONS, PERMISSION_GROUPS } from "../lib/types";

export interface BackendStatusSnapshot {
  running: boolean;
  port?: number;
  workspaceId?: string | null;
  instanceId?: string;
  configPath?: string;
  frontendReady?: boolean;
  handledCount?: number;
  aclTightened?: boolean;
  aclWarning?: string | null;
}

export interface BridgeLogItem {
  id: string;
  at: number;
  action: string;
  ok: boolean;
  summary: string;
}

export class BridgeStateStore {
  backendStateText = "未连接";
  backendStatus: BackendStatusSnapshot | null = null;
  permissions: Record<string, PluginPermissionState> = {};
  logs: BridgeLogItem[] = [];
  lastError = "";
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore UI listener errors
      }
    }
  }

  pushLog(item: BridgeLogItem): void {
    this.logs = [item, ...this.logs].slice(0, 30);
    this.emit();
  }

  reset(): void {
    this.backendStateText = "未连接";
    this.backendStatus = null;
    this.permissions = {};
    this.logs = [];
    this.lastError = "";
    this.listeners.clear();
  }
}

export async function queryAllPermissions(
  context: PluginContext,
  store: BridgeStateStore,
): Promise<Record<string, PluginPermissionState>> {
  const entries = await Promise.all(
    ALL_REQUIRED_PERMISSIONS.map(async (perm) => {
      const st = await context.permissions.query(perm);
      return [perm, st] as const;
    }),
  );
  const result = Object.fromEntries(entries);
  if (!context.signal.aborted) {
    store.permissions = result;
    store.emit();
  }
  return result;
}

export async function connectAndRefresh(
  context: PluginContext,
  store: BridgeStateStore,
): Promise<void> {
  try {
    const state = await context.backend.getState();
    if (context.signal.aborted) return;
    store.backendStateText = state.state + (state.error ? ` (${state.error})` : "");
    const hello = await context.backend.call("bridge.hello", null, { signal: context.signal });
    if (context.signal.aborted) return;
    store.backendStatus = hello as unknown as BackendStatusSnapshot;
    store.backendStateText = "running";
    store.lastError = "";
  } catch (err) {
    if (!context.signal.aborted) {
      store.lastError = err instanceof Error ? err.message : String(err);
    }
  }
  await queryAllPermissions(context, store).catch(() => {});
  if (!context.signal.aborted) {
    store.emit();
  }
}

export function createBridgePage(store: BridgeStateStore, pluginVersion: string) {
  return function BridgePage({ context }: PluginPageProps) {
    const [, setTick] = useState(0);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
      const unsub = store.subscribe(() => setTick((t) => t + 1));
      void connectAndRefresh(context, store);
      return unsub;
    }, [context]);

    const requestGroup = useCallback(
      async (perms: readonly PluginPermission[]) => {
        setBusy(true);
        try {
          const ok = await context.permissions.request(perms);
          await queryAllPermissions(context, store);
          if (!context.signal.aborted) {
            store.lastError = ok
              ? ""
              : "部分权限未获批准；若之前连续拒绝过，请到「插件详情页 → 权限」手动开启。";
            store.emit();
          }
        } catch (err) {
          if (!context.signal.aborted) {
            store.lastError = err instanceof Error ? err.message : String(err);
            store.emit();
          }
        } finally {
          setBusy(false);
        }
      },
      [context],
    );

    const handleRefresh = useCallback(async () => {
      setBusy(true);
      try {
        await connectAndRefresh(context, store);
      } finally {
        setBusy(false);
      }
    }, [context]);

    const handleRotateToken = useCallback(async () => {
      setBusy(true);
      try {
        const next = await context.backend.call("bridge.rotateToken", null, {
          signal: context.signal,
        });
        if (!context.signal.aborted) {
          store.backendStatus = next as unknown as BackendStatusSnapshot;
          store.pushLog({
            id: `${Date.now()}`,
            at: Date.now(),
            action: "rotateToken",
            ok: true,
            summary: "已轮换当前资料库认证令牌并原子更新独立配置文件",
          });
        }
      } catch (err) {
        if (!context.signal.aborted) {
          store.lastError = err instanceof Error ? err.message : String(err);
          store.emit();
        }
      } finally {
        setBusy(false);
      }
    }, [context]);

    const grantedCount = ALL_REQUIRED_PERMISSIONS.filter(
      (p) => store.permissions[p] === "granted",
    ).length;

    return (
      <div style={{ padding: "24px", maxWidth: "820px", margin: "0 auto", display: "grid", gap: "16px" }}>
        <div>
          <h2 style={{ fontSize: "20px", fontWeight: 700, marginBottom: "6px" }}>
            Tau MCP 桥接 v{pluginVersion}
          </h2>
          <p style={{ fontSize: "13px", opacity: 0.78 }}>
            通过按资料库隔离的本地 127.0.0.1 HTTP 令牌通道，供外部 MCP 客户端读写当前资料库（
            {context.workspaceId}），支持笔记精准块编辑、闪卡、日历/待办与白板。
          </p>
          <p style={{ fontSize: "12px", opacity: 0.68, marginTop: "6px" }}>
            数据流向提示：本插件仅与本机 MCP 脚本回环通信且不直连远端；但外部 AI 客户端读取的资料库内容会进入其对话上下文，并可能由该客户端发送至所配置的云端大模型服务商。
          </p>
        </div>

        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
          <Button variant="primary" disabled={busy} onClick={() => void requestGroup(ALL_REQUIRED_PERMISSIONS)}>
            一键授予全部权限 ({grantedCount}/{ALL_REQUIRED_PERMISSIONS.length})
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => void handleRefresh()}>
            连接后台 / 刷新状态
          </Button>
          <Button variant="soft" disabled={busy} onClick={() => void handleRotateToken()}>
            轮换访问令牌
          </Button>
        </div>

        {store.backendStatus?.aclWarning ? (
          <div
            style={{
              padding: "12px 14px",
              borderRadius: "8px",
              border: "1px solid rgba(217,119,6,0.45)",
              background: "rgba(217,119,6,0.08)",
              fontSize: "12px",
            }}
          >
            <strong>配置文件权限告警：</strong>
            {store.backendStatus.aclWarning}
          </div>
        ) : null}

        {store.lastError ? (
          <div
            style={{
              padding: "12px 14px",
              borderRadius: "8px",
              border: "1px solid rgba(220,38,38,0.4)",
              background: "rgba(220,38,38,0.08)",
              fontSize: "13px",
            }}
          >
            {store.lastError}
          </div>
        ) : null}

        <div
          style={{
            padding: "14px",
            borderRadius: "10px",
            border: "1px solid rgba(128,128,128,0.24)",
            display: "grid",
            gap: "8px",
            fontSize: "13px",
          }}
        >
          <div>
            <strong>当前资料库 ID：</strong>
            <code>{context.workspaceId}</code>
          </div>
          <div>
            <strong>后台状态：</strong>
            {store.backendStateText}
            {store.backendStatus?.port ? ` · 监听 127.0.0.1:${store.backendStatus.port}` : ""}
            {store.backendStatus?.frontendReady ? " · 前端执行器已就绪" : " · 等待就绪"}
          </div>
          <div>
            <strong>资料库独立配置文件：</strong>
            {store.backendStatus?.configPath ?? "~/.editor/tau-mcp-bridge/workspaces/"}
          </div>
          <div>
            <strong>累计处理 RPC：</strong>
            {store.backendStatus?.handledCount ?? 0} 次
          </div>
        </div>

        <div style={{ display: "grid", gap: "10px" }}>
          <strong style={{ fontSize: "14px" }}>按功能域授权明细</strong>
          {PERMISSION_GROUPS.map((group) => {
            const groupGranted = group.permissions.filter(
              (p) => store.permissions[p] === "granted",
            ).length;
            const allOk = groupGranted === group.permissions.length;
            return (
              <div
                key={group.id}
                style={{
                  padding: "12px 14px",
                  borderRadius: "10px",
                  border: "1px solid rgba(128,128,128,0.24)",
                  display: "grid",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
                  <div>
                    <div style={{ fontSize: "13px", fontWeight: 600 }}>
                      {group.label}（{groupGranted}/{group.permissions.length}）
                    </div>
                    <div style={{ fontSize: "12px", opacity: 0.72 }}>{group.description}</div>
                  </div>
                  <Button
                    variant={allOk ? "soft" : "secondary"}
                    disabled={busy || allOk}
                    onClick={() => void requestGroup(group.permissions)}
                  >
                    {allOk ? "已授权" : "授权本组"}
                  </Button>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(185px, 1fr))", gap: "6px" }}>
                  {group.permissions.map((perm) => {
                    const st = store.permissions[perm] ?? "prompt";
                    const ok = st === "granted";
                    return (
                      <div
                        key={perm}
                        style={{
                          fontSize: "11px",
                          padding: "5px 8px",
                          borderRadius: "6px",
                          border: "1px solid rgba(128,128,128,0.18)",
                          display: "flex",
                          justifyContent: "space-between",
                        }}
                      >
                        <span>{perm}</span>
                        <span style={{ color: ok ? "#16a34a" : "#d97706", fontWeight: 600 }}>{st}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        <div
          style={{
            padding: "14px",
            borderRadius: "10px",
            border: "1px solid rgba(128,128,128,0.24)",
            display: "grid",
            gap: "8px",
          }}
        >
          <strong style={{ fontSize: "14px" }}>最近 MCP 调用记录</strong>
          {store.logs.length === 0 ? (
            <p style={{ fontSize: "12px", opacity: 0.7 }}>
              暂无调用记录。保持 Tau 打开后即可从外部 MCP 客户端读写当前资料库。
            </p>
          ) : (
            <div style={{ display: "grid", gap: "6px" }}>
              {store.logs.map((item) => (
                <div key={item.id} style={{ fontSize: "12px", display: "flex", gap: "8px" }}>
                  <span style={{ opacity: 0.6 }}>{new Date(item.at).toLocaleTimeString()}</span>
                  <span style={{ color: item.ok ? "#16a34a" : "#dc2626", fontWeight: 600 }}>
                    [{item.ok ? "OK" : "ERR"}]
                  </span>
                  <span>{item.action}</span>
                  <span style={{ opacity: 0.85 }}>{item.summary}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };
}
