import type { JsonValue, PluginContext, PluginPermission } from "@tau/plugins";

export type ActionParams = Record<string, unknown>;

export interface ActionExecutionContext {
  plugin: PluginContext;
  signal: AbortSignal;
  requestId?: string;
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
    description: "卡组读写、制卡、查询闪卡以及提交/撤销复习评分。",
    permissions: ["flashcards:read", "flashcards:write", "flashcards:readCards", "flashcards:review"],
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
