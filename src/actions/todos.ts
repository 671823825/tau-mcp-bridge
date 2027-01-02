import type {
  JsonValue,
  PluginTodoInput,
  PluginTodoListInput,
  PluginTodoListPatch,
  PluginTodoPatch,
  PluginTodoPriority,
  PluginTodoReminder,
} from "@tau/plugins";
import type { ActionHandler } from "../lib/types";
import {
  assertNotAborted,
  assertPermissionsGranted,
  optBool,
  optDirectoryColor,
  optEnum,
  optEnumOrUndefined,
  optLimit,
  optNullableStr,
  optNum,
  optRevision,
  optStr,
  optStrAllowEmpty,
  optTags,
  reqBool,
  reqId,
  reqStr,
} from "../lib/validation";

const TODO_VIEWS = ["tasks", "occurrences"] as const;
const TODO_SOURCES = ["all", "todo", "document"] as const;
const TODO_PRIORITIES: readonly PluginTodoPriority[] = ["none", "low", "medium", "high"];

function optTodoReminders(params: Record<string, unknown>): PluginTodoReminder[] | undefined {
  const v = params.reminders;
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error("参数 'reminders' 必须是数组");
  return v.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`reminders[${idx}] 必须是对象`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.offsetMs === "number") return { offsetMs: o.offsetMs };
    if (typeof o.at === "string" && o.at) return { at: o.at };
    throw new Error(`reminders[${idx}] 必须包含 offsetMs 或 at`);
  });
}

export const todoActions: Record<string, ActionHandler> = {
  async list_todo_lists({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["todos:read"]);
    const archived = optBool(params, "archived");
    const page = await plugin.data.todoLists.query({
      ...(archived !== undefined ? { archived } : {}),
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50, 100),
    });
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },

  async create_todo_list({ plugin, signal, requestId }, params) {
    await assertPermissionsGranted(plugin, ["todos:write"]);
    const title = reqStr(params, "title").trim();
    const color = optDirectoryColor(params, "color", true);
    const input = {
      title,
      ...(color !== undefined ? { color } : {}),
    } as PluginTodoListInput;
    assertNotAborted(signal, "创建待办清单");
    const created = await plugin.data.todoLists.create(
      input,
      requestId ? { requestId } : undefined,
    );
    return created as unknown as JsonValue;
  },

  async update_todo_list({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const color = optDirectoryColor(params, "color", true);
    const expectedRevision = optRevision(params, "expectedRevision");
    if (params.archived !== undefined) {
      throw new Error("Tau 0.79.4 插件 API 不支持修改待办清单 archived 字段；仅允许 title / color。");
    }
    const patch = {
      ...(title !== undefined ? { title } : {}),
      ...(color !== undefined ? { color } : {}),
    } as PluginTodoListPatch;
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供一个要更新的清单字段（title/color）");
    }
    const existing = await plugin.data.todoLists.get(id);
    if (!existing) throw new Error(`未找到待办清单：${id}`);
    assertNotAborted(signal, "更新待办清单");
    const updated = await plugin.data.todoLists.update(id, patch, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return updated as unknown as JsonValue;
  },

  async list_todos({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["todos:read"]);
    const view = optEnum(params, "view", TODO_VIEWS, "tasks");
    const source = optEnum(params, "source", TODO_SOURCES, "all");
    const completed = optBool(params, "completed");
    const archived = optBool(params, "archived");
    const start = optStr(params, "start");
    const end = optStr(params, "end");
    if (view === "occurrences" && (!start || !end)) {
      throw new Error("occurrences 视图查询必须提供 start 和 end（YYYY-MM-DD）");
    }
    const page = await plugin.data.todos.query({
      view,
      source,
      ...(completed !== undefined ? { completed } : {}),
      ...(archived !== undefined ? { archived } : {}),
      ...(optStr(params, "listId") ? { listId: optStr(params, "listId") } : {}),
      ...(optStr(params, "parentId") ? { parentId: optStr(params, "parentId") } : {}),
      ...(optStr(params, "keyword") ? { keyword: optStr(params, "keyword") } : {}),
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50, 100),
    });
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },

  async get_todo({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["todos:read"]);
    const id = reqId(params);
    const todo = await plugin.data.todos.get(id);
    if (!todo) throw new Error(`未找到待办：${id}`);
    return todo as unknown as JsonValue;
  },

  async create_todo({ plugin, signal, requestId }, params) {
    await assertPermissionsGranted(plugin, ["todos:write"]);
    const title = reqStr(params, "title").trim();
    const priority = optEnumOrUndefined(params, "priority", TODO_PRIORITIES);
    const tags = optTags(params);
    const startAt = optNullableStr(params, "startAt");
    const dueAt = optNullableStr(params, "dueAt");
    const parentId = optNullableStr(params, "parentId");
    const listId = optStr(params, "listId");
    const reminders = optTodoReminders(params);
    const descriptionRaw = optStrAllowEmpty(params, "description");
    const description = descriptionRaw !== undefined ? { markdown: descriptionRaw } : undefined;
    let recurrence: PluginTodoInput["recurrence"] | undefined;
    if (params.recurrence !== undefined) {
      if (!params.recurrence || typeof params.recurrence !== "object" || Array.isArray(params.recurrence)) {
        throw new Error("参数 'recurrence' 必须为重复规则对象");
      }
      recurrence = params.recurrence as PluginTodoInput["recurrence"];
    }

    const input: PluginTodoInput = {
      title,
      ...(priority !== undefined ? { priority } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(startAt !== undefined ? { startAt } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(listId ? { listId } : {}),
      ...(reminders ? { reminders } : {}),
      ...(description ? { description } : {}),
      ...(recurrence ? { recurrence } : {}),
    };
    assertNotAborted(signal, "创建待办");
    const created = await plugin.data.todos.create(
      input,
      requestId ? { requestId } : undefined,
    );
    return created as unknown as JsonValue;
  },

  async update_todo({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const priority = optEnumOrUndefined(params, "priority", TODO_PRIORITIES);
    const tags = optTags(params);
    const startAt = optNullableStr(params, "startAt");
    const dueAt = optNullableStr(params, "dueAt");
    const parentId = optNullableStr(params, "parentId");
    const listId = optStr(params, "listId");
    const title = optStr(params, "title");
    const reminders = optTodoReminders(params);

    const patch: PluginTodoPatch = {
      ...(title !== undefined ? { title } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(startAt !== undefined ? { startAt } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(listId !== undefined ? { listId } : {}),
      ...(reminders !== undefined ? { reminders } : {}),
    };
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供一个要更新的待办字段");
    }
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办：${id}`);
    assertNotAborted(signal, "更新待办");
    const updated = await plugin.data.todos.update(id, patch, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return updated as unknown as JsonValue;
  },

  async set_todo_completed({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const completed = reqBool(params, "completed");
    const completedAt = optNum(params, "completedAt");
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办：${id}`);
    assertNotAborted(signal, "切换待办完成状态");
    const updated = await plugin.data.todos.setCompleted(id, completed, {
      expectedRevision: expectedRevision ?? existing.revision,
      ...(completedAt !== undefined ? { completedAt } : {}),
    });
    return updated as unknown as JsonValue;
  },

  async delete_todo({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办：${id}`);
    assertNotAborted(signal, "删除待办");
    await plugin.data.todos.delete(id, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return { ok: true, id, deleted: "todo" } as JsonValue;
  },

  async set_todo_recurrence({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const effectiveFrom = reqStr(params, "effectiveFrom");
    if (
      params.rule !== null &&
      (!params.rule || typeof params.rule !== "object" || Array.isArray(params.rule))
    ) {
      throw new Error("参数 'rule' 必填，必须为重复规则对象或 null（传 null 表示清除重复规则）");
    }
    const rule = params.rule;
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办：${id}`);
    assertNotAborted(signal, "设置待办重复规则");
    const updated = await plugin.data.todos.setRecurrence(
      id,
      {
        effectiveFrom,
        rule: rule as Parameters<typeof plugin.data.todos.setRecurrence>[1]["rule"],
      },
      { expectedRevision: expectedRevision ?? existing.revision },
    );
    return updated as unknown as JsonValue;
  },

  async set_todo_occurrence_state({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const completed = optBool(params, "completed");
    const skipped = optBool(params, "skipped");
    const scheduledAt = optNullableStr(params, "scheduledAt");
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办实例：${id}`);
    assertNotAborted(signal, "更新待办周期实例");
    const updated = await plugin.data.todos.setOccurrenceState(
      id,
      {
        ...(completed !== undefined ? { completed } : {}),
        ...(skipped !== undefined ? { skipped } : {}),
        ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      },
      { expectedRevision: expectedRevision ?? existing.revision },
    );
    return updated as unknown as JsonValue;
  },

  async ensure_todo_description({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["todos:read", "todos:write"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.todos.get(id);
    if (!existing) throw new Error(`未找到待办：${id}`);
    assertNotAborted(signal, "初始化待办描述");
    const updated = await plugin.data.todos.ensureDescription(id, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return updated as unknown as JsonValue;
  },
};
