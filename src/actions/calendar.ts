import type {
  JsonValue,
  PluginCalendarDirectoryInput,
  PluginCalendarDirectoryPatch,
  PluginCalendarInput,
  PluginCalendarPatch,
  PluginCalendarRecurrenceRule,
  PluginCalendarRecurrenceScope,
  PluginReminder,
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
  optRevision,
  optStr,
  optStrAllowEmpty,
  optStrArray,
  reqBool,
  reqId,
  reqStr,
} from "../lib/validation";

const CALENDAR_VIEWS = ["display", "stored"] as const;
const RECURRENCE_SCOPES: readonly PluginCalendarRecurrenceScope[] = ["this", "following", "all"];

function optReminders(params: Record<string, unknown>): PluginReminder[] | undefined {
  const v = params.reminders;
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error("参数 'reminders' 必须是数组");
  return v.map((item, idx) => {
    if (!item || typeof item !== "object" || typeof (item as { offsetMs?: unknown }).offsetMs !== "number") {
      throw new Error(`reminders[${idx}] 必须包含数字字段 offsetMs`);
    }
    return { offsetMs: (item as { offsetMs: number }).offsetMs };
  });
}

export const calendarActions: Record<string, ActionHandler> = {
  async list_calendars({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read"]);
    const archived = optBool(params, "archived");
    const page = await plugin.data.calendars.query({
      ...(archived !== undefined ? { archived } : {}),
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50, 100),
    });
    return {
      items: page.items,
      cursor: page.cursor ?? null,
      capabilities: {
        supportsLocations: Boolean(plugin.data.calendar.supportsLocations),
        supportsTimeZones: Boolean(plugin.data.calendar.supportsTimeZones),
        supportsRecurrence: Boolean(plugin.data.calendar.supportsRecurrence),
      },
    } as unknown as JsonValue;
  },

  async create_calendar({ plugin, signal, requestId }, params) {
    await assertPermissionsGranted(plugin, ["calendar:write"]);
    const title = reqStr(params, "title").trim();
    const color = optDirectoryColor(params, "color", false);
    const input = {
      title,
      ...(color !== undefined ? { color } : {}),
    } as PluginCalendarDirectoryInput;
    assertNotAborted(signal, "创建日历");
    const created = await plugin.data.calendars.create(
      input,
      requestId ? { requestId } : undefined,
    );
    return created as unknown as JsonValue;
  },

  async update_calendar({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read", "calendar:write"]);
    const id = reqId(params);
    const title = optStr(params, "title");
    const color = optDirectoryColor(params, "color", false);
    const visible = optBool(params, "visible");
    if (params.archived !== undefined) {
      throw new Error("Tau 0.79.4 插件 API 不支持修改日历 archived 字段；仅允许 title / color / visible。");
    }
    const patch = {
      ...(title !== undefined ? { title } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(visible !== undefined ? { visible } : {}),
    } as PluginCalendarDirectoryPatch;
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供一个要更新的日历字段（title/color/visible）");
    }
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.calendars.get(id);
    if (!existing) throw new Error(`未找到日历：${id}`);
    assertNotAborted(signal, "更新日历");
    const updated = await plugin.data.calendars.update(id, patch, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return updated as unknown as JsonValue;
  },

  async list_calendar_events({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read"]);
    const view = optEnum(params, "view", CALENDAR_VIEWS, "display");
    const start = optStr(params, "start");
    const end = optStr(params, "end");
    if (view === "display" && (!start || !end)) {
      throw new Error("display 视图查询必须提供 start 和 end（YYYY-MM-DD 或带时区 ISO 时间）");
    }
    const page = await plugin.data.calendar.query({
      view,
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      ...(optStrArray(params, "calendarIds")
        ? { calendarIds: optStrArray(params, "calendarIds") }
        : {}),
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50, 100),
    });
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },

  async get_calendar_event({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read"]);
    const id = reqId(params);
    const ev = await plugin.data.calendar.get(id);
    if (!ev) throw new Error(`未找到日程：${id}`);
    return ev as unknown as JsonValue;
  },

  async create_calendar_event({ plugin, signal, requestId }, params) {
    await assertPermissionsGranted(plugin, ["calendar:write"]);
    const title = reqStr(params, "title").trim();
    const start = reqStr(params, "start").trim();
    const end = reqStr(params, "end").trim();
    const allDay = reqBool(params, "allDay");
    const calendarId = optStr(params, "calendarId");
    const location = optNullableStr(params, "location");
    const startTimeZone = optStr(params, "startTimeZone");
    const endTimeZone = optStr(params, "endTimeZone");
    const reminders = optReminders(params);
    const notesRaw = optStrAllowEmpty(params, "notes");
    const notes = notesRaw !== undefined ? { markdown: notesRaw } : undefined;
    let recurrence: PluginCalendarRecurrenceRule | null | undefined;
    if (params.recurrence !== undefined) {
      if (
        params.recurrence !== null &&
        (typeof params.recurrence !== "object" || Array.isArray(params.recurrence))
      ) {
        throw new Error("参数 'recurrence' 必须为重复规则对象或 null");
      }
      recurrence = params.recurrence as PluginCalendarRecurrenceRule | null;
    }

    const input: PluginCalendarInput = {
      title,
      start,
      end,
      allDay,
      ...(calendarId ? { calendarId } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(startTimeZone ? { startTimeZone } : {}),
      ...(endTimeZone ? { endTimeZone } : {}),
      ...(reminders ? { reminders } : {}),
      ...(notes ? { notes } : {}),
      ...(recurrence !== undefined ? { recurrence } : {}),
    };

    assertNotAborted(signal, "创建日程");
    const created = await plugin.data.calendar.create(
      input,
      requestId ? { requestId } : undefined,
    );
    return created as unknown as JsonValue;
  },

  async update_calendar_event({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read", "calendar:write"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const scope = optEnumOrUndefined(params, "scope", RECURRENCE_SCOPES);
    const title = optStr(params, "title");
    const start = optStr(params, "start");
    const end = optStr(params, "end");
    const allDay = optBool(params, "allDay");
    const calendarId = optStr(params, "calendarId");
    const location = optNullableStr(params, "location");
    const startTimeZone = optStr(params, "startTimeZone");
    const endTimeZone = optStr(params, "endTimeZone");
    const reminders = optReminders(params);
    let recurrence: PluginCalendarRecurrenceRule | null | undefined;
    if (params.recurrence !== undefined) {
      if (
        params.recurrence !== null &&
        (typeof params.recurrence !== "object" || Array.isArray(params.recurrence))
      ) {
        throw new Error("参数 'recurrence' 必须为重复规则对象或 null");
      }
      recurrence = params.recurrence as PluginCalendarRecurrenceRule | null;
    }

    const patch: PluginCalendarPatch = {
      ...(title !== undefined ? { title } : {}),
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      ...(allDay !== undefined ? { allDay } : {}),
      ...(calendarId !== undefined ? { calendarId } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(startTimeZone !== undefined ? { startTimeZone } : {}),
      ...(endTimeZone !== undefined ? { endTimeZone } : {}),
      ...(reminders !== undefined ? { reminders } : {}),
      ...(recurrence !== undefined ? { recurrence } : {}),
    };
    if (Object.keys(patch).length === 0) {
      throw new Error("至少提供一个要更新的日程字段");
    }

    const existing = await plugin.data.calendar.get(id);
    if (!existing) throw new Error(`未找到日程：${id}`);
    assertNotAborted(signal, "更新日程");
    const updated = await plugin.data.calendar.update(id, patch, {
      expectedRevision: expectedRevision ?? existing.revision,
      ...(scope ? { scope } : {}),
    });
    return updated as unknown as JsonValue;
  },

  async delete_calendar_event({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read", "calendar:delete"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const scope = optEnumOrUndefined(params, "scope", RECURRENCE_SCOPES);
    const existing = await plugin.data.calendar.get(id);
    if (!existing) throw new Error(`未找到日程：${id}`);
    assertNotAborted(signal, "删除日程");
    await plugin.data.calendar.delete(id, {
      expectedRevision: expectedRevision ?? existing.revision,
      ...(scope ? { scope } : {}),
    });
    return { ok: true, id, deleted: "calendar_event" } as JsonValue;
  },

  async ensure_calendar_event_notes({ plugin, signal }, params) {
    await assertPermissionsGranted(plugin, ["calendar:read", "calendar:write"]);
    const id = reqId(params);
    const expectedRevision = optRevision(params, "expectedRevision");
    const existing = await plugin.data.calendar.get(id);
    if (!existing) throw new Error(`未找到日程：${id}`);
    assertNotAborted(signal, "初始化日程备注");
    const updated = await plugin.data.calendar.ensureNotes(id, {
      expectedRevision: expectedRevision ?? existing.revision,
    });
    return updated as unknown as JsonValue;
  },
};
