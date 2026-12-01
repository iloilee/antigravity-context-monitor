import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS, getActiveLimit } from "../src/config.mjs";
import { parseTranscript } from "../src/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(__dirname, "..", "src", "hook-post-invocation.mjs");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ctx-mon-test-"));
}

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function invokeHook(payload, dataDir) {
  const stdout = execFileSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env: { ...process.env, PLUGIN_DATA: dataDir },
    encoding: "utf8",
  });
  return JSON.parse(stdout || "{}");
}

test("getActiveLimit distinguishes effective quality limit vs model hard limit", () => {
  const effGemini = getActiveLimit("gemini-4-neon-high", { ...DEFAULT_SETTINGS, effectiveLimit: 300000, useEffectiveLimit: true });
  assert.equal(effGemini.hardLimit, 1000000);
  assert.equal(effGemini.activeLimit, 300000);

  const hardGemini = getActiveLimit("gemini-4-neon-high", { ...DEFAULT_SETTINGS, useEffectiveLimit: false });
  assert.equal(hardGemini.activeLimit, 1000000);

  const claude3 = getActiveLimit("claude-3-5-sonnet", { ...DEFAULT_SETTINGS, effectiveLimit: 300000, useEffectiveLimit: true });
  assert.equal(claude3.hardLimit, 200000);
  assert.equal(claude3.activeLimit, 200000);

  const claude5 = getActiveLimit("claude-opus-5-5-high", { ...DEFAULT_SETTINGS, effectiveLimit: 300000, useEffectiveLimit: true });
  assert.equal(claude5.hardLimit, 1000000);
  assert.equal(claude5.activeLimit, 300000);
});

test("parseTranscript computes totalContext, cacheHitRate, checkpoints, and topConsumers", () => {
  const tmp = makeTempDir();
  try {
    const tPath = path.join(tmp, "transcript.jsonl");
    writeJsonl(tPath, [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nHello context\n</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 15000,
        cache_read_tokens: 5000,
        output_tokens: 400,
        created_at: "2026-12-01T10:00:00Z",
        tool_calls: [{ name: "read_file", args: { Path: "C:\\repo\\big-file.ts" } }],
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 40000,
        cache_read_tokens: 40000,
        output_tokens: 300,
        created_at: "2026-12-01T10:00:10Z",
        tool_calls: [],
      },
      {
        step_index: 4,
        type: "CHECKPOINT",
        input_tokens: 80000,
        cache_read_tokens: 0,
        output_tokens: 500,
        created_at: "2026-12-01T10:00:20Z",
        content: "# Resuming from a compaction",
      },
      {
        step_index: 5,
        type: "USER_INPUT",
        content: "<USER_REQUEST>Continue</USER_REQUEST>",
      },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 5000,
        cache_read_tokens: 15000,
        output_tokens: 200,
        created_at: "2026-12-01T10:00:30Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      },
      {
        step_index: 8,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 10000,
        cache_read_tokens: 25000,
        output_tokens: 250,
        created_at: "2026-12-01T10:00:40Z",
        tool_calls: [],
      },
    ]);

    const res = parseTranscript(tPath, DEFAULT_SETTINGS);
    assert.equal(res.title, "Hello context");
    assert.equal(res.compactionCount, 1);
    // Must use latest PLANNER_RESPONSE (10k + 25k = 35k), NOT CHECKPOINT (80k).
    assert.equal(res.currentContext, 35000);
    assert.equal(res.cacheHitRate, 71.4);
    // Top consumers only counts positive jumps after latest checkpoint (step 6 -> step 8: +15000 from run_command).
    assert.equal(res.topConsumers.length, 1);
    assert.equal(res.topConsumers[0].delta, 15000);
    assert.match(res.topConsumers[0].label, /run_command\(npm test\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hook-post-invocation alerts once per tier escalation and resets after compaction", () => {
  const tmp = makeTempDir();
  try {
    const dataDir = path.join(tmp, "data");
    const tPath = path.join(tmp, "transcript.jsonl");
    const convId = "test-conv-1";

    // 1. Below warn (100k / 300k = 33.3%) -> {}
    writeJsonl(tPath, [
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 50000, cache_read_tokens: 50000 },
    ]);
    let out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.deepEqual(out, {});

    // 2. Crosses 60% warn (180k / 300k = 60%) -> emits alert with empty systemMessage & user_markdown
    writeJsonl(tPath, [
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 80000, cache_read_tokens: 100000 },
    ]);
    out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.equal(out.injectSteps?.length, 1);
    assert.equal(out.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(out.injectSteps[0].systemMessage.metadata.user_markdown, /Lưu ý/);

    // 3. Repeated inside warn tier (186k / 300k = 62%) -> {} (no spam)
    writeJsonl(tPath, [
      { step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 86000, cache_read_tokens: 100000 },
    ]);
    out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.deepEqual(out, {});

    // 4. Escalates to high tier (230k / 300k = 76.7%) -> emits high alert
    writeJsonl(tPath, [
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 30000, cache_read_tokens: 200000 },
    ]);
    out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.equal(out.injectSteps?.length, 1);
    assert.match(out.injectSteps[0].systemMessage.metadata.user_markdown, /Nên xử lý/);

    // 5. Compaction occurs and context drops to 20k -> resets state ({})
    writeJsonl(tPath, [
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 30000, cache_read_tokens: 200000 },
      { step_index: 4, type: "CHECKPOINT", input_tokens: 230000, cache_read_tokens: 0 },
      { step_index: 5, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 20000, cache_read_tokens: 0 },
    ]);
    out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.deepEqual(out, {});

    // 6. Climbs back to 60% after compaction -> warns again
    writeJsonl(tPath, [
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 30000, cache_read_tokens: 200000 },
      { step_index: 4, type: "CHECKPOINT", input_tokens: 230000, cache_read_tokens: 0 },
      { step_index: 6, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 185000, cache_read_tokens: 0 },
    ]);
    out = invokeHook({ conversationId: convId, transcriptPath: tPath }, dataDir);
    assert.equal(out.injectSteps?.length, 1);
    assert.match(out.injectSteps[0].systemMessage.metadata.user_markdown, /Lưu ý/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
