import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { getDefaultDataDir, loadSettings, saveSettings } from "./config.mjs";
import {
  auditStaticOverhead,
  findTranscriptById,
  listSessions,
  parseTranscript,
} from "./parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const APP_URI = "ui://context-monitor/app.html";
const APP_MIME_TYPE = "text/html;profile=mcp-app";

function parseDataDirArg(argv) {
  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--data-dir=")) {
      const value = arg.slice("--data-dir=".length).trim();
      if (value) return value;
    }
  }
  return getDefaultDataDir();
}

const DATA_DIR = parseDataDirArg(process.argv);

function formatTokensShort(n) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(2).replace(/\.00$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

export function buildContextSnapshot({ conversationId, includeOverhead = true } = {}) {
  const settings = loadSettings(DATA_DIR);
  const sessions = listSessions(25, settings);

  let target = null;
  if (conversationId) {
    target = findTranscriptById(conversationId);
  }
  if (!target && process.env.ANTIGRAVITY_CONVERSATION_ID) {
    target = findTranscriptById(process.env.ANTIGRAVITY_CONVERSATION_ID);
  }
  if (!target && sessions.length > 0) {
    target = {
      conversationId: sessions[0].conversationId,
      source: sessions[0].source,
      transcriptPath: sessions[0].transcriptPath,
    };
  }

  let activeSession = null;
  if (target && fs.existsSync(target.transcriptPath)) {
    const parsed = parseTranscript(target.transcriptPath, settings);
    activeSession = {
      conversationId: target.conversationId,
      source: target.source,
      isMuted: Boolean(settings.mutedConversations?.[target.conversationId]),
      ...parsed,
    };
  }

  const overhead = includeOverhead ? auditStaticOverhead() : null;

  return {
    activeSession,
    sessions,
    settings,
    overhead,
    generatedAt: new Date().toISOString(),
  };
}

function summarizeSnapshotForModel(snapshot) {
  const s = snapshot.activeSession;
  if (!s) {
    return "Chưa tìm thấy file transcript.jsonl nào trong Antigravity brain để theo dõi.";
  }
  const activeStr = `${formatTokensShort(s.currentContext)} / ${formatTokensShort(s.activeLimit)} (${s.pctOfActive}%)`;
  const hardStr = `${formatTokensShort(s.hardLimit)} (${s.pctOfHard}%)`;
  return [
    `Context Monitor — Phiên "${s.title || s.conversationId}" (${s.model}):`,
    `- Dung lượng hiện tại: ${activeStr} · Trần cứng model: ${hardStr} · Trạng thái: ${s.tier}`,
    `- Cache hit: ${s.cacheHitRate}% · Trung bình tăng: +${formatTokensShort(s.avgBurnPerStep)}/bước · Số lần /compact: ${s.compactionCount}`,
    `- Khuyến nghị hiện tại: ${s.recommendedStrategy}`,
  ].join("\n");
}

function readAppHtml() {
  const overridePath = process.env.CONTEXT_MONITOR_APP_HTML;
  const htmlPath = overridePath || path.join(PLUGIN_ROOT, "dist", "app.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body><p>Context Monitor UI bundle not found. Run npm run build:ui.</p></body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

const TOOLS = [
  {
    name: "open_context_monitor",
    title: "Context Monitor",
    description:
      "Mở bảng theo dõi context window theo thời gian thực (Side Pane / Sidebar / Inline) kèm top bước tốn token và 4 chiến lược xử lý.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "ID cuộc hội thoại cần xem (bỏ trống sẽ tự chọn phiên mới nhất).",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Context Monitor" },
          { type: "global", title: "Context Monitor" },
        ],
      },
    },
  },
  {
    name: "get_context_snapshot",
    title: "Get Context Snapshot",
    description: "App-only polling tool returning fresh transcript metrics and overhead audit.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        includeOverhead: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
  {
    name: "update_monitor_settings",
    title: "Update Monitor Settings",
    description: "App-only tool to update quality threshold limits, alert percentages, or mute state.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: { type: "string" },
        effectiveLimit: { type: "number" },
        useEffectiveLimit: { type: "boolean" },
        warnPct: { type: "number" },
        highPct: { type: "number" },
        criticalPct: { type: "number" },
        autoRefreshSec: { type: "number" },
        muteConversationId: { type: "string" },
        muted: { type: "boolean" },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ["app"] },
    },
  },
];

const server = new Server(
  {
    name: "context-monitor",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: "Context Monitor Dashboard",
      description: "Interactive context window dashboard for Antigravity.",
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: { prefersBorder: false },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readAppHtml(),
        _meta: {
          ui: { prefersBorder: false },
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === "open_context_monitor") {
    const snapshot = buildContextSnapshot({
      conversationId: args?.conversationId,
      includeOverhead: true,
    });
    return {
      content: [{ type: "text", text: summarizeSnapshotForModel(snapshot) }],
      structuredContent: snapshot,
    };
  }

  if (name === "get_context_snapshot") {
    const snapshot = buildContextSnapshot({
      conversationId: args?.conversationId,
      includeOverhead: args?.includeOverhead !== false,
    });
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  }

  if (name === "update_monitor_settings") {
    const { conversationId, ...patch } = args || {};
    saveSettings(DATA_DIR, patch);
    const snapshot = buildContextSnapshot({
      conversationId,
      includeOverhead: true,
    });
    return {
      content: [{ type: "text", text: "settings updated" }],
      structuredContent: snapshot,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
