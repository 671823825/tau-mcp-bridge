import { PluginConflictError, type JsonValue, type PluginContentInput } from "@tau/plugins";
import {
  findHeading,
  findTopIndex,
  markdownToNodes,
  outlineOf,
  replaceInTextNodes,
  sectionEnd,
  specFromParams,
  type SlateNode,
} from "../lib/nodes";
import type { ActionHandler, ActionParams } from "../lib/types";
import {
  assertNotAborted,
  assertPermissionsGranted,
  cloneJson,
  extractContentRevision,
  optBool,
  optEnum,
  reqEnum,
  reqId,
  reqStr,
} from "../lib/validation";
import { mapArticle, mapCard, mapDocument } from "./notes";

const CONTENT_KINDS = ["article", "card", "document"] as const;
const CONTENT_FORMATS = ["markdown", "outline", "nodes", "full"] as const;
const CONTENT_OPERATIONS = [
  "append",
  "prepend",
  "replaceAll",
  "replace_all",
  "replaceText",
  "replace_text",
  "delete_text",
  "insert_after",
  "insert_before",
  "insert_at",
  "insert_under_heading",
  "delete_block",
  "replace_block",
  "replace_section",
  "delete_section",
] as const;

type ContentKind = (typeof CONTENT_KINDS)[number];
type NormalizedContentOperation = Exclude<(typeof CONTENT_OPERATIONS)[number], "replace_all">;

/**
 * 严格解析 replace_text 替换内容：
 * - 参数缺失（replace 与 markdown 均未提供）或为空字符串时直接报错，强制删除走 delete_text，杜绝误删原文；
 * - 同时提供 replace 与 markdown 且值不一致时直接报错，杜绝静默覆盖；
 * - 任一参数传非字符串时直接报错。
 */
function resolveReplaceTextValue(params: ActionParams): string {
  const hasReplace = params.replace !== undefined;
  const hasMarkdown = params.markdown !== undefined;
  if (hasReplace && typeof params.replace !== "string") {
    throw new Error("replace_text 的 'replace' 参数必须为字符串");
  }
  if (hasMarkdown && typeof params.markdown !== "string") {
    throw new Error("replace_text 的 'markdown' 参数必须为字符串");
  }
  if (!hasReplace && !hasMarkdown) {
    throw new Error(
      "replace_text 必须提供非空字符串参数 'replace'（或 'markdown'）；如需删除匹配文本请使用 operation='delete_text'。",
    );
  }
  if (hasReplace && hasMarkdown && params.replace !== params.markdown) {
    throw new Error("replace_text 不能同时传入值不同的 'replace' 与 'markdown'，请只保留一个。");
  }
  const value = (hasReplace ? params.replace : params.markdown) as string;
  if (value.length === 0) {
    throw new Error(
      "replace_text 不接受空字符串替换值；如需删除匹配文本请使用 operation='delete_text'。",
    );
  }
  return value;
}

/**
 * 写前提前校验正文编辑必填参数，防止参数缺失或空串触发任何隐式删除或无效读写。
 */
function validateContentEditParams(
  operation: NormalizedContentOperation,
  params: ActionParams,
  expectedContentRevision: string | undefined,
): void {
  if (operation === "replaceAll") {
    if (!expectedContentRevision) {
      throw new Error(
        "replaceAll 操作必须传入读取时获得的 'contentRevision'，以防止覆盖并发修改。",
      );
    }
    if (typeof params.markdown !== "string") {
      throw new Error("replaceAll 需要字符串参数 'markdown'（可为空字符串以显式清空正文）");
    }
    return;
  }

  if (operation === "append" || operation === "prepend") {
    reqStr(params, "markdown");
    return;
  }

  if (operation === "replaceText") {
    reqStr(params, "find");
    if (typeof params.markdown !== "string" || params.markdown.length === 0) {
      throw new Error(
        "replaceText 必须提供非空字符串参数 'markdown'；如需删除匹配文本请使用 operation='delete_text'。",
      );
    }
    return;
  }

  if (operation === "replace_text") {
    reqStr(params, "find");
    resolveReplaceTextValue(params);
    return;
  }

  if (operation === "delete_text") {
    reqStr(params, "find");
    return;
  }

  if (operation === "replace_block") {
    if (!specFromParams(params)) {
      throw new Error("replace_block 需要 blockId、match 或 index 之一");
    }
    if (typeof params.markdown !== "string" || !params.markdown.trim()) {
      throw new Error(
        "replace_block 必须提供非空字符串参数 'markdown'；如需删除块请使用 operation='delete_block'。",
      );
    }
    return;
  }

  if (operation === "replace_section") {
    reqStr(params, "heading");
    if (typeof params.markdown !== "string" || !params.markdown.trim()) {
      throw new Error(
        "replace_section 必须提供非空字符串参数 'markdown'；如需删除章节请使用 operation='delete_section'。",
      );
    }
    return;
  }

  if (operation === "insert_after" || operation === "insert_before") {
    if (!specFromParams(params)) {
      throw new Error(`${operation} 需要 blockId、match 或 index 之一`);
    }
    reqStr(params, "markdown");
    return;
  }

  if (operation === "insert_at") {
    if (typeof params.index !== "number" || !Number.isInteger(params.index)) {
      throw new Error(`index 必须是非负整数，收到：${JSON.stringify(params.index)}`);
    }
    reqStr(params, "markdown");
    return;
  }

  if (operation === "insert_under_heading") {
    reqStr(params, "heading");
    reqStr(params, "markdown");
    return;
  }

  if (operation === "delete_section") {
    reqStr(params, "heading");
    return;
  }

  if (operation === "delete_block") {
    const ids = Array.isArray(params.blockIds) ? params.blockIds.map(String) : [];
    if (!specFromParams(params) && ids.length === 0) {
      throw new Error("delete_block 需要 blockId、blockIds、match 或 index 之一");
    }
  }
}

async function resolveContentTarget(
  plugin: Parameters<ActionHandler>[0]["plugin"],
  kind: ContentKind,
  id: string,
  write: boolean,
) {
  if (kind === "article") {
    await assertPermissionsGranted(
      plugin,
      write ? ["articles:read", "articles:write"] : ["articles:read"],
    );
    const item = await plugin.data.articles.get(id);
    if (!item) throw new Error(`未找到文章：${id}`);
    return { item, contentRef: item.contentRef, owner: mapArticle(item) };
  }
  if (kind === "card") {
    await assertPermissionsGranted(
      plugin,
      write ? ["cards:read", "cards:write"] : ["cards:read"],
    );
    const item = await plugin.data.cards.get(id);
    if (!item) throw new Error(`未找到卡片：${id}`);
    return { item, contentRef: item.contentRef, owner: mapCard(item) };
  }
  await assertPermissionsGranted(
    plugin,
    write ? ["documents:read", "documents:write"] : ["documents:read"],
  );
  const item = await plugin.data.documents.get(id);
  if (!item) throw new Error(`未找到项目文档：${id}`);
  if (!item.contentRef) {
    throw new Error(`项目文档 ${id}（类型 ${item.kind || "未知"}）没有可编辑的 Markdown 正文。`);
  }
  return { item, contentRef: item.contentRef, owner: mapDocument(item) };
}

function assertExpectedContentRevision(
  expected: string | undefined,
  actual: string,
  targetLabel: string,
) {
  if (expected !== undefined && expected !== actual) {
    throw new PluginConflictError(
      `${targetLabel}正文已被修改（期望 revision=${expected}，当前=${actual}），请重新读取最新内容后再重试。`,
    );
  }
}

export const contentActions: Record<string, ActionHandler> = {
  async content_read({ plugin }, params) {
    const kind = reqEnum(params, "kind", CONTENT_KINDS);
    const id = reqId(params);
    const format = optEnum(params, "format", CONTENT_FORMATS, "markdown");
    const target = await resolveContentTarget(plugin, kind, id, false);
    const base = { kind, ...target.owner };

    if (format === "markdown") {
      const snap = await plugin.content.read(target.contentRef, { format: "markdown" });
      return {
        ...base,
        contentRevision: snap?.revision ?? null,
        wordCount: snap?.wordCount ?? 0,
        markdown: snap?.markdown ?? "",
      } as JsonValue;
    }

    const snap = await plugin.content.read(target.contentRef, { format: "nodes" });
    if (!snap) throw new Error("正文不存在");
    if (format === "nodes") {
      return {
        ...base,
        contentRevision: snap.revision,
        schemaVersion: snap.schemaVersion ?? null,
        nodes: snap.nodes ?? [],
        contracts: snap.contracts ?? null,
      } as unknown as JsonValue;
    }

    const blocks = outlineOf(snap.nodes ?? []);
    if (format === "outline") {
      return {
        ...base,
        contentRevision: snap.revision,
        wordCount: snap.wordCount,
        blockCount: blocks.length,
        blocks,
      } as unknown as JsonValue;
    }

    const md = await plugin.content.read(target.contentRef, { format: "markdown" });
    return {
      ...base,
      contentRevision: snap.revision,
      wordCount: snap.wordCount,
      blockCount: blocks.length,
      blocks,
      markdown: md?.markdown ?? "",
    } as unknown as JsonValue;
  },

  async content_edit({ plugin, signal }, params) {
    const kind = reqEnum(params, "kind", CONTENT_KINDS);
    const id = reqId(params);
    const rawOp = reqEnum(params, "operation", CONTENT_OPERATIONS);
    const operation: NormalizedContentOperation = rawOp === "replace_all" ? "replaceAll" : rawOp;
    const expectedContentRevision = extractContentRevision(params);

    // 写前严格校验参数，杜绝参数缺失或空串隐式删除原文
    validateContentEditParams(operation, params, expectedContentRevision);

    const target = await resolveContentTarget(plugin, kind, id, true);
    const ref = target.contentRef;

    if (operation === "append" || operation === "prepend" || operation === "replaceAll") {
      const markdown = operation === "replaceAll" ? (params.markdown as string) : reqStr(params, "markdown");
      assertNotAborted(signal, "编辑正文");

      if (operation === "replaceAll") {
        const res = await plugin.content.edit(
          ref,
          { op: "replaceAll", content: { markdown } },
          { expectedRevision: expectedContentRevision! },
        );
        return {
          ok: true,
          kind,
          id,
          operation,
          contentRevision: res.revision,
        } as JsonValue;
      }

      const snap = await plugin.content.read(ref, { format: "markdown" });
      if (!snap) throw new Error("正文不存在");
      assertExpectedContentRevision(expectedContentRevision, snap.revision, `${kind}:${id}`);
      const res = await plugin.content.edit(
        ref,
        { op: operation, content: { markdown } },
        { expectedRevision: expectedContentRevision ?? snap.revision },
      );
      return {
        ok: true,
        kind,
        id,
        operation,
        contentRevision: res.revision,
      } as JsonValue;
    }

    if (operation === "replaceText") {
      const find = reqStr(params, "find");
      const markdown = params.markdown as string;
      const snap = await plugin.content.read(ref, { format: "markdown" });
      if (!snap) throw new Error("正文不存在");
      assertExpectedContentRevision(expectedContentRevision, snap.revision, `${kind}:${id}`);
      assertNotAborted(signal, "替换正文文本");
      const res = await plugin.content.edit(
        ref,
        { op: "replaceText", find, markdown },
        { expectedRevision: expectedContentRevision ?? snap.revision },
      );
      return {
        ok: true,
        kind,
        id,
        operation,
        contentRevision: res.revision,
      } as JsonValue;
    }

    /* 基于编辑器节点读 -> 改 -> replaceAll，保留未改动块格式与 contracts */
    const snap = await plugin.content.read(ref, { format: "nodes" });
    if (!snap || !Array.isArray(snap.nodes)) {
      throw new Error("无法读取正文节点");
    }
    assertExpectedContentRevision(expectedContentRevision, snap.revision, `${kind}:${id}`);

    const nodes = cloneJson(snap.nodes) as unknown as SlateNode[];
    const beforeCount = nodes.length;
    const detail: Record<string, JsonValue> = {};
    const all = optBool(params, "all") ?? false;

    switch (operation) {
      case "replace_text": {
        const find = reqStr(params, "find");
        const replacement = resolveReplaceTextValue(params);
        detail.replaced = replaceInTextNodes(nodes, find, replacement, all);
        break;
      }
      case "delete_text": {
        const find = reqStr(params, "find");
        detail.replaced = replaceInTextNodes(nodes, find, "", all);
        break;
      }
      case "insert_after": {
        const spec = specFromParams(params)!;
        const idx = findTopIndex(nodes, spec);
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        nodes.splice(idx + 1, 0, ...newNodes);
        detail.insertedAt = idx + 1;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "insert_before": {
        const spec = specFromParams(params)!;
        const idx = findTopIndex(nodes, spec);
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        nodes.splice(idx, 0, ...newNodes);
        detail.insertedAt = idx;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "insert_at": {
        const rawIdx = params.index as number;
        if (rawIdx < 0 || rawIdx > nodes.length) {
          throw new Error(`index=${rawIdx} 超出范围（可插入位置 0..${nodes.length}）`);
        }
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        nodes.splice(rawIdx, 0, ...newNodes);
        detail.insertedAt = rawIdx;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "insert_under_heading": {
        const { i, level } = findHeading(nodes, reqStr(params, "heading"));
        const position = optEnum(
          params,
          "position",
          ["after_heading", "section_end"] as const,
          "after_heading",
        );
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        const at = position === "section_end" ? sectionEnd(nodes, i) : i + 1;
        nodes.splice(at, 0, ...newNodes);
        detail.headingLevel = level;
        detail.insertedAt = at;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "delete_block": {
        const ids = Array.isArray(params.blockIds) ? params.blockIds.map(String) : [];
        const spec = specFromParams(params);
        const targets = new Set<number>();
        if (spec) targets.add(findTopIndex(nodes, spec, "delete_block "));
        for (const bid of ids) targets.add(findTopIndex(nodes, { blockId: bid }, "delete_block "));
        const sorted = [...targets].sort((a, b) => b - a);
        for (const idx of sorted) nodes.splice(idx, 1);
        detail.removed = sorted.length;
        break;
      }
      case "replace_block": {
        const spec = specFromParams(params)!;
        const idx = findTopIndex(nodes, spec);
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        nodes.splice(idx, 1, ...newNodes);
        detail.replacedBlockAt = idx;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "replace_section": {
        const { i, level } = findHeading(nodes, reqStr(params, "heading"));
        const end = sectionEnd(nodes, i);
        const keepHeading = optBool(params, "keepHeading") ?? true;
        const newNodes = await markdownToNodes(plugin, reqStr(params, "markdown"));
        const from = keepHeading ? i + 1 : i;
        nodes.splice(from, end - from, ...newNodes);
        detail.headingLevel = level;
        detail.removed = end - from;
        detail.insertedBlocks = newNodes.length;
        break;
      }
      case "delete_section": {
        const { i, level } = findHeading(nodes, reqStr(params, "heading"));
        const end = sectionEnd(nodes, i);
        const keepHeading = optBool(params, "keepHeading") ?? false;
        const from = keepHeading ? i + 1 : i;
        nodes.splice(from, end - from);
        detail.headingLevel = level;
        detail.removed = end - from;
        break;
      }
    }

    if (nodes.length === 0) {
      nodes.push({ type: "paragraph", children: [{ text: "" }] });
      detail.emptiedToParagraph = true;
    }

    assertNotAborted(signal, "提交节点级正文修改");
    const content: PluginContentInput = {
      nodes: nodes as unknown as Extract<PluginContentInput, { nodes: unknown }>["nodes"],
      ...(snap.contracts !== undefined && snap.contracts !== null
        ? { contracts: snap.contracts }
        : {}),
    };
    const res = await plugin.content.edit(
      ref,
      { op: "replaceAll", content },
      { expectedRevision: expectedContentRevision ?? snap.revision },
    );

    return {
      ok: true,
      kind,
      id,
      operation,
      contentRevision: res.revision,
      blockCountBefore: beforeCount,
      blockCountAfter: nodes.length,
      ...detail,
    } as JsonValue;
  },
};
