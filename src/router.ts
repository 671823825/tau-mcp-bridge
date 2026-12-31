import { type JsonValue, type PluginContext } from "@tau/plugins";
import { calendarActions } from "./actions/calendar";
import { contentActions } from "./actions/content";
import { flashcardActions } from "./actions/flashcards";
import { noteActions } from "./actions/notes";
import { readonlyActions } from "./actions/readonly";
import { getTableIpcInvoker, tableActions } from "./actions/tables";
import { todoActions } from "./actions/todos";
import type { ActionExecutionContext, ActionHandler } from "./lib/types";
import { asObj } from "./lib/validation";

const ACTION_MAP: Record<string, ActionHandler> = {
  ...noteActions,
  ...contentActions,
  ...flashcardActions,
  ...calendarActions,
  ...todoActions,
  ...readonlyActions,
  ...tableActions,
};

export interface RouterDeps {
  pluginVersion: string;
  queryAllPermissions?: (context: PluginContext) => Promise<Record<string, string>>;
}

export function getRegisteredActions(): string[] {
  return ["ping", ...Object.keys(ACTION_MAP)];
}

export async function handleBridgeAction(
  ctx: ActionExecutionContext,
  action: string,
  rawParams: unknown,
  deps: RouterDeps,
): Promise<JsonValue> {
  const params = asObj(rawParams);

  if (action === "ping") {
    const perms = deps.queryAllPermissions ? await deps.queryAllPermissions(ctx.plugin) : {};
    const status = await ctx.plugin.backend.call("bridge.status", null).catch(() => null);
    const ungranted = Object.entries(perms)
      .filter(([, st]) => st !== "granted")
      .map(([k]) => k);
    return {
      connected: true,
      pluginId: ctx.plugin.pluginId,
      pluginVersion: deps.pluginVersion,
      workspaceId: ctx.plugin.workspaceId,
      allPermissionsGranted: ungranted.length === 0,
      permissions: perms,
      backend: status,
      dataTableChannel: Boolean(getTableIpcInvoker()),
      actions: getRegisteredActions(),
    } as unknown as JsonValue;
  }

  const handler = ACTION_MAP[action];
  if (!handler) {
    throw new Error(`不支持的桥接操作：${action}`);
  }
  return await handler(ctx, params);
}
