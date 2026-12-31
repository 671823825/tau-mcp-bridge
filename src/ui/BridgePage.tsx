import { useCallback, useEffect, useState } from "react";
import type { PluginContext, PluginPageProps, PluginPermission, PluginPermissionState } from "@tau/plugins";
import { Button } from "@tau/ui";
import { getTableIpcInvoker } from "../actions/tables";
import { ALL_REQUIRED_PERMISSIONS, PERMISSION_GROUPS } from "../lib/types";

export interface BackendStatusSnapshot {
  running: boolean;
  port?: number;
  workspaceId?: string | null;
  configPath?: string;
  frontendReady?: boolean;
  handledCount?: number;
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
}

export const bridgeStore = new BridgeStateStore();

export async function queryAllPermissions(
  context: PluginContext,
): Promise<Record<string, PluginPermissionState>> {
  const entries = await Promise.all(
    ALL_REQUIRED_PERMISSIONS.map(async (perm) => {
      const st = await context.permissions.query(perm);
      return [perm, st] as const;
    }),
  );
  const result = Object.fromEntries(entries);
  bridgeStore.permissions = result;
  bridgeStore.emit();
  return result;
}

export async function connectAndRefresh(context: PluginContext): Promise<void> {
  try {
    const state = await context.backend.getState();
    bridgeStore.backendStateText = state.state + (state.error ? ` (${state.error})` : "");
    const hello = await context.backend.call("bridge.hello", null, { signal: context.signal });
    bridgeStore.backendStatus = hello as unknown as BackendStatusSnapshot;
    bridgeStore.backendStateText = "running";
    bridgeStore.lastError = "";
  } catch (err) {
    bridgeStore.lastError = err instanceof Error ? err.message : String(err);
  }
  await queryAllPermissions(context).catch(() => {});
  bridgeStore.emit();
}

export function BridgePage({ context }: PluginPageProps) {
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const unsub = bridgeStore.subscribe(() => setTick((t) => t + 1));
    void connectAndRefresh(context);
    return unsub;
  }, [context]);

  const requestGroup = useCallback(
    async (perms: readonly PluginPermission[]) => {
      setBusy(true);
      try {
        const ok = await context.permissions.request(perms);
        await queryAllPermissions(context);
        bridgeStore.lastError = ok
          ? ""
          : "部分权限未获批准；若之前连续拒绝过，请到「插件详情页 → 权限」手动开启。";
        bridgeStore.emit();
      } catch (err) {
        bridgeStore.lastError = err instanceof Error ? err.message : String(err);
        bridgeStore.emit();
      } finally {
        setBusy(false);
      }
    },
    [context],
  );

  const handleRefresh = useCallback(async () => {
    setBusy(true);
    try {
      await connectAndRefresh(context);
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
      bridgeStore.backendStatus = next as unknown as BackendStatusSnapshot;
      bridgeStore.pushLog({
        id: `${Date.now()}`,
        at: Date.now(),
        action: "rotateToken",
        ok: true,
        summary: "已轮换本地认证令牌并原子更新配置文件",
      });
    } catch (err) {
      bridgeStore.lastError = err instanceof Error ? err.message : String(err);
      bridgeStore.emit();
    } finally {
      setBusy(false);
    }
  }, [context]);

  const grantedCount = ALL_REQUIRED_PERMISSIONS.filter(
    (p) => bridgeStore.permissions[p] === "granted",
  ).length;
  const tableChannelReady = Boolean(getTableIpcInvoker());

  return (
    <div style={{ padding: "24px", maxWidth: "820px", margin: "0 auto", display: "grid", gap: "16px" }}>
      <div>
        <h2 style={{ fontSize: "20px", fontWeight: 700, marginBottom: "6px" }}>
          Tau MCP 桥接 v1.1.1
        </h2>
        <p style={{ fontSize: "13px", opacity: 0.78 }}>
          通过本地 127.0.0.1 HTTP 令牌通道，供外部 MCP 客户端安全读写当前资料库（{context.workspaceId}
          ），支持笔记精准块编辑、闪卡、日历/待办、白板与表格数据库。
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

      {bridgeStore.lastError ? (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: "8px",
            border: "1px solid rgba(220,38,38,0.4)",
            background: "rgba(220,38,38,0.08)",
            fontSize: "13px",
          }}
        >
          {bridgeStore.lastError}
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
          <strong>后台状态：</strong>
          {bridgeStore.backendStateText}
          {bridgeStore.backendStatus?.port ? ` · 监听 127.0.0.1:${bridgeStore.backendStatus.port}` : ""}
          {bridgeStore.backendStatus?.frontendReady ? " · 前端执行器已就绪" : " · 等待就绪"}
        </div>
        <div>
          <strong>表格数据库通道：</strong>
          <span style={{ color: tableChannelReady ? "#16a34a" : "#d97706", fontWeight: 600 }}>
            {tableChannelReady ? "已就绪" : "不可用"}
          </span>
        </div>
        <div>
          <strong>连接配置文件：</strong>
          {bridgeStore.backendStatus?.configPath ?? "~/.editor/tau-mcp-bridge.json"}
        </div>
        <div>
          <strong>累计处理 RPC：</strong>
          {bridgeStore.backendStatus?.handledCount ?? 0} 次
        </div>
      </div>

      <div style={{ display: "grid", gap: "10px" }}>
        <strong style={{ fontSize: "14px" }}>按功能域授权明细</strong>
        {PERMISSION_GROUPS.map((group) => {
          const groupGranted = group.permissions.filter(
            (p) => bridgeStore.permissions[p] === "granted",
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
                  const st = bridgeStore.permissions[perm] ?? "prompt";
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
        {bridgeStore.logs.length === 0 ? (
          <p style={{ fontSize: "12px", opacity: 0.7 }}>
            暂无调用记录。保持 Tau 打开后即可从外部 MCP 客户端读写资料库。
          </p>
        ) : (
          <div style={{ display: "grid", gap: "6px" }}>
            {bridgeStore.logs.map((item) => (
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
}
