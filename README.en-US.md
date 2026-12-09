# Tau MCP Bridge

Runs a lightweight, localhost-only (`127.0.0.1`) token-authenticated HTTP bridge alongside a zero-dependency Stdio MCP Server (`mcp-server/index.mjs`), allowing external MCP clients (such as Claude Desktop, Cursor, Antigravity, etc.) to securely search, read, create, and update items in your active Tau workspace.

## Included MCP Tools (14)

- **Diagnostics**: `tau_ping`
- **Articles**: `tau_list_articles`, `tau_get_article`, `tau_create_article`, `tau_update_article`
- **Cards**: `tau_list_cards`, `tau_create_card`
- **Projects & Document Tree**: `tau_list_projects`, `tau_create_project`, `tau_get_project_tree`, `tau_create_project_doc`, `tau_get_project_doc`, `tau_update_project_doc`
- **Search**: `tau_search_notes`

## Quick Start

### 1. Enable and Grant Permissions in Tau

1. Install and enable **Tau MCP Bridge** from the Tau Plugin Center.
2. Allow the local background process permission prompt when asked.
3. Open **Tau MCP Bridge** from the sidebar (under the AI group) and click **Grant All Read/Write Permissions** once.

### 2. Connect Your MCP Client

Use `mcp-server/index.mjs` from the plugin's source repository (requires Node.js >= 22.13) in your MCP client configuration (replace `/path/to/tau-mcp-bridge/mcp-server/index.mjs` with the actual local path):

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

Reload MCP connections in your client and keep your target Tau workspace window open while using the tools.

## Permissions & Security

- **Workspace Data Permissions**: Requests read and write access for `articles`, `cards`, `projects`, and `documents` strictly to execute MCP tool calls through Tau's official plugin data APIs.
- **Local Network (`network`)**: Binds exclusively to `127.0.0.1` (default port `27124`) with Bearer token authentication. No LAN/public exposure and no external telemetry.
- **Local Filesystem (`filesystem`)**: Only writes connection metadata (`port`, `workspaceId`, and a randomly generated 48-hex-character Bearer token) to `~/.editor/tau-mcp-bridge.json` for local MCP client discovery. You can rotate the token anytime from the plugin page.

## Troubleshooting

- **Frontend not ready**: Keep the target Tau workspace window open with the plugin enabled.
- **Missing permissions**: Open **Tau MCP Bridge** in the sidebar and click **Grant All Read/Write Permissions**.
- **Port conflict**: If port `27124` is busy, the bridge automatically probes the next 10 ports and updates `~/.editor/tau-mcp-bridge.json`.
