# Tau MCP Bridge

Connect your local **Tau workspace** securely to external AI tools (Claude Desktop, Cursor, Codex, Antigravity, etc.).  
Once set up, you can use natural language to **search/edit notes, generate flashcards, manage calendar & todos, and maintain data tables**—all over localhost-only communication with zero third-party servers.

## What It Can Do

| Area | What Your AI Can Do |
| :--- | :--- |
| **Notes & Knowledge Base** | Search, read, create, block-level edit (preserving rich-text formatting), move, and delete articles, cards, and project docs |
| **Native Flashcards** | Manage decks and create single/batch Q&A, choice, true/false, and cloze (`{{c1::answer}}`) cards (card reading and review actions pending Plugin Center permission rollout) |
| **Calendar & Todos** | Manage calendars, events, todo lists, tasks, completion toggles, and recurrence rules |
| **Data Tables** | Create tables (all 13 writable column types including image, progress, attachment), edit rows, columns, and views |
| **Whiteboards & Read-Only Sources** | List/create/delete whiteboards, and inspect notebooks, materials/highlights, and AI chat session metadata |

> **Requirements**: Tau Desktop **≥ 0.79.4** · **Node.js ≥ 22.13** · Keep Tau open while using MCP tools.

---

## Quick Start (3 Steps)

### Step 1: Enable the Plugin in Tau

1. Install and enable **Tau MCP Bridge** from the Tau Plugin Center.
2. When prompted for **local background execution permission**, click **Allow**.

### Step 2: Grant Workspace Permissions

Open **AI → Tau MCP Bridge** in the Tau sidebar:
- Confirm the status shows **`Listening on 127.0.0.1:27124`** and frontend executor ready;
- Grant permissions by group or click **Grant All Permissions**.

### Step 3: Paste This Prompt into Your AI Tool (Auto Setup)

Copy and send the prompt below to **Cursor / Claude Code / Codex / Antigravity** (or any MCP-capable coding agent) to configure everything automatically:

~~~text
Please connect my local Tau Notes MCP server (Tau MCP Bridge v1.1.1) by following these steps:
1. Check my local Node.js version (requires >= 22.13; let me know if I need to upgrade).
2. Download the zero-dependency MCP stdio server script to a stable local path (create directories if needed):
   - URL: https://raw.githubusercontent.com/671823825/tau-mcp-bridge/main/mcp-server/index.mjs
   - Save path: ~/.editor/tau-mcp-server/index.mjs (on Windows: C:\Users\<my-username>\.editor\tau-mcp-server\index.mjs)
3. Add a `tau-notes` stdio server to your MCP configuration file:
   {
     "mcpServers": {
       "tau-notes": {
         "command": "node",
         "args": ["<absolute path to the saved index.mjs>"]
       }
     }
   }
4. Check whether `~/.editor/tau-mcp-bridge.json` exists; if not, remind me to open Tau and enable the "Tau MCP Bridge" plugin and its background permission.
5. Tell me how to reload/restart your client to apply the MCP config, then call `tau_ping` to verify connectivity and permissions.
~~~

<details>
<summary>Prefer manual MCP JSON configuration? Click to expand</summary>

Download [mcp-server/index.mjs](https://raw.githubusercontent.com/671823825/tau-mcp-bridge/main/mcp-server/index.mjs) to a local path and add:

```json
{
  "mcpServers": {
    "tau-notes": {
      "command": "node",
      "args": ["/path/to/index.mjs"]
    }
  }
}
```

</details>

---

## Next Steps After Configuration

1. **Reload your MCP client**: Restart your AI tool (or refresh its MCP server list) and confirm the `tau_*` tools (79 tools) appear.
2. **Run a quick connectivity test**: Ask your AI to **call `tau_ping`** and check that `connected: true`.
3. **Start using natural language**, for example:
   - *"Search my Tau notes about project retrospectives and add two conclusions to section 3."*
   - *"Generate 10 cloze and Q&A flashcards in my Study deck from my latest article."*
   - *"Add this week's plan to my Tau todo list and schedule Friday's review on my calendar."*
   - *"Create a Tau data table with Name, Cover Image, and Progress columns."*

---

## Security & FAQ

- **Localhost only**: Binds strictly to `127.0.0.1` (default port `27124`, auto-increments on conflict), requires a random Bearer token, and restricts `~/.editor/tau-mcp-bridge.json` to current-user read/write permissions.
- **Safe writes**: Full-body `replaceAll` requires a matching `contentRevision`; writes support `requestId` deduplication and cancellation; deleted notes can be restored within 7 days in Tau plugin details (**table deletions are permanent**).
- **Connection or permission errors**: Make sure Tau is open, then open **Tau MCP Bridge** in the sidebar to reconnect or grant missing permission groups.
- **Known limitation (Tau 0.79.4)**: `tau_update_whiteboard` cannot modify metadata on newly created document-session whiteboards yet; edit those in Tau directly (list/create/delete work normally). Flashcard reading and review scoring (`flashcards:readCards` / `flashcards:review`) are paused until Tau Plugin Center rolls out those permissions (deck management and card creation work normally).

---

## Feedback & Bug Reports

- **Feature requests & bug reports**: Please open a GitHub Issue with your Tau version, error details, and reproduction steps:  
  https://github.com/671823825/tau-mcp-bridge/issues
- **Urgent requests / critical bugs**: For urgent feature requests or issues that severely impact usage, email **671823825@qq.com** (emergency fixes will be prioritized as needed).
