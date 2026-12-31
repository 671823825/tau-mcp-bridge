import type { JsonValue } from "@tau/plugins";
import type { ActionHandler } from "../lib/types";
import { assertPermissionsGranted, optBool, optLimit, optStr, reqId } from "../lib/validation";

export const readonlyActions: Record<string, ActionHandler> = {
  async list_notebooks({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["notebooks:read"]);
    const page = await plugin.data.notebooks.query({
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50),
    });
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },

  async get_notebook_resources({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["notebooks:read"]);
    const id = reqId(params);
    const resources = await plugin.data.notebooks.resources(id);
    if (resources === null) throw new Error(`未找到 Notebook：${id}`);
    return { notebookId: id, count: resources.length, items: resources } as unknown as JsonValue;
  },

  async list_materials({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["materials:read"]);
    const page = await plugin.data.materials.query({
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50),
    });
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },

  async list_chats({ plugin }, params) {
    await assertPermissionsGranted(plugin, ["chats:read"]);
    const page = await plugin.data.chats.query({
      cursor: optStr(params, "cursor"),
      limit: optLimit(params, 50),
    });
    void optBool;
    return { items: page.items, cursor: page.cursor ?? null } as unknown as JsonValue;
  },
};
