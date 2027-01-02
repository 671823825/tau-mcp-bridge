import { PluginConflictError, type JsonValue, type PluginArticle, type PluginCard, type PluginDocument, type PluginProject, type PluginWhiteboard } from "@tau/plugins";
import { PartialCommitError, type ActionExecutionContext, type ActionHandler, type ActionParams } from "../lib/types";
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
 * 在任何元数据或正文写入发生前，严格校验正文更新参数：
 * - 非法 mode 立即抛错（禁止静默退化为 replaceAll）
 * - 指定了 mode 或 find 却漏传 markdown 时直接抛错（禁止隐式吞掉或删文）
 * - 提供了 find 但 mode 不是 replaceText 时直接抛错（防止漏传 mode 误触 replaceAll 整篇覆盖）
 * - replaceAll 强制要求调用方提供 contentRevision，防止盲目覆盖并发修改
 * - append / prepend 要求 markdown 非空白字符串
 * - replaceText 要求 find 非空字符串且 markdown 非空字符串（删除文本请使用 tau_content_edit 的 delete_text）
 */
function parseAndValidateMarkdownUpdate(params: ActionParams): ParsedMarkdownUpdate {
  const mode = optEnum(params, "mode", VALID_UPDATE_MODES, "replaceAll");
  const hasMarkdown = params.markdown !== undefined;
  const contentRevision = extractContentRevision(params);

  if (!hasMarkdown) {
    if (params.mode !== undefined && params.mode !== null) {
      throw new Error("指定了 mode 但未提供 markdown 参数。");
    }
    if (params.find !== undefined && params.find !== null) {
      throw new Error("指定了 find 但未提供 markdown 参数。");
    }
    return { hasMarkdown: false, mode, contentRevision };
  }

  if (typeof params.markdown !== "string") {
    throw new Error("参数 'markdown' 必须为字符串");
  }

  if (params.find !== undefined && params.find !== null && mode !== "replaceText") {
    throw new Error(
      "提供了 'find' 参数时，必须显式设置 mode='replaceText'，防止误触发整篇覆盖（replaceAll）或追加。",
    );
  }

  if (mode === "append" || mode === "prepend") {
    if (!params.markdown.trim()) {
      throw new Error(`${mode} 模式下 markdown 不能为空白字符串`);
    }
  } else if (mode === "replaceText") {
    if (typeof params.find !== "string" || !params.find) {
      throw new Error("replaceText 模式下必须提供非空字符串 'find'");
    }
    if (params.markdown.length === 0) {
      throw new Error(
        "replaceText 不接受空字符串 'markdown'；如需删除匹配文本请使用 tau_content_edit(operation='delete_text')。",
      );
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
): Promise<string | undefined> {
  if (!parsed.hasMarkdown) return undefined;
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
  return snap.revision;
}

async function applyMarkdownUpdate(
  ctx: ActionExecutionContext,
  contentRef: string,
  parsed: ParsedMarkdownUpdate,
  label: string,
  preflightRevision?: string,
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

  let expectedRevision = parsed.contentRevision ?? preflightRevision;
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

/**
 * 元数据与正文双阶段提交容错处理：
 * - 写前预检元数据 expectedRevision 与正文句柄/并发/唯一性，尽量避免进入部分提交；
 * - 若元数据已提交但正文更新失败或被中断，先尝试按最新元数据 revision 执行条件补偿回滚；
 * - 回滚成功则报告已恢复及最新 revision；回滚失败则抛出结构化 PartialCommitError（含已提交字段、最新 revision、正文错误与回滚错误）。
 */
async function updateEntityWithContentSafety<TEntity extends { id: string; revision: string }>(options: {
  ctx: ActionExecutionContext;
  kind: "article" | "card" | "document";
  label: string;
  entity: TEntity;
  contentRef: string | null;
  expectedRevision?: string;
  changedMetaFields: string[];
  mdUpdate: ParsedMarkdownUpdate;
  commitMetadata: (expectedRevision: string) => Promise<TEntity>;
  rollbackMetadata: (committedRevision: string) => Promise<TEntity>;
  refreshEntity: () => Promise<TEntity | null>;
  mapEntity: (entity: TEntity) => Record<string, JsonValue>;
}): Promise<JsonValue> {
  const {
    ctx,
    kind,
    label,
    expectedRevision,
    changedMetaFields,
    mdUpdate,
    commitMetadata,
    rollbackMetadata,
    refreshEntity,
    mapEntity,
  } = options;
  const hasMetaChange = changedMetaFields.length > 0;
  let current = options.entity;

  if (!hasMetaChange && !mdUpdate.hasMarkdown) {
    throw new Error(`至少提供一个要更新的${label}元数据字段或 markdown 正文`);
  }

  if (mdUpdate.hasMarkdown && !options.contentRef) {
    throw new Error(`${label} ${current.id} 没有可编辑的 Markdown 正文`);
  }

  // 提前校验元数据 expectedRevision，减少跨阶段无效写入
  if (hasMetaChange && expectedRevision !== undefined && expectedRevision !== current.revision) {
    throw new PluginConflictError(
      `${label}元数据已被修改（期望 revision=${expectedRevision}，当前=${current.revision}），请重新读取后再重试。`,
    );
  }

  let preflightContentRevision: string | undefined;
  if (mdUpdate.hasMarkdown && options.contentRef && hasMetaChange) {
    preflightContentRevision = await preflightMarkdownUpdate(ctx, options.contentRef, mdUpdate, label);
  }

  assertNotAborted(ctx.signal, `更新${label}`);

  let metadataCommitted = false;
  if (hasMetaChange) {
    current = await commitMetadata(expectedRevision ?? current.revision);
    metadataCommitted = true;
  }

  let contentRevision: string | undefined;
  if (mdUpdate.hasMarkdown && options.contentRef) {
    try {
      const res = await applyMarkdownUpdate(
        ctx,
        options.contentRef,
        mdUpdate,
        label,
        preflightContentRevision,
      );
      contentRevision = res.revision;
    } catch (contentErr) {
      if (!metadataCommitted) {
        throw contentErr;
      }
      const contentErrorMsg =
        contentErr instanceof Error ? contentErr.message : String(contentErr);

      let restored: TEntity;
      try {
        restored = await rollbackMetadata(current.revision);
      } catch (rollbackErr) {
        const rollbackErrorMsg =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        const partialResult: JsonValue = {
          partialCommit: true,
          kind,
          id: current.id,
          committedFields: changedMetaFields,
          committedMetadata: mapEntity(current),
          latestRevision: current.revision,
          failedStage: "content",
          contentError: contentErrorMsg,
          rollbackAttempted: true,
          rollbackSucceeded: false,
          rollbackError: rollbackErrorMsg,
        };
        throw new PartialCommitError(
          `[PARTIAL_COMMIT] ${label}元数据（${changedMetaFields.join("、")}）已提交成功（最新 revision=${current.revision}），但正文更新失败（${contentErrorMsg}），且元数据自动回滚未成功（${rollbackErrorMsg}）。请先重新读取最新对象状态（含 revision 与 contentRevision）后再决定后续操作，切勿假设原请求完全未生效。`,
          partialResult,
          { resumable: false },
        );
      }

      throw new Error(
        `更新${label}正文失败（${contentErrorMsg}）。刚提交的元数据变更（${changedMetaFields.join("、")}）已自动回滚恢复（最新元数据 revision=${restored.revision}），未产生部分提交；请重新读取最新内容后再重试。`,
      );
    }

    const refreshed = await refreshEntity().catch(() => null);
    if (refreshed) current = refreshed;
  }

  return {
    ...mapEntity(current),
    ...(contentRevision !== undefined ? { contentRevision } : {}),
  } as JsonValue;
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
      ...(tags !== undefined ? { tags } : {}),
      content: { markdown },
    });
    return mapArticle(created) as JsonValue;
  },

  async update_article(ctx, params) {
    const { plugin } = ctx;
    await assertPermissionsGranted(plugin, ["articles:read", "articles:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const tags = optTags(params);
    const pinned = optBool(params, "pinned");
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    const article = await plugin.data.articles.get(id);
    if (!article) throw new Error(`未找到文章：${id}`);

    const changedMetaFields = [
      ...(title !== undefined ? ["title"] : []),
      ...(tags !== undefined ? ["tags"] : []),
      ...(pinned !== undefined ? ["pinned"] : []),
    ];
    const commitPatch = {
      ...(title !== undefined ? { title } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    };
    const rollbackPatch = {
      ...(title !== undefined ? { title: article.title } : {}),
      ...(tags !== undefined ? { tags: Array.isArray(article.tags) ? [...article.tags] : [] } : {}),
      ...(pinned !== undefined ? { pinned: article.pinned } : {}),
    };

    return await updateEntityWithContentSafety({
      ctx,
      kind: "article",
      label: "文章",
      entity: article,
      contentRef: article.contentRef,
      expectedRevision,
      changedMetaFields,
      mdUpdate,
      commitMetadata: (rev) =>
        plugin.data.articles.update(id, commitPatch, { expectedRevision: rev }),
      rollbackMetadata: (rev) =>
        plugin.data.articles.update(id, rollbackPatch, { expectedRevision: rev }),
      refreshEntity: () => plugin.data.articles.get(id),
      mapEntity: mapArticle,
    });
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
      ...(tags !== undefined ? { tags } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    });
    return mapCard(card) as JsonValue;
  },

  async update_card(ctx, params) {
    const { plugin } = ctx;
    await assertPermissionsGranted(plugin, ["cards:read", "cards:write"]);
    const id = reqId(params);
    const tags = optTags(params);
    const pinned = optBool(params, "pinned");
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    const card = await plugin.data.cards.get(id);
    if (!card) throw new Error(`未找到卡片：${id}`);

    const changedMetaFields = [
      ...(tags !== undefined ? ["tags"] : []),
      ...(pinned !== undefined ? ["pinned"] : []),
    ];
    const commitPatch = {
      ...(tags !== undefined ? { tags } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    };
    const rollbackPatch = {
      ...(tags !== undefined ? { tags: Array.isArray(card.tags) ? [...card.tags] : [] } : {}),
      ...(pinned !== undefined ? { pinned: card.pinned } : {}),
    };

    return await updateEntityWithContentSafety({
      ctx,
      kind: "card",
      label: "卡片",
      entity: card,
      contentRef: card.contentRef,
      expectedRevision,
      changedMetaFields,
      mdUpdate,
      commitMetadata: (rev) =>
        plugin.data.cards.update(id, commitPatch, { expectedRevision: rev }),
      rollbackMetadata: (rev) =>
        plugin.data.cards.update(id, rollbackPatch, { expectedRevision: rev }),
      refreshEntity: () => plugin.data.cards.get(id),
      mapEntity: mapCard,
    });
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
    const patch = {
      ...(title !== undefined ? { title } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    };
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供 title、archived 或 pinned 之一");
    }
    const existing = await plugin.data.projects.get(id);
    if (!existing) throw new Error(`未找到项目：${id}`);
    assertNotAborted(signal, "更新项目");
    const updated = await plugin.data.projects.update(id, patch, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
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
      ...(parentId !== undefined ? { parentId } : {}),
      title,
      ...(tags !== undefined ? { tags } : {}),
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
    const { plugin } = ctx;
    await assertPermissionsGranted(plugin, ["documents:read", "documents:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const tags = optTags(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const mdUpdate = parseAndValidateMarkdownUpdate(params);

    const doc = await plugin.data.documents.get(id);
    if (!doc) throw new Error(`未找到项目文档：${id}`);

    const changedMetaFields = [
      ...(title !== undefined ? ["title"] : []),
      ...(tags !== undefined ? ["tags"] : []),
    ];
    const commitPatch = {
      ...(title !== undefined ? { title } : {}),
      ...(tags !== undefined ? { tags } : {}),
    };
    const rollbackPatch = {
      ...(title !== undefined ? { title: doc.title } : {}),
      ...(tags !== undefined ? { tags: Array.isArray(doc.tags) ? [...doc.tags] : [] } : {}),
    };

    return await updateEntityWithContentSafety({
      ctx,
      kind: "document",
      label: "项目文档",
      entity: doc,
      contentRef: doc.contentRef,
      expectedRevision,
      changedMetaFields,
      mdUpdate,
      commitMetadata: (rev) =>
        plugin.data.documents.update(id, commitPatch, { expectedRevision: rev }),
      rollbackMetadata: (rev) =>
        plugin.data.documents.update(id, rollbackPatch, { expectedRevision: rev }),
      refreshEntity: () => plugin.data.documents.get(id),
      mapEntity: mapDocument,
    });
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
    const wb = await plugin.data.whiteboards.create({
      title,
      ...(description !== undefined ? { description } : {}),
      ...(tags !== undefined ? { tags } : {}),
    });
    return mapWhiteboard(wb) as JsonValue;
  },

  async update_whiteboard({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["whiteboards:read", "whiteboards:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const description = optStrAllowEmpty(params, "description");
    const tags = optTags(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const patch = {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(tags !== undefined ? { tags } : {}),
    };
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供 title、description 或 tags 之一");
    }
    const existing = await plugin.data.whiteboards.get(id);
    if (!existing) throw new Error(`未找到白板：${id}`);
    assertNotAborted(signal, "更新白板");
    try {
      const updated = await plugin.data.whiteboards.update(id, patch, {
        expectedRevision: expectedRevision ?? existing.revision,
      });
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
