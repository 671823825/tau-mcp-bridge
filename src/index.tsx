import { useCallback, useEffect, useState } from "react";
import {
  definePlugin,
  PluginConflictError,
  PluginPermissionError,
  SIDEBAR_GROUPS,
  type JsonValue,
  type PluginArticle,
  type PluginCard,
  type PluginContext,
  type PluginDocument,
  type PluginPageProps,
  type PluginPermission,
  type PluginPermissionState,
} from "@tau/plugins";
import { Button } from "@tau/ui";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

const REQUIRED_PERMISSIONS: readonly PluginPermission[] = [
  "articles:read",
  "articles:write",
  "cards:read",
  "cards:write",
  "projects:read",
  "projects:write",
  "documents:read",
  "documents:write",
];

interface BackendStatusSnapshot {
  running: boolean;
  port?: number;
  workspaceId?: string | null;
  configPath?: string;
  frontendReady?: boolean;
  handledCount?: number;
}

interface BridgeLogItem {
  id: string;
  at: number;
  action: string;
  ok: boolean;
  summary: string;
}

type BridgeListener = () => void;

class BridgeStateStore {
  backendStateText = "未连接";
  backendStatus: BackendStatusSnapshot | null = null;
  permissions: Record<string, PluginPermissionState> = {};
  logs: BridgeLogItem[] = [];
  lastError = "";
  private listeners = new Set<BridgeListener>();

  subscribe(fn: BridgeListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  pushLog(item: BridgeLogItem): void {
    this.logs = [item, ...this.logs].slice(0, 24);
    this.emit();
  }
}

const store = new BridgeStateStore();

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

async function queryAllPermissions(context: PluginContext): Promise<Record<string, PluginPermissionState>> {
  const entries = await Promise.all(
    REQUIRED_PERMISSIONS.map(async (perm) => {
      const st = await context.permissions.query(perm);
      return [perm, st] as const;
    }),
  );
  const result = Object.fromEntries(entries);
  store.permissions = result;
  store.emit();
  return result;
}

async function assertPermissionsGranted(
  context: PluginContext,
  perms: readonly PluginPermission[],
): Promise<void> {
  const missing: string[] = [];
  for (const perm of perms) {
    const st = await context.permissions.query(perm);
    if (st !== "granted") {
      missing.push(`${perm}(${st})`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `缺少 Tau 数据访问授权：${missing.join(", ")}。请在 Tau 左侧边栏打开「Tau MCP 桥接」页面，点击「授予全部读写权限」。`,
    );
  }
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" ? v : undefined;
}

function reqStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`参数 '${key}' 必须为非空字符串`);
  }
  return v;
}

function optTags(obj: Record<string, unknown>, key = "tags"): string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
    throw new Error(`参数 '${key}' 必须为字符串数组`);
  }
  return v;
}

function optLimit(obj: Record<string, unknown>, fallback = 20): number {
  const v = obj.limit;
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.max(1, Math.min(200, Math.floor(v)));
}

function mapArticle(a: PluginArticle) {
  return {
    id: a.id,
    revision: a.revision,
    title: a.title,
    tags: a.tags,
    wordCount: a.wordCount,
    pinned: a.pinned,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

function mapCard(c: PluginCard) {
  return {
    id: c.id,
    revision: c.revision,
    title: c.title,
    tags: c.tags,
    wordCount: c.wordCount,
    pinned: c.pinned,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function mapDocument(d: PluginDocument) {
  return {
    id: d.id,
    revision: d.revision,
    title: d.title,
    kind: d.kind,
    tags: d.tags,
    projectIds: d.projectIds,
    wordCount: d.wordCount,
    hasContent: d.contentRef !== null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

async function handleBridgeAction(
  context: PluginContext,
  action: string,
  rawParams: unknown,
): Promise<JsonValue> {
  const params = asObj(rawParams);

  switch (action) {
    case "ping": {
      const perms = await queryAllPermissions(context);
      const status = await context.backend.call("bridge.status", null).catch(() => null);
      const ungranted = Object.entries(perms)
        .filter(([, st]) => st !== "granted")
        .map(([k]) => k);
      return {
        connected: true,
        pluginId: context.pluginId,
        pluginVersion: __PLUGIN_META__.version,
        workspaceId: context.workspaceId,
        allPermissionsGranted: ungranted.length === 0,
        permissions: perms,
        backend: status,
      } as JsonValue;
    }

    case "list_articles": {
      await assertPermissionsGranted(context, ["articles:read"]);
      const page = await context.data.articles.query({
        tag: optStr(params, "tag"),
        cursor: optStr(params, "cursor"),
        sort: optStr(params, "sort") === "created" ? "created" : "updated",
        limit: optLimit(params, 20),
      });
      return {
        items: page.items.map(mapArticle),
        cursor: page.cursor ?? null,
      } as JsonValue;
    }

    case "get_article": {
      await assertPermissionsGranted(context, ["articles:read"]);
      const id = reqStr(params, "id");
      const article = await context.data.articles.get(id);
      if (!article) throw new Error(`未找到文章：${id}`);
      const snap = await context.content.read(article.contentRef, { format: "markdown" });
      return {
        ...mapArticle(article),
        markdown: snap?.markdown ?? "",
        contentRevision: snap?.revision ?? null,
      } as JsonValue;
    }

    case "create_article": {
      await assertPermissionsGranted(context, ["articles:write"]);
      const title = reqStr(params, "title");
      const markdown = typeof params.markdown === "string" ? params.markdown : "";
      const tags = optTags(params);
      const created = await context.data.articles.create({
        title,
        tags,
        content: { markdown },
      });
      return mapArticle(created) as JsonValue;
    }

    case "update_article": {
      await assertPermissionsGranted(context, ["articles:read", "articles:write"]);
      const id = reqStr(params, "id");
      let article = await context.data.articles.get(id);
      if (!article) throw new Error(`未找到文章：${id}`);

      const title = optStr(params, "title");
      const tags = optTags(params);
      const pinned = typeof params.pinned === "boolean" ? params.pinned : undefined;
      if (title !== undefined || tags !== undefined || pinned !== undefined) {
        article = await context.data.articles.update(
          id,
          { title, tags, pinned },
          { expectedRevision: article.revision },
        );
      }

      if (typeof params.markdown === "string") {
        const mode = optStr(params, "mode") ?? "replaceAll";
        const snap = await context.content.read(article.contentRef, { format: "markdown" });
        if (!snap) throw new Error(`文章 ${id} 缺少正文句柄`);
        if (mode === "append" || mode === "prepend") {
          if (!params.markdown) throw new Error(`${mode} 模式下 markdown 不能为空`);
          await context.content.edit(
            article.contentRef,
            { op: mode, content: { markdown: params.markdown } },
            { expectedRevision: snap.revision },
          );
        } else {
          await context.content.edit(
            article.contentRef,
            { op: "replaceAll", content: { markdown: params.markdown } },
            { expectedRevision: snap.revision },
          );
        }
        const refreshed = await context.data.articles.get(id);
        if (refreshed) article = refreshed;
      }

      return mapArticle(article) as JsonValue;
    }

    case "list_cards": {
      await assertPermissionsGranted(context, ["cards:read"]);
      const page = await context.data.cards.query({
        tag: optStr(params, "tag"),
        cursor: optStr(params, "cursor"),
        sort: optStr(params, "sort") === "created" ? "created" : "updated",
        limit: optLimit(params, 20),
      });
      return {
        items: page.items.map(mapCard),
        cursor: page.cursor ?? null,
      } as JsonValue;
    }

    case "create_card": {
      await assertPermissionsGranted(context, ["cards:write"]);
      const markdown = reqStr(params, "markdown");
      const tags = optTags(params);
      const pinned = typeof params.pinned === "boolean" ? params.pinned : undefined;
      const card = await context.data.cards.create({
        content: { markdown },
        tags,
        pinned,
      });
      return mapCard(card) as JsonValue;
    }

    case "list_projects": {
      await assertPermissionsGranted(context, ["projects:read"]);
      const page = await context.data.projects.query({
        cursor: optStr(params, "cursor"),
        limit: optLimit(params, 50),
      });
      return {
        items: page.items.map((p) => ({
          id: p.id,
          revision: p.revision,
          title: p.title,
          archived: p.archived,
          pinned: p.pinned,
          documentCount: p.documentCount,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        })),
        cursor: page.cursor ?? null,
      } as JsonValue;
    }

    case "create_project": {
      await assertPermissionsGranted(context, ["projects:write"]);
      const title = reqStr(params, "title");
      const proj = await context.data.projects.create({ title });
      return {
        id: proj.id,
        revision: proj.revision,
        title: proj.title,
        documentCount: proj.documentCount,
        createdAt: proj.createdAt,
        updatedAt: proj.updatedAt,
      } as JsonValue;
    }

    case "get_project_tree": {
      await assertPermissionsGranted(context, ["projects:read"]);
      const projectId = reqStr(params, "projectId");
      const tree = await context.data.projects.tree(projectId);
      if (tree === null) throw new Error(`未找到项目：${projectId}`);
      return { projectId, tree } as unknown as JsonValue;
    }

    case "create_project_doc": {
      await assertPermissionsGranted(context, ["documents:write"]);
      const projectId = reqStr(params, "projectId");
      const parentId = optStr(params, "parentId");
      const title = reqStr(params, "title");
      const markdown = typeof params.markdown === "string" ? params.markdown : "";
      const tags = optTags(params);
      const doc = await context.data.documents.create({
        projectId,
        parentId,
        title,
        tags,
        content: { markdown },
      });
      return mapDocument(doc) as JsonValue;
    }

    case "get_project_doc": {
      await assertPermissionsGranted(context, ["documents:read"]);
      const id = reqStr(params, "id");
      const doc = await context.data.documents.get(id);
      if (!doc) throw new Error(`未找到项目文档：${id}`);
      const snap = doc.contentRef
        ? await context.content.read(doc.contentRef, { format: "markdown" })
        : null;
      return {
        ...mapDocument(doc),
        markdown: snap?.markdown ?? "",
        contentRevision: snap?.revision ?? null,
      } as JsonValue;
    }

    case "update_project_doc": {
      await assertPermissionsGranted(context, ["documents:read", "documents:write"]);
      const id = reqStr(params, "id");
      let doc = await context.data.documents.get(id);
      if (!doc) throw new Error(`未找到项目文档：${id}`);

      const title = optStr(params, "title");
      const tags = optTags(params);
      if (title !== undefined || tags !== undefined) {
        doc = await context.data.documents.update(
          id,
          { title, tags },
          { expectedRevision: doc.revision },
        );
      }

      if (typeof params.markdown === "string") {
        if (!doc.contentRef) {
          throw new Error(`项目文档 ${id}（类型 ${doc.kind}）没有 Markdown 正文`);
        }
        const mode = optStr(params, "mode") ?? "replaceAll";
        const snap = await context.content.read(doc.contentRef, { format: "markdown" });
        if (!snap) throw new Error(`项目文档 ${id} 缺少正文句柄`);
        if (mode === "append" || mode === "prepend") {
          if (!params.markdown) throw new Error(`${mode} 模式下 markdown 不能为空`);
          await context.content.edit(
            doc.contentRef,
            { op: mode, content: { markdown: params.markdown } },
            { expectedRevision: snap.revision },
          );
        } else {
          await context.content.edit(
            doc.contentRef,
            { op: "replaceAll", content: { markdown: params.markdown } },
            { expectedRevision: snap.revision },
          );
        }
        const refreshed = await context.data.documents.get(id);
        if (refreshed) doc = refreshed;
      }

      return mapDocument(doc) as JsonValue;
    }

    case "search_notes": {
      const query = reqStr(params, "query").toLowerCase();
      const scope = optStr(params, "scope") ?? "all";
      const tag = optStr(params, "tag");
      const maxResults = Math.min(50, optLimit(params, 20));
      const matches: Array<Record<string, JsonValue>> = [];

      const matchMeta = (title: string, tags: string[]): boolean =>
        title.toLowerCase().includes(query) || tags.some((t) => t.toLowerCase().includes(query));

      if (scope === "all" || scope === "articles") {
        await assertPermissionsGranted(context, ["articles:read"]);
        const page = await context.data.articles.query({ tag, limit: 100 });
        for (const item of page.items) {
          if (matches.length >= maxResults) break;
          let matched = matchMeta(item.title, item.tags);
          let snippet = "";
          if (!matched || matches.length < 15) {
            const snap = await context.content.read(item.contentRef, { format: "markdown" });
            const md = snap?.markdown ?? "";
            if (!matched && md.toLowerCase().includes(query)) {
              matched = true;
            }
            if (matched) snippet = md.slice(0, 180);
          }
          if (matched) {
            matches.push({ kind: "article", ...mapArticle(item), snippet });
          }
        }
      }

      if ((scope === "all" || scope === "cards") && matches.length < maxResults) {
        await assertPermissionsGranted(context, ["cards:read"]);
        const page = await context.data.cards.query({ tag, limit: 100 });
        for (const item of page.items) {
          if (matches.length >= maxResults) break;
          let matched = matchMeta(item.title, item.tags);
          let snippet = "";
          if (!matched || matches.length < 15) {
            const snap = await context.content.read(item.contentRef, { format: "markdown" });
            const md = snap?.markdown ?? "";
            if (!matched && md.toLowerCase().includes(query)) {
              matched = true;
            }
            if (matched) snippet = md.slice(0, 180);
          }
          if (matched) {
            matches.push({ kind: "card", ...mapCard(item), snippet });
          }
        }
      }

      if ((scope === "all" || scope === "documents") && matches.length < maxResults) {
        await assertPermissionsGranted(context, ["documents:read"]);
        const page = await context.data.documents.query({ tag, limit: 100 });
        for (const item of page.items) {
          if (matches.length >= maxResults) break;
          let matched = matchMeta(item.title, item.tags);
          let snippet = "";
          if (item.contentRef && (!matched || matches.length < 15)) {
            const snap = await context.content.read(item.contentRef, { format: "markdown" });
            const md = snap?.markdown ?? "";
            if (!matched && md.toLowerCase().includes(query)) {
              matched = true;
            }
            if (matched) snippet = md.slice(0, 180);
          }
          if (matched) {
            matches.push({ ...mapDocument(item), entityKind: "document", snippet });
          }
        }
      }

      return { query, count: matches.length, items: matches } as JsonValue;
    }

    default:
      throw new Error(`不支持的桥接操作：${action}`);
  }
}

async function connectAndRefresh(context: PluginContext): Promise<void> {
  try {
    const state = await context.backend.getState();
    store.backendStateText = state.state + (state.error ? ` (${state.error})` : "");
    const hello = await context.backend.call("bridge.hello", null, { signal: context.signal });
    store.backendStatus = hello as unknown as BackendStatusSnapshot;
    store.backendStateText = "running";
    store.lastError = "";
  } catch (err) {
    store.lastError = err instanceof Error ? err.message : String(err);
  }
  await queryAllPermissions(context).catch(() => {});
  store.emit();
}

function BridgePage({ context }: PluginPageProps) {
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const unsub = store.subscribe(() => setTick((t) => t + 1));
    void connectAndRefresh(context);
    return unsub;
  }, [context]);

  const handleGrantAll = useCallback(async () => {
    setBusy(true);
    try {
      const ok = await context.permissions.request(REQUIRED_PERMISSIONS);
      await queryAllPermissions(context);
      store.lastError = ok
        ? ""
        : "部分权限未获批准；若之前连续拒绝过，请到「插件详情页 → 权限」手动开启。";
      store.emit();
    } catch (err) {
      store.lastError = err instanceof Error ? err.message : String(err);
      store.emit();
    } finally {
      setBusy(false);
    }
  }, [context]);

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
      const next = await context.backend.call("bridge.rotateToken", null, { signal: context.signal });
      store.backendStatus = next as unknown as BackendStatusSnapshot;
      store.pushLog({
        id: `${Date.now()}`,
        at: Date.now(),
        action: "rotateToken",
        ok: true,
        summary: "已轮换本地认证令牌并更新配置文件",
      });
    } catch (err) {
      store.lastError = err instanceof Error ? err.message : String(err);
      store.emit();
    } finally {
      setBusy(false);
    }
  }, [context]);

  const grantedCount = Object.values(store.permissions).filter((v) => v === "granted").length;

  return (
    <div style={{ padding: "24px", maxWidth: "780px", margin: "0 auto", display: "grid", gap: "16px" }}>
      <div>
        <h2 style={{ fontSize: "20px", fontWeight: 700, marginBottom: "6px" }}>Tau MCP 桥接状态</h2>
        <p style={{ fontSize: "13px", opacity: 0.78 }}>
          通过本地 127.0.0.1 HTTP 令牌通道，供外部 MCP 客户端（如 Claude Desktop、Cursor、Antigravity 等）安全读写当前资料库（{context.workspaceId}）。
        </p>
      </div>

      <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
        <Button variant="primary" disabled={busy} onClick={() => void handleGrantAll()}>
          授予全部读写权限 ({grantedCount}/{REQUIRED_PERMISSIONS.length})
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => void handleRefresh()}>
          连接后台 / 刷新状态
        </Button>
        <Button variant="soft" disabled={busy} onClick={() => void handleRotateToken()}>
          轮换访问令牌
        </Button>
      </div>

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
          <strong>后台状态：</strong>
          {store.backendStateText}
          {store.backendStatus?.port ? ` · 监听 127.0.0.1:${store.backendStatus.port}` : ""}
          {store.backendStatus?.frontendReady ? " · 前端执行器已就绪" : " · 等待就绪"}
        </div>
        <div>
          <strong>连接配置文件：</strong>
          {store.backendStatus?.configPath ?? "~/.editor/tau-mcp-bridge.json"}
        </div>
        <div>
          <strong>累计处理 RPC：</strong>
          {store.backendStatus?.handledCount ?? 0} 次
        </div>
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
        <strong style={{ fontSize: "14px" }}>数据权限明细</strong>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: "8px" }}>
          {REQUIRED_PERMISSIONS.map((perm) => {
            const st = store.permissions[perm] ?? "prompt";
            const ok = st === "granted";
            return (
              <div
                key={perm}
                style={{
                  fontSize: "12px",
                  padding: "6px 10px",
                  borderRadius: "6px",
                  border: "1px solid rgba(128,128,128,0.2)",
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

      <div
        style={{
          padding: "14px",
          borderRadius: "10px",
          border: "1px solid rgba(128,128,128,0.24)",
          display: "grid",
          gap: "8px",
        }}
      >
        <strong style={{ fontSize: "14px" }}>最近 MCP 写入与查询记录</strong>
        {store.logs.length === 0 ? (
          <p style={{ fontSize: "12px", opacity: 0.7 }}>暂无调用记录。保持 Tau 打开后即可从外部 MCP 客户端读写笔记。</p>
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

      const sub = context.backend.subscribe("bridge.request", (raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const req = raw as { id?: unknown; action?: unknown; params?: unknown };
        const id = typeof req.id === "string" ? req.id : "";
        const action = typeof req.action === "string" ? req.action : "";
        if (!id || !action) return;

        void (async () => {
          try {
            const result = await handleBridgeAction(context, action, req.params);
            await context.backend.call("bridge.respond", {
              id,
              ok: true,
              result,
            });
            store.pushLog({
              id,
              at: Date.now(),
              action,
              ok: true,
              summary: "执行成功",
            });
          } catch (err) {
            let reason = err instanceof Error ? err.message : String(err);
            if (err instanceof PluginPermissionError) {
              reason = `权限不足 (${err.permission}: ${err.reason})。请在 Tau「Tau MCP 桥接」页面点击「授予全部读写权限」。`;
            } else if (err instanceof PluginConflictError) {
              reason = "写入冲突：目标内容刚在 Tau 内被修改，请先重新读取最新内容再重试。";
            }
            await context.backend
              .call("bridge.respond", {
                id,
                ok: false,
                error: reason,
              })
              .catch(() => {});
            store.pushLog({
              id,
              at: Date.now(),
              action,
              ok: false,
              summary: reason,
            });
          }
        })();
      });
      context.register(sub);

      await connectAndRefresh(context);
    },
  }),
});
