import type {
  JsonValue,
  PluginContext,
  PluginFlashcardData,
  PluginFlashcardDraft,
  PluginFlashcardType,
} from "@tau/plugins";
import { markdownToNodes, type SlateNode } from "../lib/nodes";
import { PartialCommitError, type ActionHandler, type ActionParams } from "../lib/types";
import {
  asObj,
  assertNotAborted,
  assertPermissionsGranted,
  newId,
  optEnumOrUndefined,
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

const FLASHCARD_REVIEW_UNAVAILABLE_MSG =
  "该功能依赖 flashcards:readCards / flashcards:review 权限；当前版本为兼容 Tau 插件中心线上校验已暂缓声明（卡组读写与单张/批量制卡不受影响），待插件中心升级权限白名单后将立即恢复。";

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

  async create_flashcards({ plugin, signal, requestId, registry, resumeState }, params) {
    await assertPermissionsGranted(plugin, ["flashcards:write"]);
    const deckId = reqNum(params, "deckId");
    const rawCards = Array.isArray(params.cards) ? params.cards : [];
    if (rawCards.length === 0) throw new Error("cards 不能为空");
    if (rawCards.length > 100) throw new Error("单次最多批量创建 100 张闪卡");

    const progress =
      registry && requestId
        ? registry.getOrCreateBatchProgress(requestId, "create_flashcards", params)
        : null;

    // 消除前后端状态分裂（Split-Brain）：若前端已重载但持久化后台仍保留 partial 续建进度，
    // 优先从后台下发的 resumeState 恢复已完成索引；若索引不完整则拒绝从 0 重跑防止重复建卡。
    const completedByIndex = progress?.completedByIndex ?? new Map<number, JsonValue>();
    if (resumeState && completedByIndex.size === 0) {
      const indices = Array.isArray(resumeState.createdIndices)
        ? resumeState.createdIndices.filter(
            (idx): idx is number =>
              typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < rawCards.length,
          )
        : [];
      const resumeCards = Array.isArray(resumeState.cards) ? resumeState.cards : [];
      const expectedCount =
        typeof resumeState.createdCount === "number" ? resumeState.createdCount : indices.length;

      if (indices.length > 0 && indices.length === expectedCount) {
        for (let k = 0; k < indices.length; k += 1) {
          const idx = indices[k];
          const cardVal = (resumeCards[k] ?? { index: idx, resumed: true }) as JsonValue;
          completedByIndex.set(idx, cardVal);
        }
        if (progress) progress.updatedAt = Date.now();
      } else if (expectedCount > 0) {
        throw new PartialCommitError(
          `[PARTIAL_COMMIT] 前端已重载且后台续建进度缺少完整已完成索引（已建 ${expectedCount} 张），为防止重复创建已拒绝从头执行；请在 Tau 卡组中核对后仅提交剩余卡片。`,
          {
            partialCommit: true,
            interrupted: true,
            deckId,
            totalCount: rawCards.length,
            createdCount: expectedCount,
            ...(requestId ? { requestId } : {}),
          } as unknown as JsonValue,
          { resumable: false },
        );
      }
    }

    const failed: Array<{ index: number; message: string }> = [];
    let resumedCount = 0;

    const collectCommittedSnapshot = () => {
      const sortedEntries = [...completedByIndex.entries()].sort(([a], [b]) => a - b);
      const createdIndices = sortedEntries.map(([idx]) => idx);
      const cards = sortedEntries.map(([, card]) => card);
      const remainingIndices: number[] = [];
      for (let j = 0; j < rawCards.length; j += 1) {
        if (!completedByIndex.has(j)) {
          remainingIndices.push(j);
        }
      }
      return { createdIndices, cards, remainingIndices };
    };

    const buildPartialAbortError = (stoppedAtIndex: number) => {
      const { createdIndices, cards, remainingIndices } = collectCommittedSnapshot();
      const resumable = Boolean(progress && requestId);
      const partialResult: JsonValue = {
        partialCommit: true,
        interrupted: true,
        deckId,
        totalCount: rawCards.length,
        createdCount: cards.length,
        resumedCount,
        failedCount: failed.length,
        remainingCount: remainingIndices.length,
        stoppedAtIndex,
        createdIndices,
        remainingIndices,
        cards,
        failed,
        ...(requestId ? { requestId } : {}),
      } as unknown as JsonValue;
      const hint = resumable
        ? `请使用相同的 requestId='${requestId}' 和相同参数重新调用 tau_create_flashcards 断点续建剩余 ${remainingIndices.length} 张（已创建的 ${cards.length} 张会自动跳过，不会重复创建）；切勿更换新的 requestId 整批重跑。`
        : `本次请求未提供可续建的 requestId，请核对已创建的 ${cards.length} 张闪卡后仅提交剩余未创建的卡片，切勿整批重跑。`;
      return new PartialCommitError(
        `[PARTIAL_COMMIT] 批量制卡在第 ${stoppedAtIndex + 1}/${rawCards.length} 张前中断，此前已有 ${cards.length} 张闪卡成功创建。${hint}`,
        partialResult,
        { resumable },
      );
    };

    const abortOrPartial = (index: number, fallbackErr?: unknown): never => {
      if (completedByIndex.size > 0) {
        throw buildPartialAbortError(index);
      }
      if (registry && requestId) {
        registry.clearBatchProgress(requestId);
      }
      if (fallbackErr !== undefined) {
        throw fallbackErr;
      }
      assertNotAborted(signal, `创建第 ${index + 1} 张闪卡`);
      throw new Error(`批量制卡在第 ${index + 1} 张前被取消。`);
    };

    for (let i = 0; i < rawCards.length; i += 1) {
      // 已在同 requestId 之前轮次创建成功的卡片，直接复用，绝不重复调用 createCard
      if (completedByIndex.has(i)) {
        resumedCount += 1;
        continue;
      }

      if (signal.aborted) {
        abortOrPartial(i);
      }

      try {
        const draft = await buildFlashcardDraft(plugin, asObj(rawCards[i]));
        if (signal.aborted) {
          abortOrPartial(i);
        }
        const card = (await plugin.flashcards.createCard({
          deckId,
          ...draft,
        })) as unknown as JsonValue;
        // 即使 createCard 落库瞬间收到中止信号，也先登记已创建结果，防止续建时重复创建这一张
        completedByIndex.set(i, card);
        if (progress) {
          progress.updatedAt = Date.now();
        }
      } catch (err) {
        if (err instanceof PartialCommitError) throw err;
        if (signal.aborted) {
          abortOrPartial(i, err);
        }
        const msg = err instanceof Error ? err.message : String(err);
        failed.push({ index: i, message: msg });
      }
    }

    const { cards } = collectCommittedSnapshot();
    if (registry && requestId) {
      registry.clearBatchProgress(requestId);
    }

    return {
      deckId,
      createdCount: cards.length,
      resumedCount,
      failedCount: failed.length,
      cards,
      failed,
    } as unknown as JsonValue;
  },

  async list_flashcards() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },

  async get_flashcard() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },

  async get_flashcard_review_queue() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },

  async preview_flashcard_review() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },

  async submit_flashcard_review() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },

  async undo_flashcard_review() {
    throw new Error(FLASHCARD_REVIEW_UNAVAILABLE_MSG);
  },
};
