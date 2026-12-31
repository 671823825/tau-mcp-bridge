import { PluginConflictError, type JsonValue, type PluginArticle, type PluginCard, type PluginDocument, type PluginProject, type PluginWhiteboard } from "@tau/plugins";
import type { ActionExecutionContext, ActionHandler, ActionParams } from "../lib/types";
import {
  assertNotAborted,
  assertPermissionsGranted,
  collectPaged,
  extractContentRevision,
  optBool,
  optEnum,
  optInt,
  optLimit,
  optRevision,
  optStr,
  optStrAllowEmpty,
  optTags,
  reqId,
  reqStr,
} from "../lib/validation";

const VALID_UPDATE_MODES = ["replaceAll", "append", "prepend", "replaceText"] as const;
const VALID_SORT = ["updated", "created"] as const;
const VALID_SEARCH_SCOPE = ["all", "articles", "cards", "documents"] as const;

export function mapArticle(a: PluginArticle) {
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

export function mapCard(c: PluginCard) {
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

export function mapDocument(d: PluginDocument) {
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

export function mapProject(p: PluginProject) {
  return {
    id: p.id,
    revision: p.revision,
    title: p.title,
    archived: p.archived,
    pinned: p.pinned,
    documentCount: p.documentCount,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function mapWhiteboard(w: PluginWhiteboard) {
  return {
    id: w.id,
    revision: w.revision,
    title: w.title,
    description: w.description,
    tags: w.tags,
    pageCount: w.pageCount,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

interface ParsedMarkdownUpdate {
  hasMarkdown: boolean;
  markdown?: string;
  mode: (typeof VALID_UPDATE_MODES)[number];
  find?: string;
  contentRevision?: string;
}

/**
 * 在任何元数据或正文写入发生前，严格校验正文更新参数（落实 Issue #1 第 1、2 项）：
 * - 非法 mode 立即抛错（禁止静默退化为 replaceAll）
 * - replaceAll 强制要求调用方提供 contentRevision，防止盲目覆盖并发修改
 * - append / prepend 要求 markdown 非空
 * - replaceText 要求 find 非空字符串
 */
function parseAndValidateMarkdownUpdate(params: ActionParams): ParsedMarkdownUpdate {
  const mode = optEnum(params, "mode", VALID_UPDATE_MODES, "replaceAll");
  const hasMarkdown = params.markdown !== undefined;
  const contentRevision = extractContentRevision(params);

  if (!hasMarkdown) {
    if (params.mode !== undefined && params.mode !== null) {
      // 显式传了 mode（已经通过枚举校验），没传 markdown 时给出清晰提示但不静默忽略非法值
      throw new Error("指定了 mode 但未提供 markdown 参数。");
    }
    return { hasMarkdown: false, mode, contentRevision };
  }

  if (typeof params.markdown !== "string") {
    throw new Error("参数 'markdown' 必须为字符串");
  }

  if (mode === "append" || mode === "prepend") {
    if (!params.markdown) {
      throw new Error(`${mode} 模式下 markdown 不能为空`);
    }
  } else if (mode === "replaceText") {
    if (typeof params.find !== "string" || !params.find) {
      throw new Error("replaceText 模式下必须提供非空字符串 'find'");
    }
  } else if (mode === "replaceAll") {
    if (!contentRevision) {
      throw new Error(
        "整篇替换（replaceAll）必须传入读取时获得的 'contentRevision'，以防止覆盖并发修改。请先调用 tau_get_article / tau_get_project_doc / tau_content_read 获取最新 contentRevision，或改用 append / prepend / replaceText。",
      );
    }
  }

  return {
    hasMarkdown: true,
    markdown: params.markdown,
    mode,
    find: typeof params.find === "string" ? params.find : undefined,
    contentRevision,
  };
}

async function preflightMarkdownUpdate(
  ctx: ActionExecutionContext,
  contentRef: string,
  parsed: ParsedMarkdownUpdate,
  label: string,
): Promise<void> {
  if (!parsed.hasMarkdown) return;
  if (parsed.contentRevision !== undefined || parsed.mode === "replaceText") {
    const snap = await ctx.plugin.content.read(contentRef, { format: "markdown" });
    if (!snap) throw new Error(`${label}缺少正文句柄`);
    if (parsed.contentRevision !== undefined && snap.revision !== parsed.contentRevision) {
      throw new PluginConflictError(
        `${label}正文已被修改（期望 revision=${parsed.contentRevision}，当前=${snap.revision}），请重新读取最新内容后再重试。`,
      );
    }
    if (parsed.mode === "replaceText") {
      const md = snap.markdown ?? "";
      const hits = md.split(parsed.find!).length - 1;
      if (hits === 0) {
        throw new Error(`replaceText 未在${label}正文中找到指定片段`);
      }
      if (hits > 1) {
        throw new Error(`replaceText 目标片段在${label}正文中出现 ${hits} 次，请提供更长的唯一片段`);
      }
    }
  }
}

async function applyMarkdownUpdate(
  ctx: ActionExecutionContext,
  contentRef: string,
  parsed: ParsedMarkdownUpdate,
  label: string,
): Promise<{ revision: string }> {
  const { plugin, signal } = ctx;
  assertNotAborted(signal, `更新${label}正文`);

  if (parsed.mode === "replaceAll") {
    return await plugin.content.edit(
      contentRef,
      { op: "replaceAll", content: { markdown: parsed.markdown! } },
      { expectedRevision: parsed.contentRevision! },
    );
  }

  let expectedRevision = parsed.contentRevision;
  if (!expectedRevision) {
    const snap = await plugin.content.read(contentRef, { format: "markdown" });
    if (!snap) throw new Error(`${label}缺少正文句柄`);
    expectedRevision = snap.revision;
  }

  assertNotAborted(signal, `提交${label}正文`);

  if (parsed.mode === "replaceText") {
    return await plugin.content.edit(
      contentRef,
      { op: "replaceText", find: parsed.find!, markdown: parsed.markdown! },
      { expectedRevision },
    );
  }

  return await plugin.content.edit(
    contentRef,
    { op: parsed.mode, content: { markdown: parsed.markdown! } },
    { expectedRevision },
  );
}

export const noteActions: Record<string, ActionHandler> = {
  /* ---------------- 文章 ---------------- */
  async list_articles({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["articles:read"]);
    const page = await plugin.data.articles.query({
      tag: optStr(params, "tag"),
      cursor: optStr(params, "cursor"),
      sort: optEnum(params, "sort", VALID_SORT, "updated"),
      limit: optLimit(params, 20),
    });
    return {
      items: page.items.map(mapArticle),
      cursor: page.cursor ?? null,
    } as JsonValue;
  },

  async get_article({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["articles:read"]);
    const id = reqId(params);
    const article = await plugin.data.articles.get(id);
    if (!article) throw new Error(`未找到文章：${id}`);
    const snap = await plugin.content.read(article.contentRef, { format: "markdown" });
    return {
      ...mapArticle(article),
      markdown: snap?.markdown ?? "",
      contentRevision: snap?.revision ?? null,
    } as JsonValue;
  },

  async create_article({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["articles:write"]);
    const title = reqStr(params, "title");
    const markdown = optStrAllowEmpty(params, "markdown") ?? "";
    const tags = optTags(params);
    assertNotAborted(signal, "创建文章");
    const created = await plugin.data.articles.create({
      title,
      tags,
      content: { markdown },
    });
    return mapArticle(created) as JsonValue;
  },

  async update_article(ctx, params) {
    const { plugin, signal } = ctx;
    await assertPermissionsGranted(plugin, ["articles:read", "articles:write"]);
    // 写前完整校验所有参数（含 mode / contentRevision / tags / pinned）
    const id = reqId(params);
    const title = optStr(params, "title");
    const tags = optTags(params);
    const pinned = optBool(params, "pinned");
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    let article = await plugin.data.articles.get(id);
    if (!article) throw new Error(`未找到文章：${id}`);

    // 若同时修改正文与元数据，先预检正文修订与 replaceText 唯一匹配，避免元数据部分写入
    if (mdUpdate.hasMarkdown && (title !== undefined || tags !== undefined || pinned !== undefined)) {
      await preflightMarkdownUpdate(ctx, article.contentRef, mdUpdate, "文章");
    }

    assertNotAborted(signal, "更新文章");
    if (title !== undefined || tags !== undefined || pinned !== undefined) {
      article = await plugin.data.articles.update(
        id,
        { title, tags, pinned },
        { expectedRevision: expectedRevision ?? article.revision },
      );
    }

    let contentRevision: string | undefined;
    if (mdUpdate.hasMarkdown) {
      const res = await applyMarkdownUpdate(ctx, article.contentRef, mdUpdate, "文章");
      contentRevision = res.revision;
      const refreshed = await plugin.data.articles.get(id);
      if (refreshed) article = refreshed;
    }

    return {
      ...mapArticle(article),
      ...(contentRevision !== undefined ? { contentRevision } : {}),
    } as JsonValue;
  },

  async delete_article({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["articles:read", "articles:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const article = await plugin.data.articles.get(id);
    if (!article) throw new Error(`未找到文章：${id}`);
    assertNotAborted(signal, "删除文章");
    await plugin.data.articles.delete(id, {
      expectedRevision: expectedRevision ?? article.revision,
    });
    return { ok: true, id, deleted: "article" } as JsonValue;
  },

  /* ---------------- 卡片 ---------------- */
  async list_cards({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["cards:read"]);
    const page = await plugin.data.cards.query({
      tag: optStr(params, "tag"),
      cursor: optStr(params, "cursor"),
      sort: optEnum(params, "sort", VALID_SORT, "updated"),
      limit: optLimit(params, 20),
    });
    return {
      items: page.items.map(mapCard),
      cursor: page.cursor ?? null,
    } as JsonValue;
  },

  async get_card({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["cards:read"]);
    const id = reqId(params);
    const card = await plugin.data.cards.get(id);
    if (!card) throw new Error(`未找到卡片：${id}`);
    const snap = await plugin.content.read(card.contentRef, { format: "markdown" });
    return {
      ...mapCard(card),
      markdown: snap?.markdown ?? "",
      contentRevision: snap?.revision ?? null,
    } as JsonValue;
  },

  async create_card({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["cards:write"]);
    const markdown = reqStr(params, "markdown");
    const tags = optTags(params);
    const pinned = optBool(params, "pinned");
    assertNotAborted(signal, "创建卡片");
    const card = await plugin.data.cards.create({
      content: { markdown },
      tags,
      pinned,
    });
    return mapCard(card) as JsonValue;
  },

  async update_card(ctx, params) {
    const { plugin, signal } = ctx;
    await assertPermissionsGranted(plugin, ["cards:read", "cards:write"]);
    const id = reqId(params);
    const tags = optTags(params);
    const pinned = optBool(params, "pinned");
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    let card = await plugin.data.cards.get(id);
    if (!card) throw new Error(`未找到卡片：${id}`);

    if (mdUpdate.hasMarkdown && (tags !== undefined || pinned !== undefined)) {
      await preflightMarkdownUpdate(ctx, card.contentRef, mdUpdate, "卡片");
    }

    assertNotAborted(signal, "更新卡片");
    if (tags !== undefined || pinned !== undefined) {
      card = await plugin.data.cards.update(
        id,
        { tags, pinned },
        { expectedRevision: expectedRevision ?? card.revision },
      );
    }

    let contentRevision: string | undefined;
    if (mdUpdate.hasMarkdown) {
      const res = await applyMarkdownUpdate(ctx, card.contentRef, mdUpdate, "卡片");
      contentRevision = res.revision;
      const refreshed = await plugin.data.cards.get(id);
      if (refreshed) card = refreshed;
    }

    return {
      ...mapCard(card),
      ...(contentRevision !== undefined ? { contentRevision } : {}),
    } as JsonValue;
  },

  async delete_card({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["cards:read", "cards:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const card = await plugin.data.cards.get(id);
    if (!card) throw new Error(`未找到卡片：${id}`);
    assertNotAborted(signal, "删除卡片");
    await plugin.data.cards.delete(id, {
      expectedRevision: expectedRevision ?? card.revision,
    });
    return { ok: true, id, deleted: "card" } as JsonValue;
  },

  /* ---------------- 项目 ---------------- */
  async list_projects({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["projects:read"]);
    const page = await plugin.data.projects.query({
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50),
    });
    return {
      items: page.items.map(mapProject),
      cursor: page.cursor ?? null,
    } as JsonValue;
  },

  async get_project({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["projects:read"]);
    const id = reqId(params);
    const proj = await plugin.data.projects.get(id);
    if (!proj) throw new Error(`未找到项目：${id}`);
    return mapProject(proj) as JsonValue;
  },

  async create_project({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["projects:write"]);
    const title = reqStr(params, "title");
    assertNotAborted(signal, "创建项目");
    const proj = await plugin.data.projects.create({ title });
    return mapProject(proj) as JsonValue;
  },

  async update_project({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["projects:read", "projects:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const archived = optBool(params, "archived");
    const pinned = optBool(params, "pinned");
    const expectedRevision = optRevision(params, "expectedRevision");
    if (title === undefined && archived === undefined && pinned === undefined) {
      throw new Error("至少提供 title、archived 或 pinned 之一");
    }
    const existing = await plugin.data.projects.get(id);
    if (!existing) throw new Error(`未找到项目：${id}`);
    assertNotAborted(signal, "更新项目");
    const updated = await plugin.data.projects.update(
      id,
      { title, archived, pinned },
      { expectedRevision: expectedRevision ?? existing.revision },
    );
    return mapProject(updated) as JsonValue;
  },

  async delete_project({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["projects:read", "projects:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.projects.get(id);
    if (!existing) throw new Error(`未找到项目：${id}`);
    assertNotAborted(signal, "删除项目");
    await plugin.data.projects.delete(id, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return { ok: true, id, deleted: "project" } as JsonValue;
  },

  async get_project_tree({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["projects:read"]);
    const projectId = reqId(params, "projectId");
    const tree = await plugin.data.projects.tree(projectId);
    if (tree === null) throw new Error(`未找到项目：${projectId}`);
    return { projectId, tree } as unknown as JsonValue;
  },

  /* ---------------- 项目文档 ---------------- */
  async create_project_doc({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["documents:write"]);
    const projectId = reqId(params, "projectId");
    const parentId = optStr(params, "parentId");
    const title = reqStr(params, "title");
    const markdown = optStrAllowEmpty(params, "markdown") ?? "";
    const tags = optTags(params);
    assertNotAborted(signal, "创建项目文档");
    const doc = await plugin.data.documents.create({
      projectId,
      parentId,
      title,
      tags,
      content: { markdown },
    });
    return mapDocument(doc) as JsonValue;
  },

  async get_project_doc({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["documents:read"]);
    const id = reqId(params);
    const doc = await plugin.data.documents.get(id);
    if (!doc) throw new Error(`未找到项目文档：${id}`);
    const snap = doc.contentRef
      ? await plugin.content.read(doc.contentRef, { format: "markdown" })
      : null;
    return {
      ...mapDocument(doc),
      markdown: snap?.markdown ?? "",
      contentRevision: snap?.revision ?? null,
    } as JsonValue;
  },

  async update_project_doc(ctx, params) {
    const { plugin, signal } = ctx;
    await assertPermissionsGranted(plugin, ["documents:read", "documents:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const tags = optTags(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    let doc = await plugin.data.documents.get(id);
    if (!doc) throw new Error(`未找到项目文档：${id}`);

    if (mdUpdate.hasMarkdown && !doc.contentRef) {
      throw new Error(`项目文档 ${id}（类型 ${doc.kind}）没有 Markdown 正文`);
    }

    if (mdUpdate.hasMarkdown && doc.contentRef && (title !== undefined || tags !== undefined)) {
      await preflightMarkdownUpdate(ctx, doc.contentRef, mdUpdate, "项目文档");
    }

    assertNotAborted(signal, "更新项目文档");
    if (title !== undefined || tags !== undefined) {
      doc = await plugin.data.documents.update(
        id,
        { title, tags },
        { expectedRevision: expectedRevision ?? doc.revision },
      );
    }

    let contentRevision: string | undefined;
    if (mdUpdate.hasMarkdown && doc.contentRef) {
      const res = await applyMarkdownUpdate(ctx, doc.contentRef, mdUpdate, "项目文档");
      contentRevision = res.revision;
      const refreshed = await plugin.data.documents.get(id);
      if (refreshed) doc = refreshed;
    }

    return {
      ...mapDocument(doc),
      ...(contentRevision !== undefined ? { contentRevision } : {}),
    } as JsonValue;
  },

  async move_doc({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["documents:read", "documents:write"]);
    const id = reqId(params);
    const projectId = reqId(params, "projectId");
    const from = params.from === null || params.from === undefined ? null : reqId(params, "from");
    const to = params.to === null || params.to === undefined ? null : reqId(params, "to");
    const index = optInt(params, "index", 0);
    const expectedRevision = optRevision(params, "expectedRevision");
    const doc = await plugin.data.documents.get(id);
    if (!doc) throw new Error(`未找到项目文档：${id}`);
    assertNotAborted(signal, "移动项目文档");
    const res = await plugin.data.documents.move(
      id,
      { projectId, from, to, ...(index !== undefined ? { index } : {}) },
      { expectedRevision: expectedRevision ?? doc.revision },
    );
    return { ok: true, id, projectId, from, to, index: index ?? null, revision: res.revision } as JsonValue;
  },

  async delete_doc({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["documents:read", "documents:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const doc = await plugin.data.documents.get(id);
    if (!doc) throw new Error(`未找到项目文档：${id}`);
    assertNotAborted(signal, "删除项目文档");
    await plugin.data.documents.delete(id, {
      expectedRevision: expectedRevision ?? doc.revision,
    });
    return { ok: true, id, deleted: "document" } as JsonValue;
  },

  /* ---------------- 白板 ---------------- */
  async list_whiteboards({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["whiteboards:read"]);
    const page = await plugin.data.whiteboards.query({
      tag: optStr(params, "tag"),
      cursor: optStr(params, "cursor"),
      sort: optEnum(params, "sort", VALID_SORT, "updated"),
      limit: optLimit(params, 50),
    });
    return {
      items: page.items.map(mapWhiteboard),
      cursor: page.cursor ?? null,
    } as JsonValue;
  },

  async create_whiteboard({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["whiteboards:write"]);
    const title = reqStr(params, "title");
    const description = optStrAllowEmpty(params, "description");
    const tags = optTags(params);
    assertNotAborted(signal, "创建白板");
    const wb = await plugin.data.whiteboards.create({ title, description, tags });
    return mapWhiteboard(wb) as JsonValue;
  },

  async update_whiteboard({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["whiteboards:read", "whiteboards:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const description = optStrAllowEmpty(params, "description");
    const tags = optTags(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    if (title === undefined && description === undefined && tags === undefined) {
      throw new Error("至少提供 title、description 或 tags 之一");
    }
    const existing = await plugin.data.whiteboards.get(id);
    if (!existing) throw new Error(`未找到白板：${id}`);
    assertNotAborted(signal, "更新白板");
    try {
      const updated = await plugin.data.whiteboards.update(
        id,
        { title, description, tags },
        { expectedRevision: expectedRevision ?? existing.revision },
      );
      return mapWhiteboard(updated) as JsonValue;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("WHITEBOARD_DOCUMENT_WRITE_REQUIRED")) {
        throw new Error(
          `当前 Tau 桌面版（0.79.4）已将新建白板升级为文档会话模型，但插件 SDK 的 whiteboards.update 仍受宿主限制无法修改此类白板元信息（请在 Tau 内直接修改标题/说明/标签）。原始错误：${msg}`,
        );
      }
      throw err;
    }
  },

  async delete_whiteboard({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["whiteboards:read", "whiteboards:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.whiteboards.get(id);
    if (!existing) throw new Error(`未找到白板：${id}`);
    assertNotAborted(signal, "删除白板");
    await plugin.data.whiteboards.delete(id, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return { ok: true, id, deleted: "whiteboard" } as JsonValue;
  },

  /* ---------------- 检索 ---------------- */
  async search_notes({ plugin, signal }, params) {
    const query = reqStr(params, "query").toLowerCase();
    const scope = optEnum(params, "scope", VALID_SEARCH_SCOPE, "all");
    const tag = optStr(params, "tag");
    const deep = optBool(params, "deep") ?? true;
    const maxResults = Math.min(50, optLimit(params, 20, 50));
    const maxScanPerKind = 500;
    const matches: Array<Record<string, JsonValue>> = [];
    const scanned = { articles: 0, cards: 0, documents: 0 };

    const matchMeta = (title: string, tags: string[]): boolean =>
      title.toLowerCase().includes(query) || tags.some((t) => t.toLowerCase().includes(query));

    if (scope === "all" || scope === "articles") {
      await assertPermissionsGranted(plugin, ["articles:read"]);
      const items = await collectPaged(
        (q) => plugin.data.articles.query(q),
        { ...(tag ? { tag } : {}) },
        maxScanPerKind,
      );
      scanned.articles = items.length;
      for (const item of items) {
        assertNotAborted(signal, "检索文章");
        if (matches.length >= maxResults) break;
        let matched = matchMeta(item.title, item.tags);
        let snippet = "";
        if (deep && (!matched || matches.length < 15)) {
          const snap = await plugin.content.read(item.contentRef, { format: "markdown" });
          const md = snap?.markdown ?? "";
          if (!matched && md.toLowerCase().includes(query)) matched = true;
          if (matched) snippet = md.slice(0, 180);
        }
        if (matched) matches.push({ kind: "article", ...mapArticle(item), snippet });
      }
    }

    if ((scope === "all" || scope === "cards") && matches.length < maxResults) {
      await assertPermissionsGranted(plugin, ["cards:read"]);
      const items = await collectPaged(
        (q) => plugin.data.cards.query(q),
        { ...(tag ? { tag } : {}) },
        maxScanPerKind,
      );
      scanned.cards = items.length;
      for (const item of items) {
        assertNotAborted(signal, "检索卡片");
        if (matches.length >= maxResults) break;
        let matched = matchMeta(item.title, item.tags);
        let snippet = "";
        if (deep && (!matched || matches.length < 15)) {
          const snap = await plugin.content.read(item.contentRef, { format: "markdown" });
          const md = snap?.markdown ?? "";
          if (!matched && md.toLowerCase().includes(query)) matched = true;
          if (matched) snippet = md.slice(0, 180);
        }
        if (matched) matches.push({ kind: "card", ...mapCard(item), snippet });
      }
    }

    if ((scope === "all" || scope === "documents") && matches.length < maxResults) {
      await assertPermissionsGranted(plugin, ["documents:read"]);
      const items = await collectPaged(
        (q) => plugin.data.documents.query(q),
        { ...(tag ? { tag } : {}) },
        maxScanPerKind,
      );
      scanned.documents = items.length;
      for (const item of items) {
        assertNotAborted(signal, "检索文档");
        if (matches.length >= maxResults) break;
        let matched = matchMeta(item.title, item.tags);
        let snippet = "";
        if (deep && item.contentRef && (!matched || matches.length < 15)) {
          const snap = await plugin.content.read(item.contentRef, { format: "markdown" });
          const md = snap?.markdown ?? "";
          if (!matched && md.toLowerCase().includes(query)) matched = true;
          if (matched) snippet = md.slice(0, 180);
        }
        if (matched) matches.push({ ...mapDocument(item), entityKind: "document", snippet });
      }
    }

    return { query, count: matches.length, scanned, items: matches } as JsonValue;
  },
};
