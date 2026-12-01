import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Default context monitor settings. */
export const DEFAULT_SETTINGS = {
  effectiveLimit: 300000,
  useEffectiveLimit: true,
  warnPct: 60,
  highPct: 75,
  criticalPct: 90,
  autoRefreshSec: 3,
  mutedConversations: {},
  modelHardLimits: {
    "gemini-": 1000000,
    "claude-opus-5": 1000000,
    "claude-sonnet-4": 1000000,
    "claude-opus-4": 1000000,
    "claude-3": 200000,
    "gpt-4": 128000,
    "o1": 200000,
    "o3": 200000,
  },
  defaultHardLimit: 1000000,
};

/** Resolve persistent data directory for plugin settings and hook state. */
export function getDefaultDataDir() {
  return (
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "config", "plugins", "context-monitor", ".data")
  );
}

/** Merge user settings safely on top of defaults. */
export function normalizeSettings(raw = {}) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...raw,
    mutedConversations: {
      ...(raw.mutedConversations && typeof raw.mutedConversations === "object"
        ? raw.mutedConversations
        : {}),
    },
    modelHardLimits: {
      ...DEFAULT_SETTINGS.modelHardLimits,
      ...(raw.modelHardLimits && typeof raw.modelHardLimits === "object"
        ? raw.modelHardLimits
        : {}),
    },
  };

  merged.effectiveLimit = clampNumber(merged.effectiveLimit, 50000, 2000000, DEFAULT_SETTINGS.effectiveLimit);
  merged.warnPct = clampNumber(merged.warnPct, 10, 95, DEFAULT_SETTINGS.warnPct);
  merged.highPct = clampNumber(merged.highPct, merged.warnPct + 1, 98, DEFAULT_SETTINGS.highPct);
  merged.criticalPct = clampNumber(merged.criticalPct, merged.highPct + 1, 100, DEFAULT_SETTINGS.criticalPct);
  merged.autoRefreshSec = clampNumber(merged.autoRefreshSec, 0, 60, DEFAULT_SETTINGS.autoRefreshSec);
  merged.useEffectiveLimit = Boolean(merged.useEffectiveLimit);
  return merged;
}

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/** Determine the model's hard context window limit from its identifier. */
export function getModelHardLimit(modelName, settings = DEFAULT_SETTINGS) {
  const name = String(modelName || "").toLowerCase();
  const limits = settings.modelHardLimits || DEFAULT_SETTINGS.modelHardLimits;
  for (const [prefix, limit] of Object.entries(limits)) {
    if (name.includes(prefix.toLowerCase())) {
      return Number(limit) || DEFAULT_SETTINGS.defaultHardLimit;
    }
  }
  return Number(settings.defaultHardLimit) || DEFAULT_SETTINGS.defaultHardLimit;
}

/** Compute active limit (quality ceiling vs hard limit) for a model. */
export function getActiveLimit(modelName, settings = DEFAULT_SETTINGS) {
  const hardLimit = getModelHardLimit(modelName, settings);
  const effectiveLimit = Number(settings.effectiveLimit) || DEFAULT_SETTINGS.effectiveLimit;
  const activeLimit = settings.useEffectiveLimit
    ? Math.min(hardLimit, effectiveLimit)
    : hardLimit;
  return { hardLimit, effectiveLimit, activeLimit };
}

/** Classify percentage usage into an alert tier. */
export function computeTier(pctOfActive, settings = DEFAULT_SETTINGS) {
  if (pctOfActive >= settings.criticalPct) return "critical";
  if (pctOfActive >= settings.highPct) return "high";
  if (pctOfActive >= settings.warnPct) return "warn";
  return "ok";
}

/** Read a JSON file safely, returning fallback when missing or invalid. */
export function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** Write JSON atomically using a temporary sibling file and rename. */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

/** Load persisted monitor settings from dataDir. */
export function loadSettings(dataDir = getDefaultDataDir()) {
  const filePath = path.join(dataDir, "settings.json");
  const raw = readJsonSafe(filePath, {});
  return normalizeSettings(raw);
}

/** Persist partial settings updates and return the normalized result. */
export function saveSettings(dataDir = getDefaultDataDir(), patch = {}) {
  const current = loadSettings(dataDir);
  const nextPatch = { ...patch };

  if (patch.muteConversationId) {
    const muted = { ...current.mutedConversations };
    if (patch.muted === false) {
      delete muted[patch.muteConversationId];
    } else {
      muted[patch.muteConversationId] = true;
    }
    nextPatch.mutedConversations = muted;
  }
  delete nextPatch.muteConversationId;
  delete nextPatch.muted;

  const updated = normalizeSettings({ ...current, ...nextPatch });
  writeJsonAtomic(path.join(dataDir, "settings.json"), updated);
  return updated;
}
