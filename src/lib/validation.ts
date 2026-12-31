import type { JsonValue, PluginContext, PluginPermission } from "@tau/plugins";
import type { ActionParams } from "./types";

export function asObj(value: unknown): ActionParams {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as ActionParams;
}

export function optStr(obj: ActionParams, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    throw new Error(`参数 '${key}' 必须为字符串`);
  }
  return v.length > 0 ? v : undefined;
}

/**
 * 修订号参数严格校验：未传入（undefined）返回 undefined；显式传入空串或非字符串立即报错，避免静默跳过并发保护。
 */
export function optRevision(obj: ActionParams, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`参数 '${key}' 必须为非空字符串`);
  }
  return v.trim();
}

export function optStrAllowEmpty(obj: ActionParams, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") {
    throw new Error(`参数 '${key}' 必须为字符串`);
  }
  return v;
}

export function optNullableStr(obj: ActionParams, key: string): string | null | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") {
    throw new Error(`参数 '${key}' 必须为字符串或 null`);
  }
  return v;
}

export function reqStr(obj: ActionParams, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`参数 '${key}' 必须为非空字符串`);
  }
  return v;
}

export function reqId(obj: ActionParams, key = "id"): string {
  const v = obj[key];
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim()) return v.trim();
  throw new Error(`参数 '${key}' 必须为非空 ID`);
}

export function optId(obj: ActionParams, key: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim()) return v.trim();
  throw new Error(`参数 '${key}' 必须为有效 ID`);
}

export function reqNum(obj: ActionParams, key: string): number {
  const raw = obj[key];
  const v = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(v)) {
    throw new Error(`参数 '${key}' 必须是有效数字`);
  }
  return v;
}

export function optNum(obj: ActionParams, key: string): number | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const v = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(v)) {
    throw new Error(`参数 '${key}' 必须是有效数字`);
  }
  return v;
}

export function optInt(
  obj: ActionParams,
  key: string,
  min?: number,
  max?: number,
): number | undefined {
  const n = optNum(obj, key);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n)) {
    throw new Error(`参数 '${key}' 必须是整数`);
  }
  if (min !== undefined && n < min) {
    throw new Error(`参数 '${key}' 不能小于 ${min}`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`参数 '${key}' 不能大于 ${max}`);
  }
  return n;
}

export function optBool(obj: ActionParams, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") {
    throw new Error(`参数 '${key}' 必须是布尔值`);
  }
  return v;
}

export function reqBool(obj: ActionParams, key: string): boolean {
  const v = obj[key];
  if (typeof v !== "boolean") {
    throw new Error(`参数 '${key}' 必须是布尔值`);
  }
  return v;
}

export function optTags(obj: ActionParams, key = "tags"): string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
    throw new Error(`参数 '${key}' 必须为字符串数组`);
  }
  return v;
}

export function optStrArray(obj: ActionParams, key: string): string[] | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
    throw new Error(`参数 '${key}' 必须为字符串数组`);
  }
  return v;
}

export function optLimit(obj: ActionParams, fallback = 20, max = 200): number {
  const v = obj.limit;
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`参数 'limit' 必须是数字`);
  }
  return Math.max(1, Math.min(max, Math.floor(v)));
}

/**
 * 严格枚举校验：未传入（undefined）时返回默认值；显式传入未知值时立即抛错，禁止静默降级。
 */
export function optEnum<T extends string>(
  obj: ActionParams,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = obj[key];
  if (v === undefined) return fallback;
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    throw new Error(
      `参数 '${key}' 非法：${JSON.stringify(v)}。允许值：${allowed.join("、")}`,
    );
  }
  return v as T;
}

export function optEnumOrUndefined<T extends string>(
  obj: ActionParams,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    throw new Error(
      `参数 '${key}' 非法：${JSON.stringify(v)}。允许值：${allowed.join("、")}`,
    );
  }
  return v as T;
}

export function reqEnum<T extends string>(
  obj: ActionParams,
  key: string,
  allowed: readonly T[],
): T {
  const v = obj[key];
  if (typeof v !== "string" || !allowed.includes(v as T)) {
    throw new Error(
      `参数 '${key}' 非法或缺失：${JSON.stringify(v)}。允许值：${allowed.join("、")}`,
    );
  }
  return v as T;
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function assertNotAborted(signal?: AbortSignal, stage = "执行"): void {
  if (signal?.aborted) {
    throw new Error(`操作已在${stage}前被取消。`);
  }
}

export async function assertPermissionsGranted(
  context: PluginContext,
  perms: readonly PluginPermission[],
): Promise<void> {
  const missing: string[] = [];
  for (const perm of perms) {
    const st = await context.permissions.query(perm);
    if (st !== "granted") {
      missing.push(`${perm}(${st})`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `缺少 Tau 数据访问授权：${missing.join(", ")}。请在 Tau 左侧边栏打开「Tau MCP 桥接」页面，点击对应分组授权或「授予全部权限」。`,
    );
  }
}

export async function collectPaged<T>(
  queryFn: (q: { cursor?: string; limit: number } & Record<string, unknown>) => Promise<{
    items: T[];
    cursor?: string;
  }>,
  baseParams: Record<string, unknown>,
  maxItems: number,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  while (out.length < maxItems) {
    const page = await queryFn({
      ...baseParams,
      cursor,
      limit: Math.min(200, maxItems - out.length),
    });
    out.push(...page.items);
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return out;
}

export const DIRECTORY_COLORS = [
  "berry-red",
  "red",
  "orange",
  "yellow",
  "olive-green",
  "green",
  "mint-green",
  "teal",
  "sky-blue",
  "light-blue",
  "blue",
  "grape-purple",
  "violet",
  "light-orange",
  "charcoal",
  "gray",
  "gray-brown",
] as const;

export function optDirectoryColor(
  obj: ActionParams,
  key: string,
  allowNull = false,
): (typeof DIRECTORY_COLORS)[number] | null | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (v === null) {
    if (allowNull) return null;
    throw new Error(`参数 '${key}' 不能为 null；允许色板值：${DIRECTORY_COLORS.join("、")}`);
  }
  if (typeof v !== "string" || !DIRECTORY_COLORS.includes(v as (typeof DIRECTORY_COLORS)[number])) {
    throw new Error(
      `参数 '${key}' 不属于宿主色板：${JSON.stringify(v)}。允许值：${DIRECTORY_COLORS.join("、")}`,
    );
  }
  return v as (typeof DIRECTORY_COLORS)[number];
}

export function extractContentRevision(obj: ActionParams): string | undefined {
  const a = optRevision(obj, "contentRevision");
  if (a !== undefined) return a;
  return optRevision(obj, "expectedContentRevision");
}

export function toJson(value: unknown): JsonValue {
  return value as JsonValue;
}
