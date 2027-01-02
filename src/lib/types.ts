import type { JsonValue, PluginContext, PluginPermission } from "@tau/plugins";
import type { FrontendExecutionRegistry } from "./idempotency";

export type ActionParams = Record<string, unknown>;

export interface ActionResumeState {
  createdCount?: number;
  createdIndices?: number[];
  cards?: JsonValue[];
}

export interface ActionExecutionContext {
  plugin: PluginContext;
  signal: AbortSignal;
  requestId?: string;
  registry?: FrontendExecutionRegistry;
  resumeState?: ActionResumeState;
}

/**
 * 表示多步写操作中已有部分状态提交成功，后续步骤失败或被中断。
 * - resumable=true：允许调用方使用相同 requestId 与相同参数继续补建剩余项（如批量制卡断点续建，绝不重复创建已成功项）。
 * - resumable=false：已产生不可自动回滚的部分提交（如元数据已写但正文失败且回滚失败），禁止盲目重放，需先重新读取核实状态。
 */
export class PartialCommitError extends Error {
  readonly code = "PARTIAL_COMMIT";
  readonly partialResult: JsonValue;
  readonly resumable: boolean;

  constructor(
    message: string,
    partialResult: JsonValue,
    options?: { resumable?: boolean },
  ) {
    super(message);
    this.name = "PartialCommitError";
    this.partialResult = partialResult;
    this.resumable = Boolean(options?.resumable);
  }
}

export function isPartialCommitError(err: unknown): err is PartialCommitError {
  return (
    err instanceof PartialCommitError ||
    (err instanceof Error &&
      err.name === "PartialCommitError" &&
      (err as { code?: unknown }).code === "PARTIAL_COMMIT" &&
      "partialResult" in err)
  );
}

export interface PermissionGroup {
  id: string;
  label: string;
  description: string;
  permissions: readonly PluginPermission[];
}

export const PERMISSION_GROUPS: readonly PermissionGroup[] = [
  {
    id: "notes",
    label: "笔记、项目与文档",
    description: "文章、卡片、项目与项目文档的查询、新建、编辑、移动与删除。",
    permissions: [
      "articles:read",
      "articles:write",
      "articles:delete",
      "cards:read",
      "cards:write",
      "cards:delete",
      "projects:read",
      "projects:write",
      "projects:delete",
      "documents:read",
      "documents:write",
      "documents:delete",
    ],
  },
  {
    id: "whiteboards",
    label: "白板",
    description: "白板元信息的读取、新建、编辑与删除。",
    permissions: ["whiteboards:read", "whiteboards:write", "whiteboards:delete"],
  },
  {
    id: "flashcards",
    label: "原生闪卡",
    description: "卡组查询/创建与单张/批量制作原生闪卡（读卡与复习权限待 Tau 插件中心开放后恢复）。",
    permissions: ["flashcards:read", "flashcards:write"],
  },
  {
    id: "schedule",
    label: "日历与待办",
    description: "日历目录与日程、待办清单与待办条目的读写、完成态切换与删除。",
    permissions: [
      "calendar:read",
      "calendar:write",
      "calendar:delete",
      "todos:read",
      "todos:write",
      "todos:delete",
    ],
  },
  {
    id: "readonly",
    label: "只读资料与对话",
    description: "Notebook 与资料清单、划线/剪藏材料、AI 对话列表（不含消息正文）。",
    permissions: ["notebooks:read", "materials:read", "chats:read"],
  },
];

export const ALL_REQUIRED_PERMISSIONS: readonly PluginPermission[] = PERMISSION_GROUPS.flatMap(
  (g) => g.permissions,
);

export type ActionHandler = (
  ctx: ActionExecutionContext,
  params: ActionParams,
) => Promise<JsonValue>;
