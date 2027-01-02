# 更新日志

## 1.2.0

- **仅使用官方插件能力**：移除了不经官方 SDK 的表格数据库功能，等待 Tau 官方插件 SDK 开放相关能力后再行支持。
- **完善 Windows 权限配置方式**：补充声明本机后台进程能力与 `icacls.exe` 工具，统一通过官方后台机制收紧本机连接配置文件的访问权限。
- **多资料库连接隔离**：每个资料库使用独立的本地端口、访问令牌与配置文件，不再互相覆盖；新增 `tau_list_workspaces` 与 `tau_select_workspace`，连续操作始终绑定同一目标资料库，不会在切换或同时打开多个资料库时串库。
- **修复正文替换误删问题**：在 `replace_text` / `replace_block` / `replace_section` 缺少替换内容参数时直接提示报错，避免误将原文删除。
- **修复批量制卡与双阶段更新异常**：批量制卡中途取消或超时后使用同一 `requestId` 重试将跳过已创建卡片，避免重复创建；同时修改笔记标题/标签与正文时，若正文写入失败会自动尝试回滚元数据，回滚未成功时明确返回部分提交状态与最新修订号。
- **固定脚本版本与补充隐私说明**：说明文档中的 MCP 脚本下载地址改为固定版本标签 `v1.2.0`，并在说明页与插件页面明确披露数据经外部 AI 客户端流向对应大模型服务商的隐私边界。

## 1.1.1

### 兼容 Tau 插件中心提审与全量升级汇总

- **插件中心权限兼容**：暂缓声明 Tau 插件中心线上暂未开放的 `flashcards:readCards` 与 `flashcards:review` 权限（保留 `flashcards:read` / `flashcards:write`，卡组读写与单张/批量制作原生闪卡不受影响），待插件中心升级权限白名单后立即恢复读卡与复习评分工具。
- **安全与可靠性（Issue #1）**：整篇替换强制校验 `contentRevision` 防静默覆盖；写前严格枚举校验；`~/.editor/tau-mcp-bridge.json` 原子写与仅当前用户读写权限收紧；超时返回 `unknown`、取消转发、`requestId` 幂等去重与 `tau_check_request`。
- **全能力升级（Issue #2 / #3）**：升级至 `@xiongtao.xt/tau-plugins@0.83.0`（要求 Tau 桌面版 ≥ 0.79.4），新增原生闪卡卡组与制卡、日历/日程与待办/清单全 CRUD、保留富文本结构的块级精准读写、白板与只读资料接口。

## 1.1.0

### 安全与可靠性修复（对应 Issue #1）

- **并发修订保护**：`tau_update_article` / `tau_update_card` / `tau_update_project_doc` / `tau_content_edit` 整篇替换（`replaceAll`）强制要求传入读取时获得的 `contentRevision` 并直接执行条件写入，严禁静默覆盖并发修改；其余模式也支持传入 `expectedRevision` / `contentRevision`。
- **写前严格枚举校验**：显式传入未知 `mode` / `operation` / `scope` / `sort` / `rating` 等枚举值时，在任何元数据或正文写入发生前立即报错（禁止静默退化为整篇替换）。
- **令牌配置文件权限收紧与原子写**：配置文件改为「同目录临时文件 → 收紧权限 → 原子 `rename` 覆盖」。
- **超时 `unknown` 语义、取消传递与幂等去重**：后台超时返回 `outcome: "unknown"`（不误报为未写入）并向前端发送 `bridge.cancel`；MCP Server 转发 `notifications/cancelled` 至 `POST /cancel`；新增 `tau_check_request` 查询后台请求账本；所有写入支持 `requestId` 幂等去重与参数指纹冲突检测（409）。

### 新增功能（Issue #2、Issue #3）

- **原生闪卡能力**：新增卡组读写与单张/批量创建（`prompt`/`detail` 支持直接传字符串自动转 Slate 节点）。
- **日历与待办全能力**：新增日历目录与日程、待办清单与条目的完整增删改查、完成状态切换、重复规则与周期实例状态更新。
- **笔记/文档/白板/只读资料补齐**：新增卡片读改删、文章/项目/文档删改移、白板 CRUD、Notebook/资料/对话只读查询，以及保留富文本格式与 `contracts` 的块级精准读写（`tau_content_read` / `tau_content_edit`）。
- **按功能域分组授权页**：状态页按「笔记与文档 / 白板 / 闪卡 / 日历与待办 / 只读资料」分组展示权限状态，支持一键全授或按组授权。

### 已知宿主限制（Tau 0.79.4）

- `tau_update_whiteboard`：Tau `0.79.4` 已将新建白板升级为文档会话模型，其宿主 `whiteboards.update` 会返回 `WHITEBOARD_DOCUMENT_WRITE_REQUIRED`（本插件已转换为清晰中文提示）；待 Tau 宿主升级开放文档会话白板元信息写入后即可自动生效。

## 1.0.0

- 初始发布：在侧边栏「AI」分组提供「Tau MCP 桥接」状态与权限管理页面。
- 支持通过本机回环令牌通道连接外部 MCP 客户端，安全检索和读写当前 Tau 资料库中的文章、卡片、项目及项目文档。
- 提供一键授予全部读写权限、后台连接状态查看、调用日志追踪与访问令牌轮换功能。
