import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeTier,
  getActiveLimit,
  getDefaultDataDir,
  loadSettings,
  readJsonSafe,
  writeJsonAtomic,
} from "./config.mjs";
import { findTranscriptById, summarizeTranscriptQuick } from "./parser.mjs";

const TIER_RANK = { ok: 0, warn: 1, high: 2, critical: 3 };

function formatTokens(n) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(2).replace(/\.00$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function buildAlertMarkdown({ tier, currentContext, activeLimit, hardLimit, pctOfActive, pctOfHard, cacheHitRate, model }) {
  const tokStr = `${formatTokens(currentContext)} / ${formatTokens(activeLimit)} (${pctOfActive}%)`;
  const hardStr = `${formatTokens(hardLimit)} (${pctOfHard}%)`;

  if (tier === "warn") {
    return [
      `> **Context Monitor — Lưu ý (${tokStr})** · Model \`${model}\` · Trần cứng: ${hardStr} · Cache hit: ${cacheHitRate}%`,
      `> Đã qua ngưỡng khuyến nghị giữ chất lượng cao. Từ lúc này nên **đẩy việc đọc/tìm kiếm file lớn sang Subagent** và tránh dán log dài trực tiếp vào chat. Mở **Context Monitor** ở Side Pane (`+`) để theo dõi chi tiết.`,
    ].join("\n");
  }

  if (tier === "high") {
    return [
      `> **Context Monitor — Nên xử lý (${tokStr})** · Trần cứng: ${hardStr} · Cache hit: ${cacheHitRate}%`,
      `> Chất lượng model thường bắt đầu giảm từ vùng này:`,
      `> - Đang làm dở việc: gõ \`/compact\` để nén hội thoại tại chỗ.`,
      `> - Đã xong 1 mốc: yêu cầu **tạo Handoff** (hoặc bấm **Tạo Handoff ngay** trong Context Monitor) rồi mở chat mới.`,
    ].join("\n");
  }

  return [
    `> **Context Monitor — Sắp đầy (${tokStr})** · Trần cứng: ${hardStr} · Cache hit: ${cacheHitRate}%`,
    `> Ngưỡng báo động! Khuyên dùng ngay: **Tạo Handoff & mở chat mới** để giữ model tỉnh táo, hoặc gõ \`/compact\` nếu buộc phải tiếp tục trên phiên này. Mở **Context Monitor** ở Side Pane (`+`) để soi bước đang ăn nhiều token nhất.`,
  ].join("\n");
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

export async function runHookFromInput(rawInput, dataDir = getDefaultDataDir()) {
  let payload = {};
  try {
    payload = JSON.parse(rawInput || "{}");
  } catch {
    return {};
  }

  const conversationId = payload.conversationId || "default";
  const settings = loadSettings(dataDir);
  if (settings.mutedConversations?.[conversationId]) {
    return {};
  }

  let transcriptPath = payload.transcriptPath;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    const found = findTranscriptById(conversationId);
    transcriptPath = found?.transcriptPath;
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {};
  }

  const quick = summarizeTranscriptQuick(transcriptPath, settings);
  if (!quick.currentContext) {
    return {};
  }

  const effectiveModel = quick.model && quick.model !== "unknown" ? quick.model : payload.modelName || "unknown";
  const { hardLimit, activeLimit } = getActiveLimit(effectiveModel, settings);
  const pctOfActive = activeLimit > 0 ? Number(((quick.currentContext / activeLimit) * 100).toFixed(1)) : 0;
  const pctOfHard = hardLimit > 0 ? Number(((quick.currentContext / hardLimit) * 100).toFixed(1)) : 0;
  const tier = computeTier(pctOfActive, settings);

  const statePath = path.join(dataDir, "hook-state.json");
  const allState = readJsonSafe(statePath, {});
  const prevState = allState[conversationId] || { lastTier: "ok", lastCheckpointStep: -1 };

  const compactionHappened = quick.lastCheckpointStep > (prevState.lastCheckpointStep ?? -1);
  const effectivePrevRank = compactionHappened ? 0 : TIER_RANK[prevState.lastTier] ?? 0;
  const currRank = TIER_RANK[tier] ?? 0;

  if (currRank === 0) {
    if (prevState.lastTier !== "ok" || compactionHappened) {
      allState[conversationId] = { lastTier: "ok", lastCheckpointStep: quick.lastCheckpointStep };
      writeJsonAtomic(statePath, allState);
    }
    return {};
  }

  if (currRank <= effectivePrevRank) {
    return {};
  }

  allState[conversationId] = {
    lastTier: tier,
    lastCheckpointStep: quick.lastCheckpointStep,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(statePath, allState);

  const markdown = buildAlertMarkdown({
    tier,
    currentContext: quick.currentContext,
    activeLimit,
    hardLimit,
    pctOfActive,
    pctOfHard,
    cacheHitRate: quick.cacheHitRate,
    model: effectiveModel,
  });

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

// Run as CLI hook when executed directly.
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    const raw = await readStdin();
    const out = await runHookFromInput(raw);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write("{}");
  }
}
