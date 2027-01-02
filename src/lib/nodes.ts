import type { PluginContext } from "@tau/plugins";
import { cloneJson, newId } from "./validation";

export type SlateNode = Record<string, unknown>;

export interface OutlineBlock {
  index: number;
  blockId: string | null;
  type: string;
  level?: number;
  text: string;
}

export function nodeText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const rec = node as SlateNode;
  let out = typeof rec.text === "string" ? rec.text : "";
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) out += nodeText(child);
  }
  return out;
}

export function previewText(text: string, max = 120): string {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function blockIdOf(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const rec = node as SlateNode;
  const raw = rec.collabId ?? rec.id;
  return raw !== undefined && raw !== null && String(raw) ? String(raw) : null;
}

export function headingLevel(node: unknown): number | null {
  if (!node || typeof node !== "object") return null;
  const rec = node as SlateNode;
  if (rec.type !== "header" && rec.type !== "heading") return null;
  const attrs = rec.attrs as Record<string, unknown> | undefined;
  const attributes = rec.attributes as Record<string, unknown> | undefined;
  const raw = rec.level ?? attrs?.level ?? attributes?.level ?? 1;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 1;
}

export function outlineOf(nodes: unknown[]): OutlineBlock[] {
  return nodes.map((node, index) => {
    const rec = node && typeof node === "object" ? (node as SlateNode) : {};
    const item: OutlineBlock = {
      index,
      blockId: blockIdOf(node),
      type: typeof rec.type === "string" ? rec.type : "unknown",
      text: previewText(nodeText(node), 140),
    };
    const lvl = headingLevel(node);
    if (lvl !== null) item.level = lvl;
    return item;
  });
}

function collectTextNodes(nodes: unknown[], out: SlateNode[] = []): SlateNode[] {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const rec = node as SlateNode;
    if (typeof rec.text === "string") out.push(rec);
    if (Array.isArray(rec.children)) collectTextNodes(rec.children, out);
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

export function replaceInTextNodes(
  nodes: unknown[],
  find: string,
  replacement: string,
  all: boolean,
): number {
  if (typeof find !== "string" || find.length === 0) {
    throw new Error("find 不能为空");
  }
  const textNodes = collectTextNodes(nodes);
  let total = 0;
  for (const node of textNodes) {
    total += countOccurrences(String(node.text), find);
  }
  if (total === 0) {
    throw new Error(`正文中没有找到文本：${previewText(find, 60)}`);
  }
  if (!all && total > 1) {
    throw new Error(
      `文本「${previewText(find, 40)}」在正文中出现 ${total} 次；请提供更长的唯一片段，或设置 all=true 全部替换。`,
    );
  }
  let remaining = all ? Infinity : 1;
  let replaced = 0;
  for (const node of textNodes) {
    if (remaining <= 0) break;
    const parts = String(node.text).split(find);
    if (parts.length < 2) continue;
    const take = Math.min(parts.length - 1, remaining);
    let next = parts[0];
    for (let i = 1; i < parts.length; i += 1) {
      next += (i <= take ? replacement : find) + parts[i];
    }
    node.text = next;
    replaced += take;
    if (remaining !== Infinity) remaining -= take;
  }
  return replaced;
}

export interface BlockSpec {
  blockId?: string;
  match?: string;
  index?: unknown;
}

export function specFromParams(p: Record<string, unknown>): BlockSpec | null {
  if (p.blockId !== undefined && p.blockId !== null && String(p.blockId)) {
    return { blockId: String(p.blockId) };
  }
  if (p.match !== undefined && p.match !== null && String(p.match)) {
    return { match: String(p.match) };
  }
  if (p.index !== undefined && p.index !== null) {
    return { index: p.index };
  }
  return null;
}

export function findTopIndex(nodes: unknown[], spec: BlockSpec, label = "目标块"): number {
  if (spec.index !== undefined) {
    if (typeof spec.index !== "number" || !Number.isInteger(spec.index)) {
      throw new Error(`index 必须是非负整数，收到：${JSON.stringify(spec.index)}`);
    }
    if (spec.index < 0 || spec.index >= nodes.length) {
      throw new Error(`index=${spec.index} 超出范围（当前顶层块 0..${nodes.length - 1}）`);
    }
    return spec.index;
  }
  if (spec.blockId) {
    const idx = nodes.findIndex((n) => blockIdOf(n) === spec.blockId);
    if (idx < 0) {
      throw new Error(
        `未找到 blockId=${spec.blockId} 的顶层块；先用 tau_content_read(format="outline") 查看块列表`,
      );
    }
    return idx;
  }
  if (spec.match) {
    const hits: number[] = [];
    nodes.forEach((n, i) => {
      if (nodeText(n).includes(spec.match!)) hits.push(i);
    });
    if (hits.length === 0) {
      throw new Error(`未找到包含「${previewText(spec.match, 40)}」的顶层块`);
    }
    if (hits.length > 1) {
      const preview = hits
        .slice(0, 6)
        .map((i) => `#${i}「${previewText(nodeText(nodes[i]), 30)}」`)
        .join("；");
      throw new Error(
        `匹配到 ${hits.length} 个顶层块（${preview}）；请改用 blockId、index 或更长的唯一文本`,
      );
    }
    return hits[0];
  }
  throw new Error(`${label}需要 blockId、match 或 index 之一`);
}

export function findHeading(
  nodes: unknown[],
  heading: string,
  exact = false,
): { i: number; text: string; level: number } {
  if (typeof heading !== "string" || !heading.trim()) {
    throw new Error("heading 必须是非空字符串");
  }
  const want = heading.trim();
  const headers: Array<{ i: number; text: string; level: number }> = [];
  nodes.forEach((n, i) => {
    const lvl = headingLevel(n);
    if (lvl !== null) {
      headers.push({ i, text: nodeText(n).trim(), level: lvl });
    }
  });
  let hits = headers.filter((h) => h.text === want);
  if (hits.length === 0 && !exact) {
    hits = headers.filter((h) => h.text.includes(want));
  }
  if (hits.length === 0) {
    const list = headers
      .slice(0, 12)
      .map((h) => `#${h.i} H${h.level} ${previewText(h.text, 30)}`)
      .join("；");
    throw new Error(
      `未找到标题「${want}」${list ? `；当前标题：${list}` : "（正文中没有标题块）"}`,
    );
  }
  if (hits.length > 1) {
    const list = hits
      .map((h) => `#${h.i} H${h.level} ${previewText(h.text, 30)}`)
      .join("；");
    throw new Error(`标题「${want}」匹配到 ${hits.length} 处（${list}）；请写完整标题文本`);
  }
  return hits[0];
}

export function sectionEnd(nodes: unknown[], headingIndex: number): number {
  const level = headingLevel(nodes[headingIndex]) ?? 1;
  for (let i = headingIndex + 1; i < nodes.length; i += 1) {
    const lvl = headingLevel(nodes[i]);
    if (lvl !== null && lvl <= level) return i;
  }
  return nodes.length;
}

/**
 * 轻量行内 Markdown 解析（支持 **粗体**、*斜体*、~~删除线~~、`行内代码`）。
 */
export function parseInlineMarkdown(text: string): SlateNode[] {
  const input = String(text ?? "");
  if (!input) return [{ text: "" }];

  const out: SlateNode[] = [];
  const pattern = /(\*\*([^*]+)\*\*|~~([^~]+)~~|`([^`]+)`|\*([^*]+)\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    if (match.index > last) {
      out.push({ text: input.slice(last, match.index) });
    }
    if (match[2] !== undefined) {
      out.push({ text: match[2], bold: true });
    } else if (match[3] !== undefined) {
      out.push({ text: match[3], strikethrough: true });
    } else if (match[4] !== undefined) {
      out.push({ text: match[4], code: true });
    } else if (match[5] !== undefined) {
      out.push({ text: match[5], italic: true });
    }
    last = match.index + match[0].length;
  }
  if (last < input.length) {
    out.push({ text: input.slice(last) });
  }
  return out.length > 0 ? out : [{ text: "" }];
}

function matchCodeFenceOpen(line: string): { fenceLen: number; language: string } | null {
  const m = line.match(/^(`{3,})([^\n]*)$/);
  if (!m) return null;
  const info = m[2];
  // 信息串内含反引号（如单行行内代码 ```foo```）不是代码块围栏，交由普通段落处理
  if (info.includes("`")) return null;
  const language = info.trim().split(/\s+/)[0] || "plaintext";
  return { fenceLen: m[1].length, language };
}

function isMarkdownBlockStarter(line: string): boolean {
  return (
    matchCodeFenceOpen(line) !== null ||
    /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line) ||
    /^(#{1,6})\s+\S/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)
  );
}

/**
 * 零依赖 Markdown -> Tau 0.79.4 原生 Slate 节点解析器。
 * 覆盖：围栏代码块（支持 >=3 反引号与带属性信息串）、H1-H6 标题、分割线、引用块、勾选待办、无序/有序列表、普通段落与行内格式。
 * 保证所有产出满足 Tau assertContentNodes 约束（顶层为元素、元素必有非空 children、文本叶节点无 children），
 * 且每轮循环严格推进游标，杜绝任何输入下的同步死循环。
 */
export function markdownToTauNodes(markdown: string): SlateNode[] {
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks: SlateNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 跳过空行
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块（支持 >=3 个反引号与 ```ts title="demo" 等属性信息串）
    const fence = matchCodeFenceOpen(line);
    if (fence) {
      const closeFenceRegex = new RegExp(`^\\s*\`{${fence.fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeFenceRegex.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // 跳过结束围栏
      blocks.push({
        type: "code-block",
        language: fence.language,
        code: codeLines.join("\n"),
        uuid: newId(),
        children: [{ type: "formatted", text: "" }],
      });
      continue;
    }

    // 2. 分割线 --- / *** / ___
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({
        type: "divide-line",
        children: [{ type: "formatted", text: "" }],
      });
      i += 1;
      continue;
    }

    // 3. 标题 #..######（须含至少一个非空白字符，避免 "# " 空标题死循环）
    const headingMatch = line.match(/^(#{1,6})\s+(\S.*)$/);
    if (headingMatch) {
      blocks.push({
        type: "header",
        level: headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        children: parseInlineMarkdown(headingMatch[2].trim()),
      });
      i += 1;
      continue;
    }

    // 4. 引用块 > ...
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        children: [
          {
            type: "paragraph",
            children: parseInlineMarkdown(quoteLines.join("\n")),
          },
        ],
      });
      continue;
    }

    // 5. 待办勾选列表 - [ ] / - [x]（Tau 0.79.4 要求外层包裹 type: "check-list" 容器）
    if (/^\s*[-*+]\s+\[([ xX])\]\s+/.test(line)) {
      const checkItems: SlateNode[] = [];
      while (i < lines.length) {
        const cm = lines[i].match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
        if (!cm) break;
        checkItems.push({
          type: "check-list-item",
          checked: cm[1].toLowerCase() === "x",
          children: [
            {
              type: "paragraph",
              children: parseInlineMarkdown(cm[2]),
            },
          ],
        });
        i += 1;
      }
      blocks.push({ type: "check-list", children: checkItems });
      continue;
    }

    // 6. 无序列表 - / * / +
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: SlateNode[] = [];
      while (i < lines.length) {
        const um = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (!um || /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i])) break;
        items.push({
          type: "list-item",
          children: [{ type: "paragraph", children: parseInlineMarkdown(um[1]) }],
        });
        i += 1;
      }
      blocks.push({ type: "bulleted-list", children: items });
      continue;
    }

    // 7. 有序列表 1. / 2.
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: SlateNode[] = [];
      while (i < lines.length) {
        const om = lines[i].match(/^\s*\d+\.\s+(.*)$/);
        if (!om) break;
        items.push({
          type: "list-item",
          children: [{ type: "paragraph", children: parseInlineMarkdown(om[1]) }],
        });
        i += 1;
      }
      blocks.push({ type: "numbered-list", children: items });
      continue;
    }

    // 8. 普通段落：do..while 严格保证每轮至少消费 1 行，彻底消除同步死循环可能
    const paraLines: string[] = [];
    do {
      paraLines.push(lines[i]);
      i += 1;
    } while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !isMarkdownBlockStarter(lines[i])
    );
    blocks.push({
      type: "paragraph",
      children: parseInlineMarkdown(paraLines.join("\n")),
    });
  }

  return blocks.length > 0 ? blocks : [{ type: "paragraph", children: [{ text: "" }] }];
}

/**
 * 纯文本/Markdown 降级为标准 Slate 段落节点数组（保留兼容导出）。
 */
export function plainTextToParagraphNodes(text: string): SlateNode[] {
  const normalized = String(text).replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [{ type: "paragraph", children: [{ text: "" }] }];
  }
  return normalized.split(/\n{2,}/).map((block) => ({
    type: "paragraph",
    children: [{ text: block }],
  }));
}

/**
 * 将 Markdown 转为 Tau 原生 Slate 节点：
 * 优先尝试宿主 services.markdown.deserialize；Tau 0.79.4 未开放该服务时使用内置零依赖解析器。
 */
export async function markdownToNodes(
  context: PluginContext,
  markdown: string,
): Promise<SlateNode[]> {
  if (typeof markdown !== "string" || !markdown.trim()) {
    throw new Error("markdown 不能为空");
  }
  const maybeServices = context as unknown as {
    services?: { markdown?: { deserialize?: (md: string) => Promise<{ nodes?: unknown[] }> } };
  };
  const deserialize = maybeServices.services?.markdown?.deserialize;
  if (typeof deserialize === "function") {
    const parsed = await deserialize(markdown);
    if (parsed && Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
      return cloneJson(parsed.nodes as SlateNode[]);
    }
  }
  return markdownToTauNodes(markdown);
}
