# Tau MCP 桥接（Tau MCP Bridge）

把你的 **Tau 本地资料库** 接入外部 AI 工具（Claude Desktop、Cursor、Codex、Antigravity 等）。  
配好后，你可以直接用自然语言让 AI 帮你**查笔记、精准改文章、做闪卡、排日程、记待办、管理白板**。本插件仅使用 Tau 官方插件 SDK，按资料库独立隔离连接与访问令牌。

## 能做什么

| 场景 | AI 可以帮你做的事 |
| :--- | :--- |
| **笔记与知识库** | 检索、读取、新建、局部块级精准编辑（保留原有排版格式）、移动与删除文章 / 卡片 / 项目文档 |
| **原生闪卡** | 建卡组、单张/批量生成问答 / 选择 / 判断 / 填空（`{{c1::答案}}`）闪卡，支持中断后按原 `requestId` 断点续建防重复（读卡与复习评分待插件中心开放权限后恢复） |
| **日历与待办** | 管理日历与日程、待办清单与任务、切换完成态与重复规则 |
| **白板与只读资料** | 读写白板列表与新建/删除，查看 Notebook 资料清单、划线/剪藏材料与对话列表 |
| **多资料库隔离** | 每个资料库独立端口与独立随机令牌；支持 `tau_list_workspaces` / `tau_select_workspace` 显式绑定目标资料库，防止跨库误操作 |

> **说明**：表格数据库等 Tau 官方插件 SDK 尚未开放的能力暂不提供，待官方 SDK 开放后跟进支持。  
> **要求**：Tau 桌面版 **≥ 0.79.4** · 本机 **Node.js ≥ 22.13** · 使用时保持目标 Tau 资料库处于打开状态。

---

## 数据流向与隐私说明（请务必阅读）

使用本插件连接外部 AI 客户端时，数据流向分为两段：

1. **Tau 插件 ↔ 本机 MCP 脚本（仅本机回环）**：
   - 本插件后台仅监听本机回环地址 `127.0.0.1`，不向任何远程服务器发送或上传你的资料库数据；
   - 每个资料库的本地连接配置文件保存在 `~/.editor/tau-mcp-bridge/workspaces/`，自动收紧为仅当前系统用户可读写（Windows 上通过官方后台工具机制调用 `icacls.exe` 收紧 ACL，macOS/Linux 使用 `0600` 权限）。
2. **本机 MCP 脚本 ↔ 外部 AI 客户端 ↔ 大模型服务商**：
   - 当你在 Claude Desktop、Cursor、Codex、Antigravity 等外部 AI 工具中触发 `tau_*` 工具时，工具返回的笔记、闪卡、日历或待办内容会进入该外部 AI 客户端的对话上下文；
   - 若你的外部 AI 客户端接入的是**云端大模型服务商**（如 Anthropic、OpenAI、Google 等），这些上下文内容将由该外部 AI 客户端发送至对应模型服务端处理，其数据留存与隐私策略遵循你所使用的外部 AI 客户端及模型服务商的隐私政策；
   - 如希望笔记内容完全不出本机，请配合**纯本地运行的大模型**使用，并在插件页面中仅按需授予最小必要权限分组。

---

## 快速上手（3 步）

### 第 1 步：在 Tau 中启用插件

1. 在 Tau「插件中心」安装并启用 **Tau MCP 桥接**。
2. 首次启用弹出**「本机后台运行权限」**时，点击 **允许**（用于启动本机回环服务、写入隔离配置文件及在 Windows 上通过 `icacls.exe` 收紧配置文件权限）。

### 第 2 步：授予资料库权限

打开 Tau 左侧边栏 **「AI → Tau MCP 桥接」** 页面：
- 确认状态显示当前资料库 ID、`监听 127.0.0.1:<端口> · 前端执行器已就绪`；
- 按需要点击单个分组的 **「授权本组」**，或直接点 **「一键授予全部权限」**。

### 第 3 步：复制下方提示词发给你的 AI 工具（固定版本安装）

为避免浮动分支变更带来供应链风险，请始终下载与当前插件一致的**固定版本标签（`v1.2.0`）**脚本，或直接从 GitHub Release `v1.2.0` 附件下载并核对 `SHA256SUMS.txt`：

~~~text
请帮我接入本地 Tau 笔记的 MCP 服务（Tau MCP Bridge 固定版本 v1.2.0），按以下步骤执行：
1. 检查本机 Node.js 版本（需要 >= 22.13，如不足请提醒我升级）。
2. 从 GitHub 固定版本标签 v1.2.0 下载零依赖 MCP 脚本到本地固定位置（不存在目录请自动创建，切勿使用浮动 main 分支）：
   - 固定版本地址：https://raw.githubusercontent.com/671823825/tau-mcp-bridge/v1.2.0/mcp-server/index.mjs
   - 或从 GitHub Release v1.2.0 附件直链下载：https://github.com/671823825/tau-mcp-bridge/releases/download/v1.2.0/tau-mcp-server-v1.2.0.mjs
   - 校验文件（GitHub Release v1.2.0）：https://github.com/671823825/tau-mcp-bridge/releases/tag/v1.2.0（核对 SHA256SUMS.txt 中 `tau-mcp-server-v1.2.0.mjs` 的 SHA-256 摘要）
   - 保存路径：~/.editor/tau-mcp-server/index.mjs（Windows 为 C:\Users\<我的用户名>\.editor\tau-mcp-server\index.mjs）
   - 下载后请核验脚本内 SERVER_VERSION 为 "1.2.0"，并可对照 Release 中的 SHA256SUMS.txt 核验摘要。
3. 在你当前工具的 MCP 配置文件中添加名为 `tau-notes` 的 stdio 服务（若需固定绑定某资料库，可在 env 中加 TAU_WORKSPACE_ID）：
   {
     "mcpServers": {
       "tau-notes": {
         "command": "node",
         "args": ["<上一步保存的 index.mjs 绝对路径>"]
       }
     }
   }
4. 检查本机资料库配置目录 `~/.editor/tau-mcp-bridge/workspaces/` 下是否存在活跃连接文件；如不存在，提醒我先打开 Tau 并启用「Tau MCP 桥接」插件及后台权限。
5. 完成后告诉我如何重载/重启当前工具使 MCP 生效，并在生效后帮我调用一次 `tau_ping` 验证连接、绑定资料库和权限状态。
~~~

<details>
<summary>如果你习惯手动配置 MCP JSON，点此展开</summary>

先从固定标签下载 [mcp-server/index.mjs (v1.2.0)](https://raw.githubusercontent.com/671823825/tau-mcp-bridge/v1.2.0/mcp-server/index.mjs)（或从 [GitHub Release v1.2.0](https://github.com/671823825/tau-mcp-bridge/releases/tag/v1.2.0) 下载并核对 `SHA256SUMS.txt`）到本地固定路径，再在 MCP 客户端配置文件中加入：

```json
{
  "mcpServers": {
    "tau-notes": {
      "command": "node",
      "args": ["/你的路径/index.mjs"],
      "env": {
        "TAU_WORKSPACE_ID": "可选：填目标资料库 ID 固定绑定"
      }
    }
  }
}
```

</details>

---

## 配置完成后的后续步骤

1. **重载 MCP 客户端**：保存配置后重启你的 AI 工具（或在设置中刷新 MCP 服务列表），确认出现 `tau_*` 工具（共 67 个，其中 6 个闪卡读卡/复习工具待 Tau 插件中心开放对应权限后启用）。
2. **先做一次连通测试**：直接对 AI 说 **「调用 `tau_ping` 检查 Tau 连接和权限」**。
   - 若本机只打开了 1 个资料库，会话会自动锁定绑定该资料库并显示 `connected: true`；
   - 若同时打开了多个资料库，请调用 `tau_list_workspaces` 查看在线资料库，再用 `tau_select_workspace` 显式绑定目标资料库。
3. **直接用自然语言开始用**，例如：
   - *“帮我在 Tau 里搜一下关于项目复盘的笔记，把第三节补充两条结论”*
   - *“根据我刚才那篇文章，在「考研」卡组里生成 10 张填空和问答闪卡”*
   - *“把本周学习计划写成 Tau 待办，并把周五晚上的复盘加到日历里”*

---

## 安全与常见问题

- **多资料库严格隔离**：每个资料库拥有独立的本地回环端口、独立随机 Bearer Token 与独立配置文件（`~/.editor/tau-mcp-bridge/workspaces/<hash>.json`），服务端每次请求都会校验 `X-Tau-Workspace-Id`。一旦 MCP 会话绑定某个资料库，即使后续打开、切换或关闭其他资料库，也绝不会静默漂移到其他资料库。
- **防误删、防覆盖与断点续建**：
  - 正文替换操作（`replace_text` / `replaceText` / `replace_block` / `replace_section`）缺失替换参数时直接报错拦截，绝不隐式删除原文；
  - 整篇替换强制校验 `contentRevision` 防并发覆盖；
  - 元数据与正文同时修改时若正文写入失败，会自动尝试按新修订回滚元数据，若回滚未成功则返回明确的 `[OUTCOME: PARTIAL_COMMIT]` 与最新 `revision`；
  - 批量制卡中途取消或超时会保留已创建进度，使用同一 `requestId` 重试时自动跳过已创建卡片，杜绝重复创建；
  - 删除的笔记可在 Tau 插件详情页 7 天内恢复。
- **提示「无法连接」或「权限不足」**：确认目标资料库窗口处于打开状态，打开侧边栏「Tau MCP 桥接」页点一次 **「连接后台 / 刷新状态」** 或补授对应分组权限；若之前绑定的资料库已切换，可调用 `tau_select_workspace` 显式切换。
- **已知限制（Tau 0.79.4）**：新版文档会话白板暂不支持通过 `tau_update_whiteboard` 修改元信息，需在 Tau 内直接编辑（新增/列表/删除不受影响）；闪卡读卡与复习评分（`flashcards:readCards` / `flashcards:review`）待 Tau 插件中心同步权限白名单后恢复；表格数据库待官方插件 SDK 开放后支持。

---

## 意见反馈与 Bug 提交

- **常规建议 / Bug 反馈**：欢迎在 GitHub 仓库提交 Issue，附上 Tau 版本、报错信息及复现步骤：  
  https://github.com/671823825/tau-mcp-bridge/issues
- **紧急联系**：如有紧急功能需求或严重影响使用的问题，可邮件联系 `671823825@qq.com`。
