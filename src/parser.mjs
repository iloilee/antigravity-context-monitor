import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeTier, DEFAULT_SETTINGS, getActiveLimit } from "./config.mjs";

const TIER_STRATEGY = {
  ok: "none",
  warn: "subagent_and_hygiene",
  high: "compact_or_handoff",
  critical: "urgent_handoff",
};

/** Return existing Antigravity brain directories across App and IDE. */
export function getBrainRoots(homeDir = os.homedir()) {
  const candidates = [
    { source: "antigravity", dir: path.join(homeDir, ".gemini", "antigravity", "brain") },
    { source: "antigravity-ide", dir: path.join(homeDir, ".gemini", "antigravity-ide", "brain") },
  ];
  return candidates.filter((entry) => fs.existsSync(entry.dir));
}

/** Extract clean, short title from USER_INPUT content. */
export function extractUserPromptTitle(content) {
  if (!content) return "";
  let text = String(content);
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > 72 ? `${text.slice(0, 69)}...` : text;
}

function parseJsonLine(line) {
  if (!line || !line.trim()) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function summarizeToolCalls(toolCalls = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
  return toolCalls.map((tc) => {
    const name = tc?.name || "unknown_tool";
    const args = tc?.args && typeof tc.args === "object" ? tc.args : {};
    let detail = "";
    const targetPath = args.Path || args.path || args.file || args.DirectoryPath;
    if (typeof targetPath === "string" && targetPath) {
      const cleaned = targetPath.replace(/^"+|"+$/g, "");
      detail = path.basename(cleaned);
    } else if (typeof args.CommandLine === "string" && args.CommandLine) {
      detail = args.CommandLine.replace(/^"+|"+$/g, "").replace(/\s+/g, " ").trim().slice(0, 36);
    } else if (typeof args.query === "string" && args.query) {
      detail = args.query.replace(/^"+|"+$/g, "").slice(0, 36);
    } else if (typeof args.ToolName === "string" && args.ToolName) {
      detail = args.ToolName.replace(/^"+|"+$/g, "");
    }
    return detail ? `${name}(${detail})` : name;
  });
}

function readTailAndHead(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const headSize = Math.min(stat.size, 8192);
    const headBuf = Buffer.alloc(headSize);
    fs.readSync(fd, headBuf, 0, headSize, 0);

    const tailSize = Math.min(stat.size, 65536);
    const tailOffset = Math.max(0, stat.size - tailSize);
    const tailBuf = Buffer.alloc(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, tailOffset);

    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      headText: headBuf.toString("utf8"),
      tailText: tailBuf.toString("utf8"),
      readWhole: stat.size <= 65536,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Fast summary scan for listing recent conversations without full file parse. */
export function summarizeTranscriptQuick(filePath, settings = DEFAULT_SETTINGS) {
  const { size, mtimeMs, headText, tailText } = readTailAndHead(filePath);
  let title = "";
  for (const line of headText.split("\n")) {
    const entry = parseJsonLine(line);
    if (entry?.type === "USER_INPUT" && entry.content) {
      title = extractUserPromptTitle(entry.content);
      if (title) break;
    }
  }

  let latestPlanner = null;
  let lastCheckpointIdx = -1;
  const tailLines = tailText.split("\n");
  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const entry = parseJsonLine(tailLines[i]);
    if (!entry) continue;
    if (entry.type === "CHECKPOINT" && lastCheckpointIdx === -1) {
      lastCheckpointIdx = Number(entry.step_index ?? -1);
    }
    if (!latestPlanner && entry.type === "PLANNER_RESPONSE" && entry.input_tokens !== undefined) {
      latestPlanner = entry;
    }
    if (latestPlanner && lastCheckpointIdx !== -1) break;
  }

  // Fallback to full scan if the tail chunk only contained massive tool results.
  if (!latestPlanner && size > 65536) {
    const full = parseTranscript(filePath, settings);
    const lastCp = full.checkpoints.length > 0 ? full.checkpoints[full.checkpoints.length - 1].stepIndex : -1;
    return {
      title: full.title || title,
      model: full.model,
      currentContext: full.currentContext,
      cacheHitRate: full.cacheHitRate,
      activeLimit: full.activeLimit,
      hardLimit: full.hardLimit,
      pctOfActive: full.pctOfActive,
      tier: full.tier,
      lastCheckpointStep: lastCp,
      updatedAt: full.updatedAt,
      mtimeMs,
    };
  }

  const inputTokens = Number(latestPlanner?.input_tokens || 0);
  const cacheReadTokens = Number(latestPlanner?.cache_read_tokens || 0);
  const currentContext = inputTokens + cacheReadTokens;
  const cacheHitRate = currentContext > 0 ? Number(((cacheReadTokens / currentContext) * 100).toFixed(1)) : 0;
  const model = latestPlanner?.model || "unknown";
  const { hardLimit, activeLimit } = getActiveLimit(model, settings);
  const pctOfActive = activeLimit > 0 ? Number(((currentContext / activeLimit) * 100).toFixed(1)) : 0;

  return {
    title,
    model,
    currentContext,
    cacheHitRate,
    activeLimit,
    hardLimit,
    pctOfActive,
    tier: computeTier(pctOfActive, settings),
    lastCheckpointStep: lastCheckpointIdx,
    updatedAt: latestPlanner?.created_at || new Date(mtimeMs).toISOString(),
    mtimeMs,
  };
}

/** List recent conversations across Antigravity and Antigravity IDE brain folders. */
export function listSessions(limit = 20, settings = DEFAULT_SETTINGS, homeDir = os.homedir()) {
  const roots = getBrainRoots(homeDir);
  const candidates = [];

  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const transcriptPath = path.join(dirent.parentPath || root.dir, dirent.name, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(transcriptPath)) continue;
      try {
        const stat = fs.statSync(transcriptPath);
        if (stat.size === 0) continue;
        candidates.push({
          conversationId: dirent.name,
          source: root.source,
          transcriptPath,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Skip inaccessible transcript directories.
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sliced = candidates.slice(0, limit);

  return sliced.map((item) => {
    try {
      const quick = summarizeTranscriptQuick(item.transcriptPath, settings);
      return {
        conversationId: item.conversationId,
        source: item.source,
        transcriptPath: item.transcriptPath,
        title: quick.title || item.conversationId.slice(0, 8),
        model: quick.model,
        currentContext: quick.currentContext,
        activeLimit: quick.activeLimit,
        hardLimit: quick.hardLimit,
        pctOfActive: quick.pctOfActive,
        tier: quick.tier,
        updatedAt: quick.updatedAt,
      };
    } catch {
      return {
        conversationId: item.conversationId,
        source: item.source,
        transcriptPath: item.transcriptPath,
        title: item.conversationId.slice(0, 8),
        model: "unknown",
        currentContext: 0,
        activeLimit: settings.effectiveLimit,
        hardLimit: settings.defaultHardLimit,
        pctOfActive: 0,
        tier: "ok",
        updatedAt: new Date(item.mtimeMs).toISOString(),
      };
    }
  });
}

/** Find transcript path for a specific conversationId across known brain roots. */
export function findTranscriptById(conversationId, homeDir = os.homedir()) {
  if (!conversationId) return null;
  for (const root of getBrainRoots(homeDir)) {
    const candidate = path.join(root.dir, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(candidate)) {
      return { conversationId, source: root.source, transcriptPath: candidate };
    }
  }
  return null;
}

/** Parse a full transcript.jsonl file into detailed context metrics and consumers. */
export function parseTranscript(filePath, settings = DEFAULT_SETTINGS) {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split("\n");

  let title = "";
  let model = "unknown";
  let userTurnCount = 0;
  const steps = [];
  const checkpoints = [];
  let pendingIntervening = [];

  for (const line of lines) {
    const entry = parseJsonLine(line);
    if (!entry) continue;

    if (entry.type === "USER_INPUT") {
      userTurnCount += 1;
      if (!title && entry.content) {
        title = extractUserPromptTitle(entry.content);
      }
      pendingIntervening.push("user_input");
      continue;
    }

    if (entry.type === "CHECKPOINT") {
      checkpoints.push({
        stepIndex: Number(entry.step_index ?? 0),
        createdAt: entry.created_at || null,
        preCompactionTokens: Number(entry.input_tokens || 0),
      });
      pendingIntervening.push("checkpoint");
      continue;
    }

    if (entry.type === "SYSTEM_MESSAGE") {
      pendingIntervening.push("system_message");
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      const inputTokens = Number(entry.input_tokens || 0);
      const cacheReadTokens = Number(entry.cache_read_tokens || 0);
      const outputTokens = Number(entry.output_tokens || 0);
      const totalContext = inputTokens + cacheReadTokens;
      if (entry.model) model = entry.model;

      const tools = summarizeToolCalls(entry.tool_calls);
      const stepIdx = Number(entry.step_index ?? steps.length);
      const cacheHitRate = totalContext > 0 ? Number(((cacheReadTokens / totalContext) * 100).toFixed(1)) : 0;

      steps.push({
        stepIndex: stepIdx,
        createdAt: entry.created_at || null,
        model: entry.model || model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalContext,
        cacheHitRate,
        tools,
        interveningBefore: pendingIntervening,
      });
      pendingIntervening = [];
    }
  }

  const latestCheckpoint = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
  const lastCheckpointStep = latestCheckpoint ? latestCheckpoint.stepIndex : -1;

  // Compute deltas and attribute positive token growth to preceding tools or user prompts.
  const consumers = [];
  const positiveDeltasSinceCheckpoint = [];

  for (let i = 0; i < steps.length; i += 1) {
    const curr = steps[i];
    if (i === 0) {
      curr.delta = curr.totalContext;
      continue;
    }
    const prev = steps[i - 1];
    const delta = curr.totalContext - prev.totalContext;
    curr.delta = delta;

    const crossedCheckpoint =
      latestCheckpoint &&
      prev.stepIndex < lastCheckpointStep &&
      curr.stepIndex >= lastCheckpointStep;

    if (crossedCheckpoint || delta <= 0) continue;

    if (curr.stepIndex > lastCheckpointStep) {
      positiveDeltasSinceCheckpoint.push(delta);

      let label = "Phản hồi / Ngữ cảnh mới";
      let kind = "turn";
      if (prev.tools.length > 0) {
        label = prev.tools.slice(0, 3).join(", ");
        if (prev.tools.length > 3) label += ` (+${prev.tools.length - 3})`;
        kind = "tool";
      } else if (curr.interveningBefore.includes("user_input")) {
        label = "Tin nhắn người dùng";
        kind = "user";
      }

      consumers.push({
        stepIndex: prev.stepIndex,
        nextStepIndex: curr.stepIndex,
        delta,
        totalAfter: curr.totalContext,
        label,
        kind,
        createdAt: curr.createdAt,
      });
    }
  }

  consumers.sort((a, b) => b.delta - a.delta);
  const topConsumers = consumers.slice(0, 8);

  const latest = steps.length > 0 ? steps[steps.length - 1] : null;
  const currentContext = latest ? latest.totalContext : 0;
  const inputTokens = latest ? latest.inputTokens : 0;
  const cacheReadTokens = latest ? latest.cacheReadTokens : 0;
  const outputTokens = latest ? latest.outputTokens : 0;
  const cacheHitRate = latest ? latest.cacheHitRate : 0;

  const { hardLimit, effectiveLimit, activeLimit } = getActiveLimit(model, settings);
  const pctOfActive = activeLimit > 0 ? Number(((currentContext / activeLimit) * 100).toFixed(1)) : 0;
  const pctOfHard = hardLimit > 0 ? Number(((currentContext / hardLimit) * 100).toFixed(1)) : 0;
  const tier = computeTier(pctOfActive, settings);

  // Average burn rate across the last 5 positive steps since latest compaction.
  const recentDeltas = positiveDeltasSinceCheckpoint.slice(-5);
  const avgBurnPerStep =
    recentDeltas.length > 0
      ? Math.round(recentDeltas.reduce((sum, d) => sum + d, 0) / recentDeltas.length)
      : 0;

  const remainingToActive = Math.max(0, activeLimit - currentContext);
  const remainingToHard = Math.max(0, hardLimit - currentContext);
  const estStepsLeftActive = avgBurnPerStep > 0 ? Math.floor(remainingToActive / avgBurnPerStep) : null;
  const estStepsLeftHard = avgBurnPerStep > 0 ? Math.floor(remainingToHard / avgBurnPerStep) : null;

  // Compact step history for UI chart (keep all points up to 160 by sampling if huge).
  const chartSteps = downsampleSteps(steps, 140);

  return {
    filePath,
    title,
    model,
    userTurnCount,
    plannerStepCount: steps.length,
    compactionCount: checkpoints.length,
    currentContext,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    cacheHitRate,
    hardLimit,
    effectiveLimit,
    activeLimit,
    useEffectiveLimit: settings.useEffectiveLimit,
    pctOfActive,
    pctOfHard,
    tier,
    recommendedStrategy: TIER_STRATEGY[tier] || "none",
    avgBurnPerStep,
    estStepsLeftActive,
    estStepsLeftHard,
    baseOverheadTokens: steps.length > 0 ? steps[0].totalContext : 0,
    updatedAt: latest?.createdAt || null,
    checkpoints,
    topConsumers,
    chartSteps,
  };
}

function downsampleSteps(steps, maxPoints) {
  if (steps.length <= maxPoints) {
    return steps.map((s) => ({
      stepIndex: s.stepIndex,
      totalContext: s.totalContext,
      delta: s.delta || 0,
      model: s.model,
    }));
  }
  const stride = Math.ceil(steps.length / maxPoints);
  const sampled = [];
  for (let i = 0; i < steps.length; i += stride) {
    const s = steps[i];
    sampled.push({
      stepIndex: s.stepIndex,
      totalContext: s.totalContext,
      delta: s.delta || 0,
      model: s.model,
    });
  }
  const last = steps[steps.length - 1];
  if (sampled[sampled.length - 1]?.stepIndex !== last.stepIndex) {
    sampled.push({
      stepIndex: last.stepIndex,
      totalContext: last.totalContext,
      delta: last.delta || 0,
      model: last.model,
    });
  }
  return sampled;
}

/** Audit installed plugins, MCP servers, skills, and rules contributing to base overhead. */
export function auditStaticOverhead(homeDir = os.homedir()) {
  const configDir = path.join(homeDir, ".gemini", "config");
  const plugins = [];
  const mcpServers = [];

  const userMcpPath = path.join(configDir, "mcp_config.json");
  if (fs.existsSync(userMcpPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(userMcpPath, "utf8"));
      for (const name of Object.keys(parsed?.mcpServers || {})) {
        mcpServers.push({ name, source: "global" });
      }
    } catch {
      // Ignore invalid JSONC/JSON
    }
  }

  const pluginsDir = path.join(configDir, "plugins");
  if (fs.existsSync(pluginsDir)) {
    for (const dirent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const pRoot = path.join(pluginsDir, dirent.name);
      const manifestPath = path.join(pRoot, "plugin.json");
      if (!fs.existsSync(manifestPath)) continue;

      let displayName = dirent.name;
      let disabled = false;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        displayName = manifest.displayName || manifest.name || dirent.name;
        disabled = Boolean(manifest.disabled);
      } catch {
        // Keep folder name fallback
      }

      const skillsDir = path.join(pRoot, "skills");
      const skillCount = fs.existsSync(skillsDir)
        ? fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
        : 0;

      const pluginMcpPath = path.join(pRoot, "mcp_config.json");
      const pluginMcps = [];
      if (fs.existsSync(pluginMcpPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pluginMcpPath, "utf8"));
          for (const srvName of Object.keys(parsed?.mcpServers || {})) {
            pluginMcps.push(srvName);
            if (!disabled) {
              mcpServers.push({ name: `${dirent.name}_${srvName}`, source: `plugin:${dirent.name}` });
            }
          }
        } catch {
          // Ignore malformed mcp_config.json
        }
      }

      plugins.push({
        dir: dirent.name,
        displayName,
        disabled,
        skillCount,
        mcpCount: pluginMcps.length,
      });
    }
  }

  const standaloneSkillsDir = path.join(configDir, "skills");
  const standaloneSkillsCount = fs.existsSync(standaloneSkillsDir)
    ? fs.readdirSync(standaloneSkillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
    : 0;

  const rulesDir = path.join(configDir, "rules");
  const rulesCount = fs.existsSync(rulesDir)
    ? fs.readdirSync(rulesDir, { withFileTypes: true }).filter((d) => d.isFile()).length
    : 0;

  const totalSkills = plugins.filter((p) => !p.disabled).reduce((s, p) => s + p.skillCount, 0) + standaloneSkillsCount;
  const estimatedToolAndSkillTokens = mcpServers.length * 1800 + totalSkills * 90 + rulesCount * 450;

  return {
    plugins,
    mcpServers,
    standaloneSkillsCount,
    totalSkills,
    rulesCount,
    estimatedToolAndSkillTokens,
  };
}
