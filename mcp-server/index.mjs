#!/usr/bin/env node
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".editor", "tau-mcp-bridge.json");
const SERVER_VERSION = "1.1.1";
const DIRECTORY_COLORS = [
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
];

const S = (description) => ({ type: "string", description });
const N = (description) => ({ type: "number", description });
const I = (description, extra = {}) => ({ type: "integer", description, ...extra });
const B = (description) => ({ type: "boolean", description });
const A = (description, items = { type: "string" }) => ({ type: "array", description, items });
const O = (description) => ({ type: "object", description, additionalProperties: true });

const tool = (name, description, properties, required = [], action = name.replace(/^tau_/, "")) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  },
  action,
});

const TOOLS = [
  /* ---------------- 诊断与请求状态核实 ---------------- */
  tool(
    "tau_ping",
    "检查 Tau 桌面端桥接服务连接状态、当前资料库 ID、权限授权情况以及表格数据库通道状态。",
    {},
    [],
    "ping",
  ),
  tool(
    "tau_check_request",
    "当写操作因超时返回 [OUTCOME: UNKNOWN] 时，查询后台请求账本确认原请求的最新执行状态（pending / completed / failed / unknown / cancelled）及结果。",
    {
      requestId: S("原请求使用的 requestId 或错误消息中返回的 rpcId"),
    },
    ["requestId"],
    "check_request",
  ),

  /* ---------------- 文章（兼容旧 14 工具） ---------------- */
  tool(
    "tau_list_articles",
    "列出 Tau 当前资料库中的文章列表（支持按标签过滤、分页和排序）。",
    {
      tag: S("按标签前缀筛选（如 '游戏开发'）"),
      limit: I("返回条数，默认 20", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
      sort: { type: "string", enum: ["updated", "created"], description: "排序方式，默认 updated" },
    },
  ),
  tool(
    "tau_get_article",
    "按文章 ID 读取 Tau 文章元数据、revision、contentRevision 和完整 Markdown 正文。",
    { id: S("文章 ID") },
    ["id"],
  ),
  tool(
    "tau_create_article",
    "在 Tau 当前资料库创建一篇新的 Markdown 文章（支持标题、正文、标签与 requestId 幂等键）。",
    {
      title: S("文章标题"),
      markdown: S("文章 Markdown 正文"),
      tags: A("标签数组"),
      requestId: S("可选幂等请求 ID；超时重试时复用同一 requestId 可避免重复创建"),
    },
    ["title", "markdown"],
  ),
  tool(
    "tau_update_article",
    "更新 Tau 已有文章的标题、标签、置顶状态或 Markdown 正文。mode 支持 replaceAll（必须传 contentRevision 防止并发覆盖）、append、prepend、replaceText（需传 find）。非法 mode 会在任何写入发生前报错。",
    {
      id: S("文章 ID"),
      title: S("新标题（可选）"),
      tags: A("新标签数组（可选，覆盖原标签）"),
      pinned: B("是否置顶（可选）"),
      expectedRevision: S("元数据 revision（读取时获得，可选）"),
      markdown: S("新的 Markdown 内容（可选）"),
      contentRevision: S("正文 contentRevision（mode=replaceAll 时必填；append/prepend/replaceText 可选）"),
      find: S("mode=replaceText 时要替换的唯一原文片段"),
      mode: {
        type: "string",
        enum: ["replaceAll", "append", "prepend", "replaceText"],
        description: "正文写入模式，默认 replaceAll；显式传非法值直接报错",
      },
    },
    ["id"],
  ),
  tool(
    "tau_delete_article",
    "删除一篇文章（可在 Tau 插件详情页 7 天内恢复）。建议传入读取到的 expectedRevision。",
    {
      id: S("文章 ID"),
      expectedRevision: S("读取时得到的元数据 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 卡片 ---------------- */
  tool(
    "tau_list_cards",
    "列出 Tau 当前资料库中的卡片笔记。",
    {
      tag: S("按标签前缀筛选"),
      limit: I("返回条数，默认 20", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
      sort: { type: "string", enum: ["updated", "created"], description: "排序方式" },
    },
  ),
  tool(
    "tau_get_card",
    "按卡片 ID 读取卡片元数据、revision、contentRevision 与完整 Markdown 正文。",
    { id: S("卡片 ID") },
    ["id"],
  ),
  tool(
    "tau_create_card",
    "在 Tau 当前资料库创建一张新的随笔/闪念卡片（支持标签、置顶与 requestId 幂等键）。",
    {
      markdown: S("卡片 Markdown 内容"),
      tags: A("标签数组"),
      pinned: B("是否置顶"),
      requestId: S("可选幂等请求 ID"),
    },
    ["markdown"],
  ),
  tool(
    "tau_update_card",
    "更新卡片标签、置顶状态或正文。mode=replaceAll 必须传 contentRevision。",
    {
      id: S("卡片 ID"),
      tags: A("新标签数组（可选）"),
      pinned: B("是否置顶（可选）"),
      expectedRevision: S("元数据 revision（可选）"),
      markdown: S("新的 Markdown 内容（可选）"),
      contentRevision: S("正文 contentRevision（mode=replaceAll 时必填）"),
      find: S("mode=replaceText 时要替换的唯一原文片段"),
      mode: {
        type: "string",
        enum: ["replaceAll", "append", "prepend", "replaceText"],
        description: "正文写入模式，默认 replaceAll",
      },
    },
    ["id"],
  ),
  tool(
    "tau_delete_card",
    "删除一张卡片（可在 Tau 插件详情页 7 天内恢复）。",
    {
      id: S("卡片 ID"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 项目 ---------------- */
  tool(
    "tau_list_projects",
    "列出 Tau 当前资料库中的所有知识项目（目录树容器）。",
    {
      limit: I("返回条数，默认 50", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_get_project",
    "读取单个项目元信息与 revision。",
    { id: S("项目 ID") },
    ["id"],
  ),
  tool(
    "tau_create_project",
    "在 Tau 当前资料库创建一个新的知识项目。",
    {
      title: S("项目名称"),
      requestId: S("可选幂等请求 ID"),
    },
    ["title"],
  ),
  tool(
    "tau_update_project",
    "更新项目名称、归档或置顶状态。",
    {
      id: S("项目 ID"),
      title: S("新名称（可选）"),
      archived: B("是否归档（可选）"),
      pinned: B("是否置顶（可选）"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_delete_project",
    "删除空项目（项目里还有文档时会被拒绝）。",
    {
      id: S("项目 ID"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_get_project_tree",
    "获取指定 Tau 项目的完整文档树目录结构。",
    { projectId: S("项目 ID") },
    ["projectId"],
  ),

  /* ---------------- 项目文档（兼容旧工具名） ---------------- */
  tool(
    "tau_create_project_doc",
    "在指定 Tau 项目下创建一篇新的 Markdown 文档（可挂到指定父文档下或根目录）。",
    {
      projectId: S("所属项目 ID"),
      parentId: S("父文档 ID（省略则挂载到项目根目录）"),
      title: S("文档标题"),
      markdown: S("文档 Markdown 正文"),
      tags: A("标签数组"),
      requestId: S("可选幂等请求 ID"),
    },
    ["projectId", "title", "markdown"],
  ),
  tool(
    "tau_get_project_doc",
    "按文档 ID 读取 Tau 项目文档元数据、revision、contentRevision 及完整 Markdown 正文。",
    { id: S("项目文档 ID") },
    ["id"],
  ),
  tool(
    "tau_update_project_doc",
    "更新 Tau 项目文档的标题、标签或 Markdown 正文。mode=replaceAll 必须传 contentRevision 防止并发覆盖。",
    {
      id: S("项目文档 ID"),
      title: S("新标题（可选）"),
      tags: A("新标签数组（可选）"),
      expectedRevision: S("元数据 revision（可选）"),
      markdown: S("Markdown 内容（可选）"),
      contentRevision: S("正文 contentRevision（mode=replaceAll 时必填）"),
      find: S("mode=replaceText 时要替换的唯一原文片段"),
      mode: {
        type: "string",
        enum: ["replaceAll", "append", "prepend", "replaceText"],
        description: "正文写入模式，默认 replaceAll",
      },
    },
    ["id"],
  ),
  tool(
    "tau_move_doc",
    "在同一项目内移动文档挂载位置、调整层级或排序（from/to 传 null 表示项目根目录）。",
    {
      id: S("文档 ID"),
      projectId: S("所属项目 ID"),
      from: { type: ["string", "null"], description: "原父文档 ID，根目录传 null" },
      to: { type: ["string", "null"], description: "目标父文档 ID，根目录传 null" },
      index: I("在新位置中的序号，从 0 开始（省略放末尾）", { minimum: 0 }),
      expectedRevision: S("读取时得到的文档 revision（可选）"),
    },
    ["id", "projectId"],
  ),
  tool(
    "tau_delete_doc",
    "从所有挂载处删除项目文档（有子文档时拒绝；可在插件详情页 7 天内恢复）。",
    {
      id: S("项目文档 ID"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 白板 ---------------- */
  tool(
    "tau_list_whiteboards",
    "列出当前资料库中的所有白板元信息。",
    {
      tag: S("按标签前缀筛选"),
      limit: I("返回条数，默认 50", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
      sort: { type: "string", enum: ["updated", "created"], description: "排序方式" },
    },
  ),
  tool(
    "tau_create_whiteboard",
    "创建一个新的白板（标题、说明、标签）。",
    {
      title: S("白板标题"),
      description: S("白板说明（可选）"),
      tags: A("标签数组"),
      requestId: S("可选幂等请求 ID"),
    },
    ["title"],
  ),
  tool(
    "tau_update_whiteboard",
    "更新白板的标题、说明或标签。",
    {
      id: S("白板 ID"),
      title: S("新标题（可选）"),
      description: S("新说明（可选）"),
      tags: A("新标签数组（可选）"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_delete_whiteboard",
    "删除一个白板（可在插件详情页 7 天内恢复）。",
    {
      id: S("白板 ID"),
      expectedRevision: S("读取时得到的 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 检索 ---------------- */
  tool(
    "tau_search_notes",
    "按关键词在 Tau 当前资料库的文章、卡片和项目文档中检索匹配条目。",
    {
      query: S("检索关键词（忽略大小写）"),
      scope: {
        type: "string",
        enum: ["all", "articles", "cards", "documents"],
        description: "检索范围，默认 all",
      },
      tag: S("附加标签过滤（可选）"),
      deep: B("是否扫描正文内容（默认 true；false 仅查标题与标签）"),
      limit: I("最多返回条数，默认 20", { minimum: 1, maximum: 50 }),
    },
    ["query"],
  ),

  /* ---------------- 正文块级精准读写 ---------------- */
  tool(
    "tau_content_read",
    "按 markdown / outline / nodes / full 格式精准读取文章、卡片或项目文档正文与 contentRevision。",
    {
      kind: { type: "string", enum: ["article", "card", "document"], description: "实体类型" },
      id: S("实体 ID"),
      format: {
        type: "string",
        enum: ["markdown", "outline", "nodes", "full"],
        description: "返回格式，默认 markdown；局部编辑前推荐先读 outline",
      },
    },
    ["kind", "id"],
  ),
  tool(
    "tau_content_edit",
    "基于官方编辑器节点接口对正文执行精准增删改（保留未改动块格式与 contracts）。replaceAll 必须传 contentRevision。",
    {
      kind: { type: "string", enum: ["article", "card", "document"], description: "实体类型" },
      id: S("实体 ID"),
      operation: {
        type: "string",
        enum: [
          "append",
          "prepend",
          "replaceAll",
          "replace_all",
          "replaceText",
          "replace_text",
          "delete_text",
          "insert_after",
          "insert_before",
          "insert_at",
          "insert_under_heading",
          "delete_block",
          "replace_block",
          "replace_section",
          "delete_section",
        ],
        description: "编辑操作类型",
      },
      contentRevision: S("正文 contentRevision（replaceAll 必填，其他操作强烈推荐传入做并发保护）"),
      markdown: S("写入的 Markdown 内容"),
      find: S("replaceText/replace_text/delete_text 的查找文本"),
      replace: S("replace_text 的替换文本（可为空字符串）"),
      all: B("replace_text/delete_text 是否全部替换"),
      blockId: S("目标顶层块 blockId"),
      blockIds: A("delete_block 批量删除的 blockId 列表"),
      match: S("目标顶层块包含的唯一文本"),
      index: I("目标顶层块序号（从 0 开始）", { minimum: 0 }),
      heading: S("目标标题文本（insert_under_heading / replace_section / delete_section）"),
      position: {
        type: "string",
        enum: ["after_heading", "section_end"],
        description: "insert_under_heading 插入位置",
      },
      keepHeading: B("replace_section 默认 true；delete_section 默认 false"),
    },
    ["kind", "id", "operation"],
  ),

  /* ---------------- 原生闪卡（Issue #2 + 0.83.0 全量） ---------------- */
  tool("tau_list_flashcard_decks", "列出当前资料库中的所有闪卡卡组。", {}),
  tool(
    "tau_create_flashcard_deck",
    "创建一个新的闪卡卡组。",
    {
      name: S("卡组名称"),
      description: S("卡组说明（可选）"),
      emoji: S("卡组图标 emoji（可选）"),
      requestId: S("可选幂等请求 ID"),
    },
    ["name"],
  ),
  tool(
    "tau_create_flashcard",
    "在指定卡组创建一张原生闪卡。prompt / detail 支持字符串（自动转 Tau 原生 Slate 节点；cloze 类型支持 {{c1::答案::提示}} / {{答案}} 语法并自动生成 flashcard-blank 行内节点）或 Slate 节点数组。",
    {
      deckId: N("目标卡组 ID"),
      type: {
        type: "string",
        enum: ["single-choice", "multiple-choice", "cloze", "qa", "boolean"],
        description: "闪卡类型",
      },
      prompt: { description: "题干：字符串（cloze 含 {{c1::答案}}）或 Slate 节点数组" },
      detail: { description: "可选补充细节：字符串或 Slate 节点数组" },
      data: O("题型数据（qa 含 answer；boolean 含 booleanAnswer；single/multiple-choice 至少 2 项 options 且标正确项；cloze 可省略 blanks 由 {{}} 自动生成；均可选 explanation/hint）"),
      tags: A("标签数组"),
      difficulty: { type: "string", enum: ["foundation", "standard", "advanced"], description: "难度" },
      references: A("可选引用数组", O("引用对象")),
      requestId: S("可选幂等请求 ID"),
    },
    ["deckId", "type", "prompt", "data"],
  ),
  tool(
    "tau_create_flashcards",
    "批量向指定卡组创建闪卡（单次最多 100 张），返回成功 cards 与逐条 failed 明细。",
    {
      deckId: N("目标卡组 ID"),
      cards: A("闪卡草稿数组，每项结构同 tau_create_flashcard（不含 deckId）", O("闪卡草稿")),
      requestId: S("可选幂等请求 ID"),
    },
    ["deckId", "cards"],
  ),
  tool(
    "tau_list_flashcards",
    "查询闪卡列表（待 Tau 插件中心开放对应权限后启用）。",
    {
      deckId: N("按卡组过滤（可选）"),
      statuses: A("按状态过滤：new/learning/review/suspended"),
      tag: S("按标签过滤"),
      search: S("关键词搜索"),
      limit: I("返回条数上限", { minimum: 1, maximum: 200 }),
    },
  ),
  tool(
    "tau_get_flashcard",
    "按 cardId 读取单张闪卡详情与复习进度 revision（待 Tau 插件中心开放对应权限后启用）。",
    { cardId: N("闪卡 ID") },
    ["cardId"],
  ),
  tool(
    "tau_get_flashcard_review_queue",
    "获取待复习闪卡队列（待 Tau 插件中心开放对应权限后启用）。",
    {
      deckId: N("限定卡组 ID（可选）"),
      limit: I("返回条数上限", { minimum: 1, maximum: 200 }),
    },
  ),
  tool(
    "tau_preview_flashcard_review",
    "预览某张闪卡在 again / hard / good / easy 四档评分下的下次复习时间（待 Tau 插件中心开放对应权限后启用）。",
    { cardId: N("闪卡 ID") },
    ["cardId"],
  ),
  tool(
    "tau_submit_flashcard_review",
    "提交一次闪卡复习评分（建议传入读取时的 expectedRevision 防并发覆盖）。返回 undoToken 供撤销（待 Tau 插件中心开放对应权限后启用）。",
    {
      cardId: N("闪卡 ID"),
      rating: { type: "string", enum: ["again", "hard", "good", "easy"], description: "复习评分" },
      expectedRevision: S("闪卡进度 revision（可选）"),
    },
    ["cardId", "rating"],
  ),
  tool(
    "tau_undo_flashcard_review",
    "使用 submit_flashcard_review 返回的 undoToken 撤销刚才的复习评分（待 Tau 插件中心开放对应权限后启用）。",
    { undoToken: S("撤销令牌") },
    ["undoToken"],
  ),

  /* ---------------- 日历（Issue #3） ---------------- */
  tool(
    "tau_list_calendars",
    "列出所有日历目录并返回宿主支持的能力标志（location/timeZone/recurrence）。",
    {
      archived: B("筛选归档状态（可选）"),
      limit: I("返回条数", { minimum: 1, maximum: 100 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_create_calendar",
    "创建一个新日历目录（color 须属于 Tau 宿主色板；不传使用默认色）。",
    {
      title: S("日历名称"),
      color: { type: "string", enum: DIRECTORY_COLORS, description: "可选宿主色板名称" },
      requestId: S("可选幂等请求 ID"),
    },
    ["title"],
  ),
  tool(
    "tau_update_calendar",
    "更新日历名称、颜色或可见性（Tau 0.79.4 插件 API 仅允许 title / color / visible）。",
    {
      id: S("日历 ID"),
      title: S("新名称（可选）"),
      color: { type: "string", enum: DIRECTORY_COLORS, description: "新颜色（须属宿主色板）" },
      visible: B("是否显示（可选）"),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_list_calendar_events",
    "查询日历日程。view=display（默认）须提供 start 与 end；view=stored 只列真实持久日程。",
    {
      view: { type: "string", enum: ["display", "stored"], description: "查询视图，默认 display" },
      start: S("开始日期 YYYY-MM-DD 或带时区 ISO 时间"),
      end: S("结束日期 YYYY-MM-DD 或带时区 ISO 时间"),
      calendarIds: A("限定日历 ID 列表"),
      limit: I("返回条数", { minimum: 1, maximum: 100 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_get_calendar_event",
    "读取单条日程详情与 revision。",
    { id: S("日程 ID") },
    ["id"],
  ),
  tool(
    "tau_create_calendar_event",
    "创建一条日历日程（全天日程 end 不含当天；定时日程使用带时区 ISO 时间）。",
    {
      title: S("日程标题"),
      start: S("开始时间（YYYY-MM-DD 或带时区 ISO）"),
      end: S("结束时间（YYYY-MM-DD 或带时区 ISO）"),
      allDay: B("是否全天日程"),
      calendarId: S("目标日历 ID（省略使用默认日历）"),
      location: { type: ["string", "null"], description: "地点或会议链接（可选）" },
      startTimeZone: S("可选 IANA 时区，如 Asia/Shanghai"),
      endTimeZone: S("可选 IANA 时区"),
      notes: S("可选 Markdown 备注"),
      reminders: A("可选提醒列表", O("{ offsetMs: number }")),
      recurrence: O("可选原生重复规则"),
      requestId: S("可选幂等请求 ID"),
    },
    ["title", "start", "end", "allDay"],
  ),
  tool(
    "tau_update_calendar_event",
    "更新日历日程（重复日程可通过 scope 指定 this / following / all）。",
    {
      id: S("日程 ID"),
      title: S("新标题（可选）"),
      start: S("新开始时间（可选）"),
      end: S("新结束时间（可选）"),
      allDay: B("是否全天（可选）"),
      calendarId: S("所属日历 ID（可选）"),
      location: { type: ["string", "null"], description: "地点或 null 清除" },
      startTimeZone: S("可选开始时区"),
      endTimeZone: S("可选结束时区"),
      reminders: A("提醒列表", O("{ offsetMs: number }")),
      recurrence: { type: ["object", "null"], description: "重复规则或 null 清除" },
      scope: { type: "string", enum: ["this", "following", "all"], description: "重复日程修改范围" },
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_delete_calendar_event",
    "删除一条日历日程（重复日程可通过 scope 指定 this / following / all）。",
    {
      id: S("日程 ID"),
      scope: { type: "string", enum: ["this", "following", "all"], description: "重复日程删除范围" },
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_ensure_calendar_event_notes",
    "为尚无备注正文的日程初始化空正文。",
    {
      id: S("日程 ID"),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 待办（Issue #3） ---------------- */
  tool(
    "tau_list_todo_lists",
    "列出所有待办清单目录。",
    {
      archived: B("筛选归档状态（可选）"),
      limit: I("返回条数", { minimum: 1, maximum: 100 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_create_todo_list",
    "创建一个新的待办清单（color 须属于 Tau 宿主色板，或传 null 清除颜色）。",
    {
      title: S("清单名称"),
      color: { type: ["string", "null"], enum: [...DIRECTORY_COLORS, null], description: "可选宿主色板名称或 null" },
      requestId: S("可选幂等请求 ID"),
    },
    ["title"],
  ),
  tool(
    "tau_update_todo_list",
    "更新待办清单名称或颜色（Tau 0.79.4 插件 API 仅允许 title / color）。",
    {
      id: S("清单 ID"),
      title: S("新名称（可选）"),
      color: { type: ["string", "null"], enum: [...DIRECTORY_COLORS, null], description: "新颜色（宿主色板或 null）" },
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_list_todos",
    "查询待办条目（支持 tasks / occurrences 视图及完成态、清单、关键词、日期筛选）。",
    {
      view: { type: "string", enum: ["tasks", "occurrences"], description: "查询视图，默认 tasks" },
      source: { type: "string", enum: ["all", "todo", "document"], description: "来源，默认 all" },
      completed: B("按完成状态筛选"),
      archived: B("按归档状态筛选"),
      listId: S("按清单 ID 筛选"),
      parentId: S("仅查指定父待办的直接子项"),
      keyword: S("关键词筛选"),
      start: S("开始日期 YYYY-MM-DD（occurrences 视图必填）"),
      end: S("结束日期 YYYY-MM-DD（occurrences 视图必填）"),
      limit: I("返回条数", { minimum: 1, maximum: 100 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_get_todo",
    "读取单条待办详情与 revision。",
    { id: S("待办 ID") },
    ["id"],
  ),
  tool(
    "tau_create_todo",
    "创建一条待办事项（支持优先级、标签、开始/截止日期、子任务、描述、提醒与重复规则）。",
    {
      title: S("待办标题"),
      priority: { type: "string", enum: ["none", "low", "medium", "high"], description: "优先级" },
      tags: A("标签数组"),
      startAt: { type: ["string", "null"], description: "开始日期/时间" },
      dueAt: { type: ["string", "null"], description: "截止日期/时间（YYYY-MM-DD 或带时区 ISO）" },
      parentId: { type: ["string", "null"], description: "父待办 ID" },
      listId: S("所属清单 ID"),
      description: S("可选 Markdown 描述"),
      reminders: A("可选提醒列表", O("{ offsetMs?: number, at?: string }")),
      recurrence: O("可选重复规则"),
      requestId: S("可选幂等请求 ID"),
    },
    ["title"],
  ),
  tool(
    "tau_update_todo",
    "更新待办事项的标题、优先级、标签、日期、父任务、清单或提醒。",
    {
      id: S("待办 ID"),
      title: S("新标题（可选）"),
      priority: { type: "string", enum: ["none", "low", "medium", "high"], description: "优先级" },
      tags: A("标签数组"),
      startAt: { type: ["string", "null"], description: "开始时间或 null" },
      dueAt: { type: ["string", "null"], description: "截止时间或 null" },
      parentId: { type: ["string", "null"], description: "父待办 ID 或 null" },
      listId: S("清单 ID"),
      reminders: A("提醒列表", O("{ offsetMs?: number, at?: string }")),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_set_todo_completed",
    "切换待办事项的完成状态。",
    {
      id: S("待办 ID"),
      completed: B("是否已完成"),
      completedAt: N("可选实际完成时间戳（毫秒）"),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id", "completed"],
  ),
  tool(
    "tau_delete_todo",
    "删除一条待办事项（有子待办时拒绝删除）。",
    {
      id: S("待办 ID"),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_set_todo_recurrence",
    "设置或清除待办的重复规则。",
    {
      id: S("待办 ID"),
      effectiveFrom: S("生效日期 YYYY-MM-DD"),
      rule: { type: ["object", "null"], description: "重复规则对象或 null 清除" },
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id", "effectiveFrom"],
  ),
  tool(
    "tau_set_todo_occurrence_state",
    "更新周期性待办单个实例的完成、跳过或改期状态。",
    {
      id: S("周期实例 ID"),
      completed: B("是否完成"),
      skipped: B("是否跳过"),
      scheduledAt: { type: ["string", "null"], description: "改期时间或 null" },
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),
  tool(
    "tau_ensure_todo_description",
    "为尚无描述正文的待办初始化空描述。",
    {
      id: S("待办 ID"),
      expectedRevision: S("读取时的 revision（可选）"),
    },
    ["id"],
  ),

  /* ---------------- 只读资料（0.83.0） ---------------- */
  tool(
    "tau_list_notebooks",
    "列出当前资料库中的所有 Notebook。",
    {
      limit: I("返回条数", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_get_notebook_resources",
    "列出指定 Notebook 中的资料清单（不含本地路径与正文）。",
    { id: S("Notebook ID") },
    ["id"],
  ),
  tool(
    "tau_list_materials",
    "列出划线、PDF 标注与剪藏材料。",
    {
      limit: I("返回条数", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
    },
  ),
  tool(
    "tau_list_chats",
    "列出 AI 对话会话元信息（不含消息内容）。",
    {
      limit: I("返回条数", { minimum: 1, maximum: 200 }),
      cursor: S("分页游标"),
    },
  ),

  /* ---------------- 表格数据库（方案 B + image/progress/attachment 与两步建表修复） ---------------- */
  tool("tau_table_list", "列出当前资料库中的所有独立数据库与项目内嵌表格。", {}),
  tool(
    "tau_table_read",
    "读取指定数据表的列定义、行数据与视图信息。",
    {
      tableId: N("数据表 tableId"),
      rowLimit: I("最多返回行数（可选）", { minimum: 0 }),
      rowOffset: I("起始行偏移，默认 0", { minimum: 0 }),
      viewId: N("可选视图 ID"),
      includeRaw: B("是否包含原始 rawColumns/rawRows"),
    },
    ["tableId"],
  ),
  tool(
    "tau_table_create",
    "新建一张数据表数据库。支持全部 13 种可写列（text/number/select/multiSelect/date/checkbox/link/star/image/progress/attachment/content-link/relation）；含扩展列时自动执行两步建表。",
    {
      title: S("数据表名称"),
      columns: A("列定义数组", O("{ title, type, isPrimary?, width?, options?, config? }")),
      rows: A("可选初始行数组", O("每项为 {列标题: 值} 或 {cells:{列标题: 值}}")),
      requestId: S("可选幂等请求 ID"),
    },
    ["title", "columns"],
  ),
  tool(
    "tau_table_delete",
    "删除数据表数据库（不可恢复，请先确认）。",
    {
      tableId: N("数据表 tableId"),
      itemId: N("可选 database-item ID"),
    },
    ["tableId"],
  ),
  tool(
    "tau_table_rows_upsert",
    "向普通数据表新增行或按 rowId 局部更新行（单次最多 200 行）。支持 image（字符串 URL / {url,alt?} / 数组，自动补齐唯一 id）、progress（数字或 {current,target}）、attachment、select/multiSelect 自动建选项等全部 13 种可写列。",
    {
      tableId: N("数据表 tableId"),
      rows: A("行写入数组", O("{ rowId?: string, cells: { [列标题或列id]: 值 } }")),
      requestId: S("可选幂等请求 ID"),
    },
    ["tableId", "rows"],
  ),
  tool(
    "tau_table_rows_delete",
    "按 rowId 删除数据表中的一行或多行。",
    {
      tableId: N("数据表 tableId"),
      rowIds: A("要删除的 rowId 数组"),
    },
    ["tableId", "rowIds"],
  ),
  tool(
    "tau_table_columns_add",
    "向普通数据表新增列。支持：text、number、select、multiSelect、date、checkbox、link、star、image、progress、attachment、content-link、relation。",
    {
      tableId: N("数据表 tableId"),
      columns: A("新增列定义数组", O("{ title, type, isPrimary?, width?, options?, config? }")),
      requiredRelationTargets: A("可选关联目标 tableId 列表", { type: "number" }),
    },
    ["tableId", "columns"],
  ),
  tool(
    "tau_table_columns_update",
    "更新列标题、宽度、主列标记或配置（不支持修改列类型）。",
    {
      tableId: N("数据表 tableId"),
      columnId: S("列 id"),
      title: S("新列标题（可选）"),
      width: N("新列宽（可选）"),
      isPrimary: B("是否设为主列（可选）"),
      config: O("新列配置（可选）"),
    },
    ["tableId", "columnId"],
  ),
  tool(
    "tau_table_columns_delete",
    "删除一列或多列（主列不能删除，至少保留一列）。",
    {
      tableId: N("数据表 tableId"),
      columnIds: A("要删除的列 id 列表"),
    },
    ["tableId", "columnIds"],
  ),
  tool(
    "tau_table_view_create",
    "为数据表新建视图。",
    {
      tableId: N("数据表 tableId"),
      name: S("视图名称"),
      type: S("视图类型，默认 table"),
      order: N("排序位置（可选）"),
      config: O("视图配置（可选）"),
    },
    ["tableId"],
  ),
  tool(
    "tau_table_view_update",
    "更新视图名称、类型、排序或配置（默认与现有 config 浅合并；传 replaceConfig=true 可整块替换）。",
    {
      tableId: N("数据表 tableId"),
      viewId: N("视图 ID"),
      name: S("新名称（可选）"),
      type: S("新类型（可选）"),
      order: N("新排序（可选）"),
      config: O("新配置（默认浅合并，避免丢失既有 columnOrder/sorts/filters）"),
      replaceConfig: B("是否整块替换 config（默认 false）"),
    },
    ["tableId", "viewId"],
  ),
  tool(
    "tau_table_view_delete",
    "删除视图（至少保留一个视图）。",
    {
      tableId: N("数据表 tableId"),
      viewId: N("视图 ID"),
    },
    ["tableId", "viewId"],
  ),
  tool(
    "tau_table_view_reorder",
    "重排数据表视图顺序。",
    {
      tableId: N("数据表 tableId"),
      orderedIds: A("按顺序排列的 viewId 数组", { type: "number" }),
    },
    ["tableId", "orderedIds"],
  ),
  tool(
    "tau_table_set_active_view",
    "切换数据表的当前激活视图。",
    {
      tableId: N("数据表 tableId"),
      viewId: { type: ["number", "null"], description: "视图 ID 或 null" },
    },
    ["tableId", "viewId"],
  ),
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
const inFlightRequests = new Map();

function getConfigPath() {
  const override = process.env.TAU_BRIDGE_CONFIG;
  return override && override.trim() ? override.trim() : DEFAULT_CONFIG_PATH;
}

async function readBridgeConfig() {
  const cfgPath = getConfigPath();
  let raw;
  try {
    raw = await readFile(cfgPath, "utf8");
  } catch {
    throw new Error(
      `未找到 Tau MCP 桥接配置文件（${cfgPath}）。请先启动 Tau 客户端，安装并启用「Tau MCP 桥接」插件，并点击允许本机后台运行。`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Tau MCP 桥接配置文件 JSON 格式无效：${cfgPath}`);
  }
  if (!parsed || typeof parsed.port !== "number" || typeof parsed.token !== "string" || !parsed.token) {
    throw new Error(`Tau MCP 桥接配置缺少有效 port 或 token：${cfgPath}`);
  }
  return parsed;
}

async function notifyBridgeCancel(cancelId) {
  try {
    const cfg = await readBridgeConfig();
    await fetch(`http://127.0.0.1:${cfg.port}/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({ id: String(cancelId) }),
    });
  } catch {
    // Best-effort cancellation forwarding
  }
}

async function callBridge(action, params, options = {}) {
  const cfg = await readBridgeConfig();
  const url = `http://127.0.0.1:${cfg.port}/rpc`;
  const controller = options.controller ?? new AbortController();
  const clientRequestId =
    params && typeof params.requestId === "string" && params.requestId.trim()
      ? params.requestId.trim()
      : options.autoRequestId;

  const timer = setTimeout(() => controller.abort(new Error("CLIENT_TIMEOUT")), 28000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({
        action,
        params: params ?? {},
        ...(clientRequestId ? { requestId: clientRequestId } : {}),
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Tau 桥接返回了非 JSON 响应 (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    if (!res.ok || !payload?.ok) {
      const outcome = payload?.outcome;
      const refId = payload?.requestId || payload?.rpcId || clientRequestId;
      if (outcome === "unknown") {
        throw new Error(
          `[OUTCOME: UNKNOWN] ${payload?.error || "请求超时，结果未知。"}` +
            (refId ? `\n可调用 tau_check_request(requestId="${refId}") 核实最终状态；切勿盲目重复创建。` : ""),
        );
      }
      if (outcome === "cancelled") {
        throw new Error(`[OUTCOME: CANCELLED] ${payload?.error || "请求已取消。"}`);
      }
      throw new Error(payload?.error || `Tau 桥接调用失败 (HTTP ${res.status})`);
    }
    return payload.deduplicated
      ? { deduplicated: true, result: payload.result }
      : payload.result;
  } catch (err) {
    // Node 22/24 undici fetch 在 controller.abort(customReason) 时会直接以 customReason reject（name 可能不是 AbortError）
    const isAborted = controller.signal.aborted || (err instanceof Error && err.name === "AbortError");
    if (isAborted) {
      const reasonMsg =
        controller.signal.reason instanceof Error
          ? controller.signal.reason.message
          : String(controller.signal.reason ?? "");
      if (reasonMsg === "MCP_CANCELLED") {
        throw new Error(
          `[OUTCOME: CANCELLED] 请求已被客户端取消（若写入已提交至 Tau 数据库，取消不会回滚）。` +
            (clientRequestId
              ? `如需核实最终状态，请调用 tau_check_request(requestId="${clientRequestId}")。`
              : ""),
        );
      }
      if (clientRequestId) {
        void notifyBridgeCancel(clientRequestId);
      }
      throw new Error(
        `[OUTCOME: UNKNOWN] 请求等待 Tau 桥接超时（28s），写入可能已在前端完成。` +
          (clientRequestId
            ? `请调用 tau_check_request(requestId="${clientRequestId}") 核实状态，切勿盲目重复创建。`
            : "请先核实 Tau 中是否已生成数据再重试。"),
      );
    }
    if (err instanceof Error && /ECONNREFUSED|fetch failed/i.test(err.message)) {
      throw new Error(
        `无法连接 Tau 本地桥接服务（127.0.0.1:${cfg.port}）。请先启动 Tau 并打开当前资料库，确保「Tau MCP 桥接」插件已启用并授权本机后台。`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

let responseMode = "line"; // "line" (MCP stdio default) or "framed" (Content-Length)

function sendJsonRpc(message) {
  const json = JSON.stringify(message);
  if (responseMode === "framed") {
    const body = Buffer.from(json, "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    process.stdout.write(Buffer.concat([header, body]));
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result) {
  if (id === undefined || id === null) return;
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  if (id === undefined || id === null) return;
  sendJsonRpc({
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  });
}

function isWriteAction(action) {
  return /^(create_|update_|delete_|move_|set_|submit_|undo_|ensure_|content_edit|table_create|table_delete|table_rows_|table_columns_|table_view_|table_set_)/.test(
    action,
  );
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (typeof method !== "string") return;

  if (method === "initialize") {
    const requestedVersion =
      params && typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    sendResult(id, {
      protocolVersion: requestedVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "tau-notes-mcp",
        version: SERVER_VERSION,
      },
    });
    return;
  }

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "notifications/cancelled") {
    const cancelId = params && params.requestId !== undefined ? String(params.requestId) : "";
    const entry = cancelId ? inFlightRequests.get(cancelId) : undefined;
    if (entry) {
      entry.controller.abort(new Error("MCP_CANCELLED"));
      void notifyBridgeCancel(entry.bridgeRequestId);
      inFlightRequests.delete(cancelId);
    } else if (cancelId) {
      void notifyBridgeCancel(cancelId);
    }
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })),
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = params && typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params && typeof params.arguments === "object" && params.arguments !== null
        ? params.arguments
        : {};
    const def = TOOL_MAP.get(toolName);
    if (!def) {
      sendResult(id, {
        content: [{ type: "text", text: `未知的 Tau MCP 工具：${toolName}` }],
        isError: true,
      });
      return;
    }

    const controller = new AbortController();
    const explicitReqId =
      typeof toolArgs.requestId === "string" && toolArgs.requestId.trim()
        ? toolArgs.requestId.trim()
        : undefined;
    const bridgeRequestId =
      explicitReqId || (isWriteAction(def.action) ? `mcp-${crypto.randomUUID()}` : undefined);

    const rpcKey = id !== undefined && id !== null ? String(id) : undefined;
    if (rpcKey) {
      inFlightRequests.set(rpcKey, {
        controller,
        bridgeRequestId: bridgeRequestId || rpcKey,
      });
    }

    try {
      const result = await callBridge(def.action, toolArgs, {
        controller,
        autoRequestId: bridgeRequestId,
      });
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      sendResult(id, {
        content: [{ type: "text", text: reason }],
        isError: true,
      });
    } finally {
      if (rpcKey) inFlightRequests.delete(rpcKey);
    }
    return;
  }

  if (id !== undefined && id !== null) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

let incomingBuffer = Buffer.alloc(0);

function drainBuffer() {
  while (incomingBuffer.length > 0) {
    // 跳过前导空白字节（仅 ASCII 空白）
    let start = 0;
    while (
      start < incomingBuffer.length &&
      (incomingBuffer[start] === 0x20 ||
        incomingBuffer[start] === 0x09 ||
        incomingBuffer[start] === 0x0d ||
        incomingBuffer[start] === 0x0a)
    ) {
      start += 1;
    }
    if (start > 0) incomingBuffer = incomingBuffer.subarray(start);
    if (incomingBuffer.length === 0) return;

    // 在 Buffer 层定位 header，避免多字节 UTF-8 被拆包时切片错位，同时兼容多 header
    const peek = incomingBuffer.subarray(0, Math.min(incomingBuffer.length, 32)).toString("ascii");
    if (/^(?:content-length|content-type):/i.test(peek)) {
      responseMode = "framed";
      let sepIdx = incomingBuffer.indexOf(Buffer.from("\r\n\r\n", "ascii"));
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = incomingBuffer.indexOf(Buffer.from("\n\n", "ascii"));
        sepLen = 2;
      }
      if (sepIdx === -1) return;
      const headerText = incomingBuffer.subarray(0, sepIdx).toString("ascii");
      const clMatch = headerText.match(/content-length:\s*(\d+)/i);
      if (!clMatch) {
        incomingBuffer = incomingBuffer.subarray(sepIdx + sepLen);
        sendError(null, -32700, "Parse error: Missing Content-Length header");
        continue;
      }
      const contentLen = Number.parseInt(clMatch[1], 10);
      const headerByteLen = sepIdx + sepLen;
      if (incomingBuffer.length < headerByteLen + contentLen) return;
      const payloadStr = incomingBuffer
        .subarray(headerByteLen, headerByteLen + contentLen)
        .toString("utf8");
      incomingBuffer = incomingBuffer.subarray(headerByteLen + contentLen);
      try {
        const parsed = JSON.parse(payloadStr);
        void handleMessage(parsed);
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const nlIdx = incomingBuffer.indexOf(0x0a);
    if (nlIdx === -1) return;
    const line = incomingBuffer.subarray(0, nlIdx).toString("utf8").trim();
    incomingBuffer = incomingBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    responseMode = "line";
    try {
      const parsed = JSON.parse(line);
      void handleMessage(parsed);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

process.stdin.on("data", (chunk) => {
  incomingBuffer = Buffer.concat([incomingBuffer, chunk]);
  drainBuffer();
});

process.stdin.on("end", () => {
  process.exit(0);
});

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
