# Tau MCP 桥接

在本地回环地址 `127.0.0.1` 提供轻量的令牌鉴权 HTTP 桥接服务，配合配套零依赖 Stdio MCP Server（`mcp-server/index.mjs`），让外部 AI 编程助手与 MCP 客户端（如 Claude Desktop、Cursor、Antigravity 等）可以安全地检索、读取、创建并更新你当前正在打开的 Tau 资料库内容。

## 功能亮点

通过标准 MCP 协议向上游 AI 客户端暴露 14 个资料库工具：

- **连接诊断**：`tau_ping`（检查桥接连通性、工作区 ID 与授权状态）
- **文章管理**：`tau_list_articles`、`tau_get_article`、`tau_create_article`、`tau_update_article`
- **卡片笔记**：`tau_list_cards`、`tau_create_card`
- **项目与文档树**：`tau_list_projects`、`tau_create_project`、`tau_get_project_tree`、`tau_create_project_doc`、`tau_get_project_doc`、`tau_update_project_doc`
- **全文与标签检索**：`tau_search_notes`

## 快速开始

### 1. 在 Tau 中启用并授权

1. 在 Tau 插件中心安装并启用 **Tau MCP 桥接**。
2. 首次启动时如弹窗询问**本机后台运行权限**，点击允许。
3. 打开左侧边栏「AI」分组下的 **「Tau MCP 桥接」** 页面，点击一次 **「授予全部读写权限」**（也可按需只在 Tau 数据授权弹窗中开启部分权限）。

### 2. 在外部 MCP 客户端中接入

从插件源码仓库获取配套的零依赖 MCP Server 脚本 `mcp-server/index.mjs`（需 Node.js >= 22.13），并在你的 MCP 客户端配置文件中添加如下服务配置（将 `/path/to/tau-mcp-bridge/mcp-server/index.mjs` 替换为本机实际路径）：

```json
{
  "mcpServers": {
    "tau-notes": {
      "command": "node",
      "args": ["/path/to/tau-mcp-bridge/mcp-server/index.mjs"]
    }
  }
}
```

配置完成后刷新 MCP 连接，保持需要写入的 Tau 资料库窗口处于打开状态即可使用。

## 权限与安全说明

- **数据权限**：插件申请 `articles`、`cards`、`projects`、`documents` 的读写权限，用于响应外部 MCP 客户端的查询、新建与更新请求；所有读写均经 Tau 官方数据接口执行并遵循工作区并发版本校验。
- **本机后台网络（`network`）**：仅绑定本机回环地址 `127.0.0.1`（默认端口 `27124`），不监听局域网或公网，不向任何第三方服务器发送数据。
- **本机后台文件读取/写入（`filesystem`）**：仅用于向当前用户目录 `~/.editor/tau-mcp-bridge.json` 写入监听端口、工作区标识及随机生成的 48 位十六进制 Bearer Token，供本机 MCP Server 读取并完成请求鉴权。
- **令牌轮换**：可在插件状态页随时点击「轮换访问令牌」作废旧令牌。

## 常见问题

- **提示「Tau 插件前端尚未连接」**：请确认需要操作的 Tau 资料库窗口处于打开状态，且已启用本插件并允许后台运行。
- **提示「缺少 Tau 数据访问授权」**：在左侧边栏打开「Tau MCP 桥接」页面，点击「授予全部读写权限」即可。
- **默认端口 27124 被占用怎么办**：后台会自动向上顺延最多 10 个端口并将实际端口写入 `~/.editor/tau-mcp-bridge.json`，无需手动修改配置。
