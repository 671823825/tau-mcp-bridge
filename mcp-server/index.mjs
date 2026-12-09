#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".editor", "tau-mcp-bridge.json");

const TOOLS = [
  {
    name: "tau_ping",
    description: "检查 Tau 桌面端桥接服务连接状态、当前资料库 ID 以及读写权限授权情况。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    action: "ping",
  },
  {
    name: "tau_list_articles",
    description: "列出 Tau 当前资料库中的文章列表（支持按标签过滤、分页和排序）。",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string", description: "按标签前缀筛选（如 '游戏开发'）" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 20" },
        cursor: { type: "string", description: "分页游标" },
        sort: { type: "string", enum: ["updated", "created"], description: "排序方式，默认 updated" },
      },
      additionalProperties: false,
    },
    action: "list_articles",
  },
  {
    name: "tau_get_article",
    description: "按文章 ID 读取 Tau 文章元数据和完整 Markdown 正文。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "文章 ID" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    action: "get_article",
  },
  {
    name: "tau_create_article",
    description: "在 Tau 当前资料库创建一篇新的 Markdown 文章（支持标题、正文和标签）。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "文章标题" },
        markdown: { type: "string", description: "文章 Markdown 正文" },
        tags: { type: "array", items: { type: "string" }, description: "标签数组" },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
    action: "create_article",
  },
  {
    name: "tau_update_article",
    description: "更新 Tau 已有文章的标题、标签、置顶状态或 Markdown 正文（支持整篇替换/末尾追加/开头插入）。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "文章 ID" },
        title: { type: "string", description: "新标题（可选）" },
        tags: { type: "array", items: { type: "string" }, description: "新标签数组（可选，覆盖原标签）" },
        pinned: { type: "boolean", description: "是否置顶（可选）" },
        markdown: { type: "string", description: "新的 Markdown 内容（可选）" },
        mode: {
          type: "string",
          enum: ["replaceAll", "append", "prepend"],
          description: "正文写入模式，默认 replaceAll",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    action: "update_article",
  },
  {
    name: "tau_list_cards",
    description: "列出 Tau 当前资料库中的卡片笔记。",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string", description: "按标签前缀筛选" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 20" },
        cursor: { type: "string", description: "分页游标" },
        sort: { type: "string", enum: ["updated", "created"], description: "排序方式" },
      },
      additionalProperties: false,
    },
    action: "list_cards",
  },
  {
    name: "tau_create_card",
    description: "在 Tau 当前资料库创建一张新的随笔/闪念卡片（支持标签与置顶）。",
    inputSchema: {
      type: "object",
      properties: {
        markdown: { type: "string", description: "卡片 Markdown 内容" },
        tags: { type: "array", items: { type: "string" }, description: "标签数组" },
        pinned: { type: "boolean", description: "是否置顶" },
      },
      required: ["markdown"],
      additionalProperties: false,
    },
    action: "create_card",
  },
  {
    name: "tau_list_projects",
    description: "列出 Tau 当前资料库中的所有知识项目（目录树容器）。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 50" },
        cursor: { type: "string", description: "分页游标" },
      },
      additionalProperties: false,
    },
    action: "list_projects",
  },
  {
    name: "tau_create_project",
    description: "在 Tau 当前资料库创建一个新的知识项目。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "项目名称" },
      },
      required: ["title"],
      additionalProperties: false,
    },
    action: "create_project",
  },
  {
    name: "tau_get_project_tree",
    description: "获取指定 Tau 项目的完整文档树目录结构。",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "项目 ID" },
      },
      required: ["projectId"],
      additionalProperties: false,
    },
    action: "get_project_tree",
  },
  {
    name: "tau_create_project_doc",
    description: "在指定 Tau 项目下创建一篇新的 Markdown 文档（可挂到指定父文档下或根目录）。",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "所属项目 ID" },
        parentId: { type: "string", description: "父文档 ID（省略则挂载到项目根目录）" },
        title: { type: "string", description: "文档标题" },
        markdown: { type: "string", description: "文档 Markdown 正文" },
        tags: { type: "array", items: { type: "string" }, description: "标签数组" },
      },
      required: ["projectId", "title", "markdown"],
      additionalProperties: false,
    },
    action: "create_project_doc",
  },
  {
    name: "tau_get_project_doc",
    description: "按文档 ID 读取 Tau 项目文档元数据及完整 Markdown 正文。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "项目文档 ID" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    action: "get_project_doc",
  },
  {
    name: "tau_update_project_doc",
    description: "更新 Tau 项目文档的标题、标签或 Markdown 正文。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "项目文档 ID" },
        title: { type: "string", description: "新标题（可选）" },
        tags: { type: "array", items: { type: "string" }, description: "新标签数组（可选）" },
        markdown: { type: "string", description: "Markdown 内容（可选）" },
        mode: {
          type: "string",
          enum: ["replaceAll", "append", "prepend"],
          description: "正文写入模式，默认 replaceAll",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    action: "update_project_doc",
  },
  {
    name: "tau_search_notes",
    description: "按关键词在 Tau 当前资料库的文章、卡片和项目文档中检索匹配条目。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词（忽略大小写）" },
        scope: {
          type: "string",
          enum: ["all", "articles", "cards", "documents"],
          description: "检索范围，默认 all",
        },
        tag: { type: "string", description: "附加标签过滤（可选）" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "最多返回条数，默认 20" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    action: "search_notes",
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function getConfigPath() {
  const override = process.env.TAU_BRIDGE_CONFIG;
  return override && override.trim() ? override.trim() : DEFAULT_CONFIG_PATH;
}

async function readBridgeConfig() {
  const cfgPath = getConfigPath();
  let raw;
  try {
    raw = await readFile(cfgPath, "utf8");
  } catch (err) {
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

async function callBridge(action, params) {
  const cfg = await readBridgeConfig();
  const url = `http://127.0.0.1:${cfg.port}/rpc`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 28000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify({ action, params: params ?? {} }),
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
      throw new Error(payload?.error || `Tau 桥接调用失败 (HTTP ${res.status})`);
    }
    return payload.result;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("请求 Tau 桥接超时（28s），请确认 Tau 窗口未卡死且插件已启用。");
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
        version: "1.0.0",
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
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
    const toolArgs = params && typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {};
    const def = TOOL_MAP.get(toolName);
    if (!def) {
      sendResult(id, {
        content: [{ type: "text", text: `未知的 Tau MCP 工具：${toolName}` }],
        isError: true,
      });
      return;
    }

    try {
      const result = await callBridge(def.action, toolArgs);
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      sendResult(id, {
        content: [{ type: "text", text: reason }],
        isError: true,
      });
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
    // Strip leading whitespace/newlines for line-delimited mode check
    const asText = incomingBuffer.toString("utf8");
    const trimmedStart = asText.replace(/^\s+/, "");
    if (!trimmedStart) {
      incomingBuffer = Buffer.alloc(0);
      return;
    }

    if (/^Content-Length:\s*\d+/i.test(trimmedStart)) {
      responseMode = "framed";
      const headerMatch = asText.match(/Content-Length:\s*(\d+)\r?\n\r?\n/i);
      if (!headerMatch || headerMatch.index === undefined) return;
      const contentLen = Number.parseInt(headerMatch[1], 10);
      const headerByteLen = Buffer.byteLength(asText.slice(0, headerMatch.index + headerMatch[0].length), "utf8");
      if (incomingBuffer.length < headerByteLen + contentLen) return;
      const payloadStr = incomingBuffer.slice(headerByteLen, headerByteLen + contentLen).toString("utf8");
      incomingBuffer = incomingBuffer.slice(headerByteLen + contentLen);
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
    const line = incomingBuffer.slice(0, nlIdx).toString("utf8").trim();
    incomingBuffer = incomingBuffer.slice(nlIdx + 1);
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
