# Tau MCP Bridge

Connect your local **Tau workspace** to external AI tools (Claude Desktop, Cursor, Codex, Antigravity, etc.).  
Once set up, you can use natural language to **search/edit notes, generate flashcards, manage calendar & todos, and organize whiteboards**. This plugin uses official Tau Plugin SDK APIs only and isolates connections and tokens per workspace.

## What It Can Do

| Area | What Your AI Can Do |
| :--- | :--- |
| **Notes & Knowledge Base** | Search, read, create, block-level edit (preserving rich-text formatting), move, and delete articles, cards, and project docs |
| **Native Flashcards** | Manage decks and create single/batch Q&A, choice, true/false, and cloze (`{{c1::answer}}`) cards with resumable deduplication on interruption (card reading and review actions pending Plugin Center permission rollout) |
| **Calendar & Todos** | Manage calendars, events, todo lists, tasks, completion toggles, and recurrence rules |
| **Whiteboards & Read-Only Sources** | List/create/delete whiteboards, and inspect notebooks, materials/highlights, and AI chat session metadata |
| **Multi-Workspace Isolation** | Dedicated localhost port, random Bearer token, and config file per workspace; explicit workspace binding via `tau_list_workspaces` / `tau_select_workspace` prevents cross-workspace drift |

> **Note**: Capabilities not yet exposed by the official Tau Plugin SDK (such as data tables) are not included and will be reconsidered once official SDK support is available.  
> **Requirements**: Tau Desktop **≥ 0.79.4** · **Node.js ≥ 22.13** · Keep your target Tau workspace open while using MCP tools.

---

## Data Flow & Privacy Notice (Important)

When using this plugin with an external AI client, data flows through two distinct segments:

1. **Tau Plugin ↔ Local MCP Script (Localhost Loopback Only)**:
   - The plugin backend binds strictly to `127.0.0.1` and never transmits your notes directly to any remote server.
   - Each workspace stores its own connection config under `~/.editor/tau-mcp-bridge/workspaces/` restricted to current-user read/write permissions (using `icacls.exe` via the official Tau backend process tool API on Windows, and `0600` on macOS/Linux).
2. **Local MCP Script ↔ External AI Client ↔ AI Model Provider**:
   - When you invoke `tau_*` tools from an external AI client (such as Claude Desktop, Cursor, Codex, or Antigravity), the note, flashcard, calendar, or todo content returned by those tools enters that client's conversation context.
   - If your external AI client is configured with a **cloud LLM provider** (e.g., Anthropic, OpenAI, Google), that context is sent by the external AI client to the configured provider according to the client's and provider's privacy policies.
   - If you want your workspace data to never leave your machine, pair the MCP server with a **local-only LLM** and grant only the minimal permission groups you need.

---

## Quick Start (3 Steps)

### Step 1: Enable the Plugin in Tau

1. Install and enable **Tau MCP Bridge** from the Tau Plugin Center.
2. When prompted for **local background execution permission**, click **Allow** (used to run the localhost bridge, write per-workspace config files, and invoke `icacls.exe` on Windows via the official backend process SDK to lock down config ACLs).

### Step 2: Grant Workspace Permissions

Open **AI → Tau MCP Bridge** in the Tau sidebar:
- Confirm the page shows your workspace ID and **`Listening on 127.0.0.1:<port> · Frontend ready`** (displayed in the plugin UI as `监听 127.0.0.1:<port> · 前端执行器已就绪`);
- Grant permissions by group (`授权本组`) or click **Grant All Permissions** (`一键授予全部权限`).

### Step 3: Paste This Prompt into Your AI Tool (Pinned Version Setup)

To avoid supply-chain drift from mutable branches, always download the MCP script from the **pinned release tag (`v1.2.0`)** matching this plugin version (or download from GitHub Release `v1.2.0` and verify `SHA256SUMS.txt`):

~~~text
Please connect my local Tau Notes MCP server (Tau MCP Bridge pinned release v1.2.0) by following these steps:
1. Check my local Node.js version (requires >= 22.13; let me know if I need to upgrade).
2. Download the zero-dependency MCP stdio server script from the pinned tag v1.2.0 (do NOT use the mutable main branch; create parent directories if needed):
   - Pinned URL: https://raw.githubusercontent.com/671823825/tau-mcp-bridge/v1.2.0/mcp-server/index.mjs
   - Or direct Release asset: https://github.com/671823825/tau-mcp-bridge/releases/download/v1.2.0/tau-mcp-server-v1.2.0.mjs
   - Release checksums: https://github.com/671823825/tau-mcp-bridge/releases/tag/v1.2.0 (verify the SHA-256 of `tau-mcp-server-v1.2.0.mjs` in `SHA256SUMS.txt`)
   - Save path: ~/.editor/tau-mcp-server/index.mjs (on Windows: C:\Users\<my-username>\.editor\tau-mcp-server\index.mjs)
   - Verify SERVER_VERSION inside the script is "1.2.0" (and optionally verify against SHA256SUMS.txt from the release).
3. Add a `tau-notes` stdio server to your MCP configuration file (optionally set TAU_WORKSPACE_ID in env to pin a specific workspace):
   {
     "mcpServers": {
       "tau-notes": {
         "command": "node",
         "args": ["<absolute path to the saved index.mjs>"]
       }
     }
   }
4. Check whether an active workspace config exists under `~/.editor/tau-mcp-bridge/workspaces/`; if not, remind me to open Tau and enable the "Tau MCP Bridge" plugin and its background permission.
5. Tell me how to reload/restart your client to apply the MCP config, then call `tau_ping` to verify connectivity, bound workspace, and permissions.
~~~

<details>
<summary>Prefer manual MCP JSON configuration? Click to expand</summary>

Download the pinned [mcp-server/index.mjs (v1.2.0)](https://raw.githubusercontent.com/671823825/tau-mcp-bridge/v1.2.0/mcp-server/index.mjs) (or download from [GitHub Release v1.2.0](https://github.com/671823825/tau-mcp-bridge/releases/tag/v1.2.0) and verify `SHA256SUMS.txt`), then add:

```json
{
  "mcpServers": {
    "tau-notes": {
      "command": "node",
      "args": ["/path/to/index.mjs"],
      "env": {
        "TAU_WORKSPACE_ID": "optional: target workspace ID"
      }
    }
  }
}
```

</details>

---

## Next Steps After Configuration

1. **Reload your MCP client**: Restart your AI tool (or refresh its MCP server list) and confirm the `tau_*` tools (67 tools total, including 6 flashcard reading/review tools paused until Plugin Center enables those permissions) appear.
2. **Run a quick connectivity test**: Ask your AI to **call `tau_ping`**.
   - If only one workspace is open, the session pins to it automatically and reports `connected: true`.
   - If multiple workspaces are open, call `tau_list_workspaces` and then `tau_select_workspace` to explicitly bind the target workspace.
3. **Start using natural language**, for example:
   - *"Search my Tau notes about project retrospectives and add two conclusions to section 3."*
   - *"Generate 10 cloze and Q&A flashcards in my Study deck from my latest article."*
   - *"Add this week's plan to my Tau todo list and schedule Friday's review on my calendar."*

---

## Security & FAQ

- **Multi-workspace isolation**: Each workspace binds its own localhost port, independent random Bearer token, and isolated config file under `~/.editor/tau-mcp-bridge/workspaces/`. Every RPC and cancel request validates `X-Tau-Workspace-Id`. Once bound, continuous operations stay pinned to that workspace and never silently drift when you open, switch, or close other workspaces.
- **Safe writes & partial-commit protection**:
  - Replacement operations (`replace_text`, `replaceText`, `replace_block`, `replace_section`) reject missing replacement arguments instead of deleting existing content;
  - Full-body `replaceAll` requires a matching `contentRevision`;
  - Combined metadata + content updates automatically attempt a conditional metadata rollback if the content write fails, or return an explicit `[OUTCOME: PARTIAL_COMMIT]` with the latest metadata revision if rollback cannot complete;
  - Interrupted batch flashcard creation records progress by `requestId` so retrying with the same `requestId` resumes remaining cards without duplicating already-created cards;
  - Deleted notes can be restored within 7 days in Tau plugin details.
- **Connection or permission errors**: Confirm the bound workspace window is open, then open **Tau MCP Bridge** in the sidebar to refresh or grant permission groups, or call `tau_select_workspace` to switch explicitly.
- **Known limitations (Tau 0.79.4)**: `tau_update_whiteboard` cannot modify metadata on newly created document-session whiteboards yet (edit in Tau directly; list/create/delete work normally). Flashcard reading and review scoring (`flashcards:readCards` / `flashcards:review`) are paused until Tau Plugin Center rolls out those permissions. Data table actions await official SDK support.

---

## Feedback & Bug Reports

- **Feature requests & bug reports**: Please open a GitHub Issue with your Tau version, error details, and reproduction steps:  
  https://github.com/671823825/tau-mcp-bridge/issues
- **Urgent requests / critical bugs**: Email `671823825@qq.com`.
