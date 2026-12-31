import type { JsonValue } from "@tau/plugins";
import type { ActionHandler } from "../lib/types";
import {
  asObj,
  assertNotAborted,
  cloneJson,
  collectPaged,
  newId,
  optNum,
  optStr,
  reqNum,
  reqStr,
} from "../lib/validation";

/** 与 Tau 主进程 database-item.ts 的 INITIAL_COLUMN_TYPES 严格一致 */
export const TABLE_IMPORT_TYPES = new Set([
  "text",
  "number",
  "select",
  "multiSelect",
  "date",
  "checkbox",
  "link",
  "star",
]);

/** 扩展列通过 data-table:apply-changes 追加，覆盖 Tau 桌面端全部 13 种可写列 */
export const TABLE_ADD_TYPES = new Set([
  ...TABLE_IMPORT_TYPES,
  "content-link",
  "relation",
  "image",
  "progress",
  "attachment",
]);

const CONTENT_LINK_KINDS = new Set([
  "card",
  "article",
  "project_item",
  "white_board",
  "pdf",
  "diary-moment",
]);
const OPTION_COLORS = ["blue", "green", "orange", "purple", "red", "yellow", "pink", "gray", "teal"];

export type IpcInvoker = (channel: string, ...args: unknown[]) => Promise<unknown>;

export interface TableColumnDef {
  id: string;
  title: string;
  type: string;
  width?: number;
  isPrimary?: boolean;
  config?: Record<string, unknown>;
}

interface TableRowDef {
  id: string;
  detailContentId?: number;
  [columnId: string]: unknown;
}

interface TableDetail {
  table: {
    id: number;
    columns?: TableColumnDef[];
    rows?: TableRowDef[];
    activeViewId?: number | null;
    query?: {
      definition: { language: string; code: string };
      revision: unknown;
    } | null;
  } | null;
  views?: Array<{
    id: number;
    name: string;
    type: string;
    order: number;
    config?: Record<string, unknown>;
  }>;
}

export function getTableIpcInvoker(): IpcInvoker | null {
  const win = typeof window !== "undefined" ? window : undefined;
  const electron = win
    ? (win as unknown as { electron?: { invoke?: IpcInvoker } }).electron
    : undefined;
  if (!electron || typeof electron.invoke !== "function") return null;
  return electron.invoke.bind(electron);
}

function defaultInvoker(): IpcInvoker {
  const invoker = getTableIpcInvoker();
  if (!invoker) {
    throw new Error("当前环境无法访问 Tau 本机数据通道（window.electron.invoke 不可用）");
  }
  return invoker;
}

function uniqueTitles(columns: TableColumnDef[]): string[] {
  const count = new Map<string, number>();
  return columns.map((c) => {
    const base = c.title || "未命名";
    const n = (count.get(base) || 0) + 1;
    count.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  });
}

function columnConfigFor(column: TableColumnDef) {
  if (column.type === "select" || column.type === "multiSelect") {
    const rawOpts = column.config?.options;
    const options = Array.isArray(rawOpts) ? rawOpts : [];
    return {
      options: options.map((o) => {
        const opt = asObj(o);
        return { id: opt.id, name: opt.name, color: opt.color };
      }),
    };
  }
  return column.config || null;
}

interface ConvertState {
  columnsChanged: boolean;
  createdOptions: Array<{ column: string; name: string; color: string }>;
}

function resolveOption(column: TableColumnDef, value: unknown, state: ConvertState): string {
  let target = value;
  if (
    target &&
    typeof target === "object" &&
    !Array.isArray(target) &&
    typeof (target as { name?: unknown }).name === "string"
  ) {
    target = (target as { name: string }).name;
  }
  const text = String(target);
  if (!column.config || typeof column.config !== "object") column.config = {};
  if (!Array.isArray(column.config.options)) column.config.options = [];
  const options = column.config.options as Array<{ id: string; name: string; color: string }>;
  const found = options.find((o) => o.id === text || o.name === text);
  if (found) return found.id;
  const created = {
    id: newId(),
    name: text,
    color: OPTION_COLORS[options.length % OPTION_COLORS.length],
  };
  options.push(created);
  state.columnsChanged = true;
  state.createdOptions.push({ column: column.title, name: text, color: created.color });
  return created.id;
}

/**
 * 严格规范化单元格值：
 * - image：兼容单条 URL 字符串 / {url, alt?, id?} / 数组，自动补齐唯一 id（防止 Tau 渲染器 key 冲突和删除错乱），剔除空 url。
 * - progress：兼容数字 n（-> { current: max(0, n), target: 100 }）或 { current, target } 对象。
 * - attachment：兼容对象或数组，规范为 [{ id, fileName, filePath, isLocal, size? }]。
 */
export function convertCell(column: TableColumnDef, value: unknown, state: ConvertState): unknown {
  if (value === null || value === undefined) return null;
  switch (column.type) {
    case "text":
    case "link":
      return String(value);
    case "number": {
      if (value === "") return null;
      const n = Number(value);
      if (!Number.isFinite(n)) {
        throw new Error(`列「${column.title}」是数字列，无法写入：${JSON.stringify(value)}`);
      }
      return n;
    }
    case "star": {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`列「${column.title}」是评分列，需要数字`);
      return n;
    }
    case "checkbox":
      if (typeof value === "boolean") return value;
      return value === "true" || value === 1 || value === "1";
    case "date": {
      if (typeof value === "number" && Number.isFinite(value)) return value;
      const s = String(value).trim();
      if (!s) return null;
      const ms = Date.parse(s.length <= 10 ? `${s}T00:00:00` : s);
      if (Number.isNaN(ms)) {
        throw new Error(
          `列「${column.title}」是日期列，无法识别：${JSON.stringify(value)}（请写 YYYY-MM-DD 或毫秒时间戳）`,
        );
      }
      return ms;
    }
    case "select":
      return resolveOption(column, value, state);
    case "multiSelect": {
      const arr = Array.isArray(value) ? value : [value];
      return arr
        .filter((v) => v !== null && v !== undefined && v !== "")
        .map((v) => resolveOption(column, v, state));
    }
    case "content-link": {
      const rawItems = Array.isArray(value)
        ? value
        : typeof value === "object"
          ? [value]
          : null;
      if (!rawItems) {
        throw new Error(`列「${column.title}」是内容链接列，需要 [{kind,id,title?}] 数组`);
      }
      return rawItems.map((item, idx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error(`列「${column.title}」内容链接第 ${idx} 项必须是对象`);
        }
        const o = item as Record<string, unknown>;
        const kind = typeof o.kind === "string" ? o.kind.trim() : "";
        if (!CONTENT_LINK_KINDS.has(kind)) {
          throw new Error(
            `列「${column.title}」内容链接 kind 非法：${JSON.stringify(o.kind)}；允许：${[...CONTENT_LINK_KINDS].join(", ")}`,
          );
        }
        const numId = typeof o.id === "number" ? o.id : Number(o.id);
        if (!Number.isSafeInteger(numId) || numId <= 0) {
          throw new Error(
            `列「${column.title}」内容链接 id 必须是正整数，收到：${JSON.stringify(o.id)}`,
          );
        }
        const title = typeof o.title === "string" && o.title.trim() ? o.title.trim() : undefined;
        return title ? { kind, id: numId, title } : { kind, id: numId };
      });
    }
    case "relation": {
      const arr = Array.isArray(value) ? value : [value];
      return arr
        .filter((v) => v !== null && v !== undefined && v !== "")
        .map((v) => String(v));
    }
    case "image": {
      const rawItems = Array.isArray(value) ? value : [value];
      const out: Array<{ id: string; url: string; alt?: string }> = [];
      for (const item of rawItems) {
        if (item === null || item === undefined || item === "") continue;
        if (typeof item === "string") {
          const url = item.trim();
          if (!url) continue;
          out.push({ id: newId(), url });
          continue;
        }
        if (typeof item === "object" && !Array.isArray(item)) {
          const o = item as Record<string, unknown>;
          const url = typeof o.url === "string" ? o.url.trim() : "";
          if (!url) continue;
          const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : newId();
          const alt = typeof o.alt === "string" && o.alt.trim() ? o.alt.trim() : undefined;
          out.push(alt ? { id, url, alt } : { id, url });
          continue;
        }
        throw new Error(
          `列「${column.title}」是图片列，需要 URL 字符串、{url, alt?} 或其数组，收到：${JSON.stringify(value)}`,
        );
      }
      return out;
    }
    case "progress": {
      if (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) {
        const n = Number(value);
        if (!Number.isFinite(n)) {
          throw new Error(`列「${column.title}」是进度列，无法识别：${JSON.stringify(value)}`);
        }
        return { current: Math.max(0, n), target: 100 };
      }
      if (typeof value === "object" && !Array.isArray(value)) {
        const o = value as Record<string, unknown>;
        const current = Number(o.current);
        const target = o.target === undefined ? 100 : Number(o.target);
        if (!Number.isFinite(current) || !Number.isFinite(target) || target <= 0) {
          throw new Error(
            `列「${column.title}」是进度列，需要数字或 {current, target(>0)} 对象`,
          );
        }
        return { current: Math.max(0, current), target };
      }
      throw new Error(`列「${column.title}」是进度列，无法识别：${JSON.stringify(value)}`);
    }
    case "attachment": {
      const rawItems = Array.isArray(value) ? value : [value];
      const out: Array<{
        id: string;
        fileName: string;
        filePath: string;
        isLocal: boolean;
        size?: number;
      }> = [];
      for (const item of rawItems) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error(
            `列「${column.title}」是附件列，需要 [{fileName, filePath, isLocal?, size?, id?}]`,
          );
        }
        const o = item as Record<string, unknown>;
        const filePath = typeof o.filePath === "string" ? o.filePath.trim() : "";
        if (!filePath) throw new Error(`列「${column.title}」的附件缺少 filePath`);
        const fileName =
          typeof o.fileName === "string" && o.fileName.trim()
            ? o.fileName.trim()
            : filePath.split(/[\\/]/).filter(Boolean).pop() || "attachment";
        const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : newId();
        const isLocal = o.isLocal !== false;
        const sizeNum = o.size === undefined ? NaN : Number(o.size);
        out.push({
          id,
          fileName,
          filePath,
          isLocal,
          ...(Number.isFinite(sizeNum) && sizeNum >= 0 ? { size: sizeNum } : {}),
        });
      }
      return out;
    }
    default:
      throw new Error(
        `列「${column.title}」类型为 ${column.type}，不能直接写入（公式、查找引用、富文本等列由 Tau 管理）`,
      );
  }
}

export function buildColumnDef(
  input: unknown,
  options: { forCreate?: boolean } = {},
): TableColumnDef {
  const obj = asObj(input);
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  if (!title) throw new Error("列需要 title");
  const type = typeof obj.type === "string" ? obj.type : "text";
  const allowed = options.forCreate ? TABLE_IMPORT_TYPES : TABLE_ADD_TYPES;
  if (!allowed.has(type)) {
    throw new Error(`列类型 ${type} 不受支持；可用：${[...allowed].join(", ")}`);
  }
  const col: TableColumnDef = {
    id: typeof obj.id === "string" && obj.id ? obj.id : newId(),
    title,
    type,
  };
  if (obj.isPrimary === true) col.isPrimary = true;
  const width = Number(obj.width);
  col.width = Number.isFinite(width) && width > 0 ? width : 180;

  if (type === "select" || type === "multiSelect") {
    const rawCfg = asObj(obj.config);
    const optionsIn = Array.isArray(obj.options)
      ? obj.options
      : Array.isArray(rawCfg.options)
        ? rawCfg.options
        : [];
    col.config = {
      options: optionsIn.map((o, i) => {
        if (typeof o === "string") {
          return { id: newId(), name: o, color: OPTION_COLORS[i % OPTION_COLORS.length] };
        }
        const opt = asObj(o);
        return {
          id: typeof opt.id === "string" && opt.id ? opt.id : newId(),
          name: String(opt.name || opt.title || ""),
          color: typeof opt.color === "string" && opt.color ? opt.color : "blue",
        };
      }),
    };
  } else if (type === "relation") {
    const cfg = asObj(obj.config);
    const targetTableId = Number(cfg.targetTableId);
    if (!Number.isInteger(targetTableId) || targetTableId <= 0) {
      throw new Error("relation 列需要 config.targetTableId");
    }
    col.config = { targetTableId, limit: cfg.limit === "many" ? "many" : "one" };
    if (typeof cfg.reverseTitle === "string" && cfg.reverseTitle) {
      col.config.reverseTitle = cfg.reverseTitle;
    }
  } else if (type === "content-link") {
    const cfg = asObj(obj.config);
    col.config = {};
    if (Array.isArray(cfg.allowedKinds)) col.config.allowedKinds = cfg.allowedKinds.map(String);
    if (cfg.limit === "one" || cfg.limit === "many") col.config.limit = cfg.limit;
  } else if (obj.config && typeof obj.config === "object" && !Array.isArray(obj.config)) {
    col.config = cloneJson(obj.config as Record<string, unknown>);
  }
  return col;
}

function columnResolver(columns: TableColumnDef[]) {
  const byKey = new Map<string, TableColumnDef>();
  for (const col of columns) {
    byKey.set(col.id, col);
    if (col.title && !byKey.has(`title:${col.title}`)) byKey.set(`title:${col.title}`, col);
  }
  return (key: string) => byKey.get(key) || byKey.get(`title:${key}`) || null;
}

function convertRows(
  cellsList: unknown[],
  columns: TableColumnDef[],
  existingRows: TableRowDef[],
) {
  const resolve = columnResolver(columns);
  const state: ConvertState = { columnsChanged: false, createdOptions: [] };
  const upsert: TableRowDef[] = [];
  const inserted: string[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const rowById = new Map(existingRows.map((r) => [r.id, r]));

  for (const rawEntry of cellsList) {
    const entry = asObj(rawEntry);
    const cells = asObj(entry.cells);
    const rowId = optStr(entry, "rowId");
    let id: string;
    if (rowId) {
      if (!rowById.has(rowId)) {
        throw new Error(`行不存在：${rowId}（新增行请不要传 rowId）`);
      }
      id = rowId;
      updated.push(id);
    } else {
      id = newId();
      inserted.push(id);
      added.push(id);
    }
    const row: TableRowDef = { id };
    for (const [key, value] of Object.entries(cells)) {
      const col = resolve(key);
      if (!col) {
        const names = columns.map((c) => `${c.title}(${c.id.slice(0, 8)})`).join("、");
        throw new Error(`未知列：${key}。当前列：${names}`);
      }
      row[col.id] = convertCell(col, value, state);
    }
    upsert.push(row);
  }
  const expected = updated.map((id) => cloneJson(rowById.get(id)!));
  return { upsert, inserted, added, updated, state, expected };
}

/**
 * 建表逻辑（支持自动两步建表）：
 * - 当全部列属于 INITIAL_COLUMN_TYPES 时，直接一次 database-item:create。
 * - 当含扩展列（image / progress / attachment / content-link / relation）时，
 *   先用基础列调用 database-item:create（rows: []），再立即通过 data-table:apply-changes
 *   按原始列序写入全部扩展列与初始行数据，彻底绕过 Tau 主进程的 8 列导入限制。
 */
export async function createTableWithInvoker(
  ipc: IpcInvoker,
  params: Record<string, unknown>,
): Promise<JsonValue> {
  const title = reqStr(params, "title").trim();
  const colInputs = Array.isArray(params.columns) ? params.columns : [];
  if (colInputs.length === 0) throw new Error("columns 不能为空（至少一列）");
  if (colInputs.length > 100) throw new Error("列数过多");

  const fullColumns = colInputs.map((input) => buildColumnDef(input, { forCreate: false }));
  const primaryCount = fullColumns.filter((c) => c.isPrimary).length;
  if (primaryCount > 1) throw new Error("只能有一列 isPrimary=true");
  if (primaryCount === 0) fullColumns[0].isPrimary = true;

  const hasExtended = fullColumns.some((c) => !TABLE_IMPORT_TYPES.has(c.type));
  const rowInputs = Array.isArray(params.rows) ? params.rows : [];
  const state: ConvertState = { columnsChanged: false, createdOptions: [] };
  const rows: TableRowDef[] = [];

  for (const rawInput of rowInputs) {
    const inp = asObj(rawInput);
    const hasCellsEnvelope =
      inp.cells !== undefined &&
      inp.cells !== null &&
      typeof inp.cells === "object" &&
      !Array.isArray(inp.cells);
    const cells = hasCellsEnvelope ? asObj(inp.cells) : inp;
    const row: TableRowDef = { id: newId() };
    for (const [key, value] of Object.entries(cells)) {
      const col = fullColumns.find((c) => c.id === key || c.title === key);
      if (!col) {
        throw new Error(
          `未知列：${key}。当前列：${fullColumns.map((c) => c.title).join("、")}`,
        );
      }
      row[col.id] = convertCell(col, value, state);
    }
    rows.push(row);
  }

  if (!hasExtended) {
    const created = (await ipc("database-item:create", {
      title,
      initialData: { columns: fullColumns, rows },
    })) as { id: number; dataTableId?: number; title: string } | null;
    if (!created || !created.dataTableId) {
      throw new Error("创建数据表失败：未返回 dataTableId");
    }
    return {
      ok: true,
      twoStep: false,
      itemId: created.id,
      tableId: created.dataTableId,
      title: created.title,
      columns: fullColumns.map((c) => ({
        id: c.id,
        title: c.title,
        type: c.type,
        isPrimary: !!c.isPrimary,
      })),
      rowCount: rows.length,
      createdOptions: state.createdOptions,
    } as unknown as JsonValue;
  }

  // 两步建表：第一步只传入基础列
  const baseColumns = fullColumns
    .filter((c) => TABLE_IMPORT_TYPES.has(c.type))
    .map((c) => cloneJson(c));
  if (baseColumns.length === 0) {
    throw new Error("包含扩展列的数据表至少需要包含一列基础列（如 text 作为主列）");
  }
  const primaryCol = fullColumns.find((c) => c.isPrimary)!;
  if (!TABLE_IMPORT_TYPES.has(primaryCol.type)) {
    throw new Error(
      `主列「${primaryCol.title}」类型 ${primaryCol.type} 不能作为初始主列，请将一列基础列（如 text）设为 isPrimary=true`,
    );
  }
  for (const bc of baseColumns) {
    bc.isPrimary = bc.id === primaryCol.id;
  }

  const created = (await ipc("database-item:create", {
    title,
    initialData: { columns: baseColumns, rows: [] },
  })) as { id: number; dataTableId?: number; title: string } | null;
  if (!created || !created.dataTableId) {
    throw new Error("创建数据表失败：未返回 dataTableId");
  }

  const tableId = created.dataTableId;
  try {
    const detail = (await ipc("data-table:get-detail", tableId)) as TableDetail | null;
    const expectedColumns = detail?.table?.columns ?? baseColumns;

    await ipc("data-table:apply-changes", {
      id: tableId,
      columns: fullColumns,
      expectedColumns,
      rows: {
        upsert: rows,
        remove: [],
        inserted: rows.map((r) => r.id),
        expected: [],
      },
    });
  } catch (err) {
    // 第二步失败时自动回滚删除第一步建出的空表，避免资料库残留孤儿空表
    await ipc("database-item:delete", created.id).catch(() => {});
    throw err;
  }

  return {
    ok: true,
    twoStep: true,
    itemId: created.id,
    tableId,
    title: created.title,
    columns: fullColumns.map((c) => ({
      id: c.id,
      title: c.title,
      type: c.type,
      isPrimary: !!c.isPrimary,
    })),
    rowCount: rows.length,
    createdOptions: state.createdOptions,
  } as unknown as JsonValue;
}

async function readTableDetail(ipc: IpcInvoker, tableId: number): Promise<Required<Pick<TableDetail, "views">> & { table: NonNullable<TableDetail["table"]> }> {
  if (!Number.isInteger(tableId) || tableId <= 0) {
    throw new Error("tableId 必须是正整数");
  }
  const detail = (await ipc("data-table:get-detail", tableId)) as TableDetail | null;
  if (!detail || !detail.table) {
    throw new Error(`未找到数据表 tableId=${tableId}（先用 tau_table_list 查看当前库的数据表）`);
  }
  return { table: detail.table, views: detail.views ?? [] };
}

function summarizeTable(
  detail: { table: NonNullable<TableDetail["table"]>; views: NonNullable<TableDetail["views"]> },
  includeRaw = false,
) {
  const { table } = detail;
  const columns = table.columns ?? [];
  const rows = table.rows ?? [];
  const titles = uniqueTitles(columns);
  const outRows = rows.map((row) => {
    const cells: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      cells[titles[i]] = row[col.id] === undefined ? null : row[col.id];
    });
    const item: Record<string, unknown> = { rowId: row.id, cells };
    if (row.detailContentId) item.detailContentId = row.detailContentId;
    return item;
  });
  return {
    tableId: table.id,
    columns: columns.map((col, i) => ({
      id: col.id,
      title: col.title,
      key: titles[i],
      type: col.type,
      isPrimary: !!col.isPrimary,
      width: col.width,
      config: columnConfigFor(col),
    })),
    rowCount: rows.length,
    rows: outRows,
    truncated: false,
    views: detail.views.map((v) => ({
      id: v.id,
      name: v.name,
      type: v.type,
      order: v.order,
      active: table.activeViewId === v.id,
    })),
    ...(table.query
      ? {
          query: {
            language: table.query.definition.language,
            code: table.query.definition.code,
            revision: table.query.revision,
            readonly: true,
          },
        }
      : {}),
    ...(includeRaw ? { rawColumns: columns, rawRows: rows } : {}),
  };
}

export const tableActions: Record<string, ActionHandler> = {
  async table_list({ plugin }) {
    const ipc = defaultInvoker();
    const items = (await ipc("database-item:list")) as Array<Record<string, unknown>> | null;
    const databaseItems = (items ?? []).map((it) => ({
      source: "database-item",
      itemId: it.id,
      title: it.title,
      dataTableId: it.dataTableId,
      rowCount: it.rowCount,
      archived: !!it.archived,
      pinned: !!it.pinned,
      query: it.queryTableId != null,
      updatedAt: it.updateTime,
    }));

    const projectItems: Array<Record<string, unknown>> = [];
    try {
      const canReadProjects = (await plugin.permissions.query("projects:read")) === "granted";
      if (!canReadProjects) {
        projectItems.push({ note: "未授予 projects:read 权限，已跳过项目内嵌表格扫描" });
      } else {
        const projects = await collectPaged(
          (q) => plugin.data.projects.query(q),
          {},
          200,
        );
        for (const proj of projects) {
          const tree = await plugin.data.projects.tree(proj.id);
          const walk = (nodes: typeof tree) => {
            for (const node of nodes ?? []) {
              const ref = node.ref as Record<string, unknown> | undefined;
              if (
                node.kind === "table-view" ||
                (ref && JSON.stringify(ref).includes("data-table"))
              ) {
                let dataTableId: number | null = null;
                if (ref && typeof ref === "object") {
                  const n = Number(ref.id ?? ref.refId ?? ref.tableId);
                  if (Number.isInteger(n) && n > 0) dataTableId = n;
                }
                projectItems.push({
                  source: "project-item",
                  projectId: proj.id,
                  projectTitle: proj.title,
                  itemId: node.documentId,
                  title: node.title,
                  dataTableId,
                });
              }
              if (Array.isArray(node.children)) walk(node.children);
            }
          };
          walk(tree);
        }
      }
    } catch (error) {
      projectItems.push({
        error: `扫描项目内嵌表格失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
    return { databaseItems, projectItems } as unknown as JsonValue;
  },

  async table_read(_ctx, params) {
    const ipc = defaultInvoker();
    const id = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, id);
    const limit = optNum(params, "rowLimit");
    const offset = Math.max(0, Math.floor(optNum(params, "rowOffset") ?? 0));
    const summary = summarizeTable(detail, params.includeRaw === true);
    if (offset > 0 || limit !== undefined) {
      const max = limit === undefined ? summary.rows.length : Math.max(0, Math.floor(limit));
      summary.rows = summary.rows.slice(offset, offset + max);
      summary.truncated = offset + summary.rows.length < summary.rowCount;
    }
    const result: Record<string, unknown> = { ...summary };
    if (params.viewId !== undefined && params.viewId !== null) {
      const view = detail.views.find((v) => v.id === Number(params.viewId));
      if (!view) throw new Error(`视图 ${String(params.viewId)} 不属于数据表 ${id}`);
      result.view = { id: view.id, name: view.name, type: view.type, config: view.config };
    }
    return result as JsonValue;
  },

  async table_rows_upsert({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, tableId);
    const table = detail.table;
    if (table.query) throw new Error("这是实时查询表，行数据只读；无法写入行。");
    const rowsIn = Array.isArray(params.rows) ? params.rows : [];
    if (rowsIn.length === 0) throw new Error("rows 不能为空");
    if (rowsIn.length > 200) throw new Error("单次最多写入 200 行");
    const columns = cloneJson(table.columns ?? []);
    const { upsert, inserted, added, updated, state, expected } = convertRows(
      rowsIn,
      columns,
      table.rows ?? [],
    );
    const payload: Record<string, unknown> = {
      id: tableId,
      rows: { upsert, remove: [], inserted, expected },
    };
    if (state.columnsChanged) {
      payload.columns = columns;
      payload.expectedColumns = table.columns;
    }
    assertNotAborted(signal, "写入数据表行");
    await ipc("data-table:apply-changes", payload);
    const after = await readTableDetail(ipc, tableId);
    return {
      ok: true,
      tableId,
      addedCount: added.length,
      updatedCount: updated.length,
      addedRowIds: added,
      updatedRowIds: updated,
      createdOptions: state.createdOptions,
      rowCount: (after.table.rows ?? []).length,
    } as unknown as JsonValue;
  },

  async table_rows_delete({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, tableId);
    const table = detail.table;
    if (table.query) throw new Error("这是实时查询表，不能删除行。");
    const rowIds = (Array.isArray(params.rowIds) ? params.rowIds : []).map(String).filter(Boolean);
    if (rowIds.length === 0) throw new Error("rowIds 不能为空");
    const exists = new Set((table.rows ?? []).map((r) => r.id));
    const missing = rowIds.filter((id) => !exists.has(id));
    if (missing.length) {
      throw new Error(`以下 rowId 不存在：${missing.join(", ")}；先用 tau_table_read 核对`);
    }
    assertNotAborted(signal, "删除数据表行");
    await ipc("data-table:apply-changes", {
      id: tableId,
      rows: { upsert: [], remove: rowIds, inserted: [], expected: [] },
    });
    const after = await readTableDetail(ipc, tableId);
    return {
      ok: true,
      tableId,
      removedCount: rowIds.length,
      rowCount: (after.table.rows ?? []).length,
    } as JsonValue;
  },

  async table_columns_add({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, tableId);
    const table = detail.table;
    if (table.query) throw new Error("实时查询表不支持直接新增列，请修改查询定义。");
    const inputs = Array.isArray(params.columns) ? params.columns : [];
    if (inputs.length === 0) throw new Error("columns 不能为空");
    const oldColumns = table.columns ?? [];
    const newColumns = oldColumns.map((c) => cloneJson(c));
    const added: Array<{ id: string; title: string; type: string }> = [];
    let primaryAdded = 0;
    const hasExistingPrimary = oldColumns.some((c) => c.isPrimary);
    for (const input of inputs) {
      const col = buildColumnDef(input, { forCreate: false });
      if (col.isPrimary) {
        if (hasExistingPrimary) {
          throw new Error("当前表已存在主列，不能通过 add 新增第二个主列；如需更换主列请使用 tau_table_columns_update。");
        }
        primaryAdded += 1;
        if (primaryAdded > 1) {
          throw new Error("一次只能将一列设为 isPrimary=true");
        }
      }
      if (!hasExistingPrimary && !newColumns.some((c) => c.isPrimary) && !col.isPrimary) {
        col.isPrimary = true;
      }
      newColumns.push(col);
      added.push({ id: col.id, title: col.title, type: col.type });
    }
    assertNotAborted(signal, "新增数据表列");
    await ipc("data-table:apply-changes", {
      id: tableId,
      columns: newColumns,
      expectedColumns: oldColumns,
      rows: { upsert: [], remove: [], inserted: [], expected: [] },
      ...(Array.isArray(params.requiredRelationTargets)
        ? { requiredRelationTargets: params.requiredRelationTargets }
        : {}),
    });
    return { ok: true, tableId, added, columnCount: newColumns.length } as unknown as JsonValue;
  },

  async table_columns_update({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const columnId = reqStr(params, "columnId");
    const detail = await readTableDetail(ipc, tableId);
    const table = detail.table;
    if (table.query) throw new Error("实时查询表不支持直接修改列。");
    const oldColumns = table.columns ?? [];
    const idx = oldColumns.findIndex((c) => c.id === columnId);
    if (idx < 0) throw new Error(`未找到列 ${columnId}`);
    const next = oldColumns.map((c) => cloneJson(c));
    const col = next[idx];
    if (params.type !== undefined && params.type !== col.type) {
      throw new Error("暂不支持修改列的数据类型；可以新建一列再删除旧列。");
    }
    if (typeof params.title === "string" && params.title.trim()) col.title = params.title.trim();
    if (params.width !== undefined) {
      const width = Number(params.width);
      if (!Number.isFinite(width) || width <= 0) {
        throw new Error(`列宽 width 必须是正数，收到：${JSON.stringify(params.width)}`);
      }
      col.width = width;
    }
    if (typeof params.isPrimary === "boolean") {
      if (params.isPrimary) {
        for (const c of next) c.isPrimary = c.id === columnId;
      } else if (col.isPrimary) {
        throw new Error("不能直接取消主列；请把另一列设为 isPrimary=true");
      }
    }
    if (params.config && typeof params.config === "object" && !Array.isArray(params.config)) {
      const cfg = params.config as Record<string, unknown>;
      if (col.type === "relation") {
        const targetTableId = Number(cfg.targetTableId ?? col.config?.targetTableId);
        if (!Number.isInteger(targetTableId) || targetTableId <= 0) {
          throw new Error(`relation 列 config.targetTableId 必须是正整数，收到：${JSON.stringify(cfg.targetTableId)}`);
        }
        col.config = {
          ...(col.config ?? {}),
          ...cfg,
          targetTableId,
          limit: (cfg.limit ?? col.config?.limit) === "many" ? "many" : "one",
        };
      } else if (col.type === "select" || col.type === "multiSelect") {
        const opts = Array.isArray(cfg.options)
          ? cfg.options
          : Array.isArray(col.config?.options)
            ? (col.config!.options as unknown[])
            : [];
        col.config = {
          ...(col.config ?? {}),
          ...cfg,
          options: opts.map((o) => {
            if (typeof o === "string") return { id: newId(), name: o, color: "blue" };
            const opt = asObj(o);
            return {
              id: typeof opt.id === "string" && opt.id ? opt.id : newId(),
              name: String(opt.name || opt.title || ""),
              color: typeof opt.color === "string" && opt.color ? opt.color : "blue",
            };
          }),
        };
      } else {
        col.config = { ...(col.config ?? {}), ...cfg };
      }
    }
    assertNotAborted(signal, "更新数据表列");
    await ipc("data-table:apply-changes", {
      id: tableId,
      columns: next,
      expectedColumns: oldColumns,
      rows: { upsert: [], remove: [], inserted: [], expected: [] },
    });
    return {
      ok: true,
      tableId,
      column: {
        id: col.id,
        title: col.title,
        type: col.type,
        config: col.config ?? null,
        isPrimary: !!col.isPrimary,
      },
    } as unknown as JsonValue;
  },

  async table_columns_delete({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, tableId);
    const table = detail.table;
    if (table.query) throw new Error("实时查询表不支持直接删除列。");
    const ids = (
      Array.isArray(params.columnIds)
        ? params.columnIds
        : params.columnId
          ? [params.columnId]
          : []
    ).map(String);
    if (ids.length === 0) throw new Error("columnIds 不能为空");
    const oldColumns = table.columns ?? [];
    const drop = new Set(ids);
    for (const id of ids) {
      const col = oldColumns.find((c) => c.id === id);
      if (!col) throw new Error(`未找到列 ${id}`);
      if (col.isPrimary) throw new Error(`列「${col.title}」是主列，不能删除`);
    }
    const remaining = oldColumns.filter((c) => !drop.has(c.id)).map((c) => cloneJson(c));
    if (remaining.length === 0) throw new Error("数据表至少需要保留一列");
    if (!remaining.some((c) => c.isPrimary)) remaining[0].isPrimary = true;
    assertNotAborted(signal, "删除数据表列");
    await ipc("data-table:apply-changes", {
      id: tableId,
      columns: remaining,
      expectedColumns: oldColumns,
      rows: { upsert: [], remove: [], inserted: [], expected: [] },
    });
    return {
      ok: true,
      tableId,
      removed: ids.length,
      remainingColumns: remaining.length,
    } as JsonValue;
  },

  async table_create({ signal }, params) {
    const ipc = defaultInvoker();
    assertNotAborted(signal, "创建数据表");
    return await createTableWithInvoker(ipc, params);
  },

  async table_delete({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    let itemId = optNum(params, "itemId");
    if (itemId === undefined) {
      const items = (await ipc("database-item:list")) as Array<{
        id: number;
        dataTableId?: number;
      }> | null;
      const found = (items ?? []).find((it) => it.dataTableId === tableId);
      if (found) itemId = found.id;
    }
    assertNotAborted(signal, "删除数据表");
    if (itemId !== undefined) {
      const res = await ipc("database-item:delete", itemId);
      return {
        ok: true,
        tableId,
        itemId,
        deleted: "database-item",
        result: res === undefined ? null : (res as JsonValue),
      } as JsonValue;
    }
    const res = await ipc("data-table:delete", tableId);
    return {
      ok: true,
      tableId,
      deleted: "data-table-ref",
      result: res === undefined ? null : (res as JsonValue),
    } as JsonValue;
  },

  async table_view_create({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const detail = await readTableDetail(ipc, tableId);
    const name = optStr(params, "name") || "新视图";
    const type = optStr(params, "type") || "table";
    const config =
      params.config && typeof params.config === "object" ? cloneJson(params.config) : {};
    const order =
      optNum(params, "order") ??
      detail.views.reduce((m, v) => Math.max(m, v.order || 0), -1) + 1;
    assertNotAborted(signal, "创建视图");
    const view = await ipc("data-table-view:create", { tableId, name, type, order, config });
    return { ok: true, tableId, view: view as JsonValue };
  },

  async table_view_update({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const viewId = reqNum(params, "viewId");
    const detail = await readTableDetail(ipc, tableId);
    const current = detail.views.find((v) => v.id === viewId);
    if (!current) throw new Error(`视图 ${viewId} 不属于数据表 ${tableId}`);
    const replaceConfig = params.replaceConfig === true;
    const config =
      params.config === null
        ? cloneJson(current.config ?? {})
        : params.config && typeof params.config === "object" && !Array.isArray(params.config)
          ? replaceConfig
            ? cloneJson(params.config as Record<string, unknown>)
            : { ...cloneJson(current.config ?? {}), ...cloneJson(params.config as Record<string, unknown>) }
          : cloneJson(current.config ?? {});
    const payload = {
      id: current.id,
      tableId,
      name: typeof params.name === "string" && params.name.trim() ? params.name.trim() : current.name,
      type: typeof params.type === "string" && params.type.trim() ? params.type.trim() : current.type,
      order: optNum(params, "order") ?? current.order,
      config,
    };
    assertNotAborted(signal, "更新视图");
    const updated = await ipc("data-table-view:update", payload);
    return { ok: true, tableId, view: (updated ?? payload) as JsonValue };
  },

  async table_view_delete({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const viewId = reqNum(params, "viewId");
    const detail = await readTableDetail(ipc, tableId);
    if (!detail.views.some((v) => v.id === viewId)) {
      throw new Error(`视图 ${viewId} 不属于数据表 ${tableId}`);
    }
    if (detail.views.length <= 1) throw new Error("数据表至少需要保留一个视图");
    assertNotAborted(signal, "删除视图");
    await ipc("data-table-view:delete", viewId);
    return { ok: true, tableId, viewId, deleted: true } as JsonValue;
  },

  async table_view_reorder({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    if (!Array.isArray(params.orderedIds) || params.orderedIds.length === 0) {
      throw new Error("orderedIds 不能为空数组");
    }
    const orderedIds = params.orderedIds.map((v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`orderedIds 必须为正整数数组，收到：${JSON.stringify(v)}`);
      }
      return n;
    });
    const uniqueIds = new Set(orderedIds);
    if (uniqueIds.size !== orderedIds.length) {
      throw new Error("orderedIds 不能包含重复视图 ID");
    }
    const detail = await readTableDetail(ipc, tableId);
    const validIds = new Set(detail.views.map((v) => v.id));
    for (const vid of orderedIds) {
      if (!validIds.has(vid)) {
        throw new Error(`视图 ${vid} 不属于数据表 ${tableId}`);
      }
    }
    assertNotAborted(signal, "排序视图");
    await ipc("data-table-view:reorder", { tableId, orderedIds });
    return { ok: true, tableId, orderedIds } as JsonValue;
  },

  async table_set_active_view({ signal }, params) {
    const ipc = defaultInvoker();
    const tableId = reqNum(params, "tableId");
    const viewId =
      params.viewId === null || params.viewId === undefined ? null : reqNum(params, "viewId");
    assertNotAborted(signal, "切换视图");
    const res = (await ipc("data-table:set-active-view", { tableId, viewId })) as {
      activeViewId?: number | null;
    } | null;
    return {
      ok: true,
      tableId,
      activeViewId: res?.activeViewId !== undefined ? res.activeViewId : viewId,
    } as JsonValue;
  },
};
