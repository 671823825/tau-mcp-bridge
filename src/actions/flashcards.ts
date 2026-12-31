import type {
  JsonValue,
  PluginContext,
  PluginFlashcardData,
  PluginFlashcardDraft,
  PluginFlashcardRating,
  PluginFlashcardStatus,
  PluginFlashcardType,
} from "@tau/plugins";
import { markdownToNodes, type SlateNode } from "../lib/nodes";
import type { ActionHandler, ActionParams } from "../lib/types";
import {
  asObj,
  assertNotAborted,
  assertPermissionsGranted,
  newId,
  optEnumOrUndefined,
  optInt,
  optRevision,
  optStr,
  optTags,
  reqEnum,
  reqNum,
  reqStr,
} from "../lib/validation";

type SlateNodes = PluginFlashcardDraft["prompt"];

const FLASHCARD_TYPES: readonly PluginFlashcardType[] = [
  "single-choice",
  "multiple-choice",
  "cloze",
  "qa",
  "boolean",
];
const FLASHCARD_DIFFICULTIES = ["foundation", "standard", "advanced"] as const;
const FLASHCARD_RATINGS: readonly PluginFlashcardRating[] = ["again", "hard", "good", "easy"];
const FLASHCARD_STATUSES: readonly PluginFlashcardStatus[] = [
  "new",
  "learning",
  "review",
  "suspended",
];

function hasFlashcardBlankNode(nodes: unknown[]): boolean {
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const rec = node as { type?: unknown; children?: unknown[] };
    if (rec.type === "flashcard-blank") return true;
    if (Array.isArray(rec.children) && hasFlashcardBlankNode(rec.children)) return true;
  }
  return false;
}

interface ClozeBlankDef {
  id: string;
  placeholder: string;
  answer: string;
  group?: number;
  alternativeAnswers?: string[];
}

/**
 * 将含 {{c1::答案::提示}} / {{答案}} 的 Cloze 题干解析为带真实 flashcard-blank 行内节点的 Slate 段落。
 * Tau 0.79.4 的 editorModel.validate() 强校验 prompt 中必须至少包含一个 flashcard-blank 节点。
 */
function parseClozePromptFromString(
  text: string,
  hintBlanks: ClozeBlankDef[],
): { nodes: SlateNodes; blanks: ClozeBlankDef[] } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) throw new Error("cloze 题干 prompt 不能为空");

  const clozeRegex = /\{\{(?:c(\d+)::)?([^}:]+?)(?:::([^}]+?))?\}\}/g;
  const generatedBlanks: ClozeBlankDef[] = [];
  const paragraphs: SlateNode[] = [];
  let blankSeq = 0;

  if (clozeRegex.test(normalized)) {
    clozeRegex.lastIndex = 0;
    for (const para of normalized.split(/\n{2,}/)) {
      const children: SlateNode[] = [];
      let last = 0;
      let match: RegExpExecArray | null;
      while ((match = clozeRegex.exec(para)) !== null) {
        if (match.index > last) {
          children.push({ text: para.slice(last, match.index) });
        }
        blankSeq += 1;
        const hint = hintBlanks[blankSeq - 1];
        const groupNum = match[1] ? Number(match[1]) : hint?.group;
        const answer = match[2].trim();
        const placeholder = match[3]?.trim() ?? hint?.placeholder ?? "";
        const blankId = hint?.id || `blank-${blankSeq}`;
        if (!answer) throw new Error(`cloze 第 ${blankSeq} 个填空答案不能为空`);
        const blankDef: ClozeBlankDef = {
          id: blankId,
          placeholder,
          answer,
          ...(groupNum && Number.isInteger(groupNum) && groupNum >= 1 && groupNum <= 6
            ? { group: groupNum }
            : {}),
          ...(hint?.alternativeAnswers?.length
            ? { alternativeAnswers: hint.alternativeAnswers }
            : {}),
        };
        generatedBlanks.push(blankDef);
        children.push({
          type: "flashcard-blank",
          blankId: blankDef.id,
          placeholder: blankDef.placeholder,
          answer: blankDef.answer,
          ...(blankDef.group ? { group: blankDef.group } : {}),
          ...(blankDef.alternativeAnswers
            ? { alternativeAnswers: blankDef.alternativeAnswers }
            : {}),
          uuid: newId(),
          children: [{ text: "" }],
        });
        last = match.index + match[0].length;
      }
      if (last < para.length) {
        children.push({ text: para.slice(last) });
      }
      paragraphs.push({
        type: "paragraph",
        children: children.length > 0 ? children : [{ text: "" }],
      });
    }
    return {
      nodes: paragraphs as unknown as SlateNodes,
      blanks: generatedBlanks,
    };
  }

  // 回退：原文不含 {{...}}，但提供了 data.blanks，尝试按 answer 首次出现位置替换为 flashcard-blank 节点
  if (hintBlanks.length > 0) {
    let matchedCount = 0;
    const remaining = hintBlanks.map((b) => ({ ...b, used: false }));
    for (const para of normalized.split(/\n{2,}/)) {
      const children: SlateNode[] = [];
      let cursor = 0;
      while (cursor < para.length) {
        let earliestIdx = -1;
        let chosen: (typeof remaining)[number] | null = null;
        for (const b of remaining) {
          if (b.used || !b.answer) continue;
          const idx = para.indexOf(b.answer, cursor);
          if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
            earliestIdx = idx;
            chosen = b;
          }
        }
        if (!chosen || earliestIdx === -1) {
          children.push({ text: para.slice(cursor) });
          break;
        }
        if (earliestIdx > cursor) {
          children.push({ text: para.slice(cursor, earliestIdx) });
        }
        chosen.used = true;
        matchedCount += 1;
        children.push({
          type: "flashcard-blank",
          blankId: chosen.id,
          placeholder: chosen.placeholder,
          answer: chosen.answer,
          ...(chosen.group ? { group: chosen.group } : {}),
          ...(chosen.alternativeAnswers
            ? { alternativeAnswers: chosen.alternativeAnswers }
            : {}),
          uuid: newId(),
          children: [{ text: "" }],
        });
        cursor = earliestIdx + chosen.answer.length;
      }
      paragraphs.push({
        type: "paragraph",
        children: children.length > 0 ? children : [{ text: "" }],
      });
    }
    if (matchedCount > 0) {
      return {
        nodes: paragraphs as unknown as SlateNodes,
        blanks: hintBlanks,
      };
    }
  }

  throw new Error(
    "cloze 闪卡题干必须包含至少一个填空（推荐语法：{{c1::答案}} 或 {{答案::提示}}），或在原生 Slate 节点中提供 type='flashcard-blank' 元素。",
  );
}

async function toSlateNodes(
  plugin: PluginContext,
  value: unknown,
  fieldName: string,
): Promise<SlateNodes> {
  if (typeof value === "string") {
    if (!value.trim()) throw new Error(`参数 '${fieldName}' 不能为空`);
    const nodes = await markdownToNodes(plugin, value);
    return nodes as unknown as SlateNodes;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value as SlateNodes;
  }
  throw new Error(`参数 '${fieldName}' 必须是非空字符串或 Slate 节点数组`);
}

function normalizeClozeBlanks(rawBlanks: unknown): ClozeBlankDef[] {
  if (!Array.isArray(rawBlanks)) return [];
  return rawBlanks.map((item, idx) => {
    const b = asObj(item);
    if (typeof b.answer !== "string" || !b.answer.trim()) {
      throw new Error(`data.blanks[${idx}].answer 必须是非空字符串`);
    }
    const alt = Array.isArray(b.alternativeAnswers)
      ? b.alternativeAnswers.map((a) => String(a).trim()).filter(Boolean)
      : undefined;
    const groupNum = typeof b.group === "number" ? b.group : undefined;
    return {
      id: typeof b.id === "string" && b.id.trim() ? b.id.trim() : `blank-${idx + 1}`,
      placeholder: typeof b.placeholder === "string" ? b.placeholder : "",
      answer: b.answer,
      ...(groupNum && Number.isInteger(groupNum) && groupNum >= 1 && groupNum <= 6
        ? { group: groupNum }
        : {}),
      ...(alt && alt.length > 0 ? { alternativeAnswers: alt } : {}),
    };
  });
}

function validateFlashcardData(type: PluginFlashcardType, raw: unknown): PluginFlashcardData {
  const obj = asObj(raw);
  if (type === "single-choice" || type === "multiple-choice") {
    if (!Array.isArray(obj.options) || obj.options.length === 0) {
      throw new Error(`${type} 闪卡必须提供非空 data.options 数组`);
    }
    const options = obj.options.map((item, idx) => {
      const o = asObj(item);
      const label = typeof o.label === "string" ? o.label : "";
      if (!label.trim()) throw new Error(`data.options[${idx}].label 不能为空`);
      return {
        id: typeof o.id === "string" && o.id ? o.id : `opt-${idx + 1}`,
        label,
        isCorrect: Boolean(o.isCorrect),
        ...(typeof o.explanation === "string" ? { explanation: o.explanation } : {}),
      };
    });
    if (options.length < 2) {
      throw new Error(`${type} 闪卡至少需要 2 个非空选项`);
    }
    const correctCount = options.filter((o) => o.isCorrect).length;
    if (correctCount === 0) {
      throw new Error(`${type} 闪卡必须至少标记 1 个正确答案（isCorrect: true）`);
    }
    if (type === "single-choice" && correctCount > 1) {
      throw new Error("single-choice 闪卡只能标记 1 个正确答案（多选请使用 multiple-choice）");
    }
    return {
      ...obj,
      options,
    } as PluginFlashcardData;
  }

  if (type === "cloze") {
    const blanks = normalizeClozeBlanks(obj.blanks);
    return {
      ...obj,
      ...(blanks.length > 0 ? { blanks } : {}),
    } as unknown as PluginFlashcardData;
  }

  if (type === "boolean") {
    if (typeof obj.booleanAnswer !== "boolean") {
      throw new Error("boolean 闪卡必须提供布尔值 data.booleanAnswer");
    }
    return obj as unknown as PluginFlashcardData;
  }

  // qa
  if (typeof obj.answer !== "string" || !obj.answer.trim()) {
    throw new Error("qa 闪卡必须提供非空字符串 data.answer");
  }
  return obj as unknown as PluginFlashcardData;
}

async function buildFlashcardDraft(
  plugin: PluginContext,
  raw: ActionParams,
): Promise<PluginFlashcardDraft> {
  const type = reqEnum(raw, "type", FLASHCARD_TYPES);
  let data = validateFlashcardData(type, raw.data);
  let prompt: SlateNodes;

  if (type === "cloze") {
    const hintBlanks = Array.isArray(data.blanks) ? (data.blanks as ClozeBlankDef[]) : [];
    if (typeof raw.prompt === "string") {
      const parsed = parseClozePromptFromString(raw.prompt, hintBlanks);
      prompt = parsed.nodes;
      data = { ...data, blanks: parsed.blanks };
    } else if (Array.isArray(raw.prompt) && raw.prompt.length > 0) {
      if (!hasFlashcardBlankNode(raw.prompt)) {
        throw new Error(
          "cloze 闪卡的 Slate prompt 节点数组中必须至少包含一个 type='flashcard-blank' 节点。",
        );
      }
      prompt = raw.prompt as SlateNodes;
    } else {
      throw new Error("参数 'prompt' 必须是非空字符串或 Slate 节点数组");
    }
  } else {
    prompt = await toSlateNodes(plugin, raw.prompt, "prompt");
  }

  const detail =
    raw.detail !== undefined ? await toSlateNodes(plugin, raw.detail, "detail") : undefined;
  const tags = optTags(raw);
  const difficulty = optEnumOrUndefined(raw, "difficulty", FLASHCARD_DIFFICULTIES);

  return {
    type,
    prompt,
    ...(detail ? { detail } : {}),
    data,
    ...(tags ? { tags } : {}),
    ...(difficulty ? { difficulty } : {}),
    ...(Array.isArray(raw.references)
      ? { references: raw.references as PluginFlashcardDraft["references"] }
      : {}),
  };
}

export const flashcardActions: Record<string, ActionHandler> = {
  async list_flashcard_decks({ plugin }) {
    await assertPermissionsGranted(plugin, ["flashcards:read"]);
    const decks = await plugin.flashcards.listDecks();
    return { items: decks, count: decks.length } as unknown as JsonValue;
  },

  async create_flashcard_deck({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:write"]);
    const name = reqStr(params, "name").trim();
    const description = optStr(params, "description");
    const emoji = optStr(params, "emoji");
    assertNotAborted(signal, "创建闪卡卡组");
    const deck = await plugin.flashcards.createDeck({ name, description, emoji });
    return deck as unknown as JsonValue;
  },

  async create_flashcard({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:write"]);
    const deckId = reqNum(params, "deckId");
    const draft = await buildFlashcardDraft(plugin, params);
    assertNotAborted(signal, "创建闪卡");
    const created = await plugin.flashcards.createCard({ deckId, ...draft });
    return created as unknown as JsonValue;
  },

  async create_flashcards({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:write"]);
    const deckId = reqNum(params, "deckId");
    const rawCards = Array.isArray(params.cards) ? params.cards : [];
    if (rawCards.length === 0) throw new Error("cards 不能为空");
    if (rawCards.length > 100) throw new Error("单次最多批量创建 100 张闪卡");

    const cards: unknown[] = [];
    const failed: Array<{ index: number; message: string }> = [];

    for (let i = 0; i < rawCards.length; i += 1) {
      assertNotAborted(signal, `创建第 ${i + 1} 张闪卡`);
      try {
        const draft = await buildFlashcardDraft(plugin, asObj(rawCards[i]));
        const card = await plugin.flashcards.createCard({ deckId, ...draft });
        cards.push(card);
      } catch (err) {
        failed.push({ index: i, message: err instanceof Error ? err.message : String(err) });
      }
    }

    return {
      deckId,
      createdCount: cards.length,
      failedCount: failed.length,
      cards,
      failed,
    } as unknown as JsonValue;
  },

  async list_flashcards({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:readCards"]);
    const deckId = params.deckId !== undefined ? reqNum(params, "deckId") : undefined;
    let statuses: PluginFlashcardStatus[] | undefined;
    if (params.statuses !== undefined) {
      if (!Array.isArray(params.statuses)) {
        throw new Error("参数 'statuses' 必须是数组");
      }
      statuses = params.statuses.map((s) => {
        if (typeof s !== "string" || !FLASHCARD_STATUSES.includes(s as PluginFlashcardStatus)) {
          throw new Error(
            `非法闪卡状态：${String(s)}。允许值：${FLASHCARD_STATUSES.join("、")}`,
          );
        }
        return s as PluginFlashcardStatus;
      });
    }
    const items = await plugin.flashcards.listCards({
      ...(deckId !== undefined ? { deckId } : {}),
      ...(statuses ? { statuses } : {}),
      ...(optStr(params, "tag") ? { tag: optStr(params, "tag") } : {}),
      ...(optStr(params, "search") ? { search: optStr(params, "search") } : {}),
      ...(optInt(params, "limit", 1, 200) !== undefined
        ? { limit: optInt(params, "limit", 1, 200) }
        : {}),
    });
    return { items, count: items.length } as unknown as JsonValue;
  },

  async get_flashcard({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:readCards"]);
    const cardId = reqNum(params, "cardId");
    const card = await plugin.flashcards.getCard(cardId);
    if (!card) throw new Error(`未找到闪卡：${cardId}`);
    return card as unknown as JsonValue;
  },

  async get_flashcard_review_queue({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:readCards"]);
    const deckId = params.deckId !== undefined ? reqNum(params, "deckId") : undefined;
    const limit = optInt(params, "limit", 1, 200);
    const items = await plugin.flashcards.getReviewQueue({
      ...(deckId !== undefined ? { deckId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return { items, count: items.length } as unknown as JsonValue;
  },

  async preview_flashcard_review({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:review"]);
    const cardId = reqNum(params, "cardId");
    const preview = await plugin.flashcards.previewReview(cardId);
    return { cardId, preview } as unknown as JsonValue;
  },

  async submit_flashcard_review({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:review"]);
    const cardId = reqNum(params, "cardId");
    const rating = reqEnum(params, "rating", FLASHCARD_RATINGS);
    const expectedRevision = optRevision(params, "expectedRevision");
    assertNotAborted(signal, "提交闪卡复习评分");
    const result = await plugin.flashcards.submitReview({
      cardId,
      rating,
      ...(expectedRevision ? { expectedRevision } : {}),
    });
    return result as unknown as JsonValue;
  },

  async undo_flashcard_review({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:review"]);
    const undoToken = reqStr(params, "undoToken");
    assertNotAborted(signal, "撤销闪卡复习评分");
    const result = await plugin.flashcards.undoReview(undoToken);
    return result as unknown as JsonValue;
  },
};
