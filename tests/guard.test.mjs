import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectConversationModel,
  detectConversationModels,
  evaluatePreInvocation,
  inferContextLimit,
  isHeavyTaskPrompt,
  isLowTierModel,
  isOrchestratorModels,
  resolveAdaptiveThresholds,
} from '../scripts/guard.mjs';
import { buildHandoffFromTranscript, renderHandoffMarkdown } from '../scripts/handoff.mjs';

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

const DEFAULT_CONFIG = {
  ttlWarnSec: 55,
  ttlMinContextTokens: 30_000,
  contextWarnTokens: 120_000,
  contextDangerTokens: 150_000,
  contextRepeatStepTokens: 30_000,
  contextWarnPct: 60,
  contextDangerPct: 75,
  cacheHitLowPct: 30,
  cacheDropMinTokens: 30_000,
  cacheDropCooldownTurns: 2,
  modelLockHintEnabled: true,
  modelLockMinTokens: 50_000,
  coldCompactBlockEnabled: true,
  coldCompactBlockPct: 25,
  coldCompactBlockIdleSec: 60,
  cacheDropBlockEnabled: true,
  cacheDropBlockMinTokens: 150_000,
  dangerContextBlockEnabled: true,
  blockOverrideWindowSec: 60,
};

function runUnitTests() {
  const state = { conversations: {} };
  const base = 1_700_000_000_000;

  // 1. Healthy initial turn -> silent
  let res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 40_000, usedPct: 10, cacheHitPct: 90, ttftSec: 5, sessionCostUsd: 0.2 },
    config: DEFAULT_CONFIG,
    nowMs: base,
  });
  assert.deepEqual(res.output, {});

  // 2. Idle >= 55s with >= 30k tokens -> TTL alert via plain systemMessage (no metadata map)
  state.conversations.c1.lastTurnEndAtMs = base;
  res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 40_000, usedPct: 10, cacheHitPct: 90, ttftSec: 5, sessionCostUsd: 0.2 },
    config: DEFAULT_CONFIG,
    nowMs: base + 60_000,
  });
  assert.equal(res.output.injectSteps[0].systemMessage.metadata, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /Cache TTL/);

  // 3. Tool-loop invocationNum > 1 below 150k -> suppressed (no mid-turn spam)
  res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 2 },
    state,
    metrics: { promptTokens: 125_000, usedPct: 50, cacheHitPct: 90, ttftSec: 5, sessionCostUsd: 0.5 },
    config: DEFAULT_CONFIG,
    nowMs: base + 120_000,
  });
  assert.deepEqual(res.output, {});

  // 4. Turn start at 125k + 20% cache hit + 22s TTFT -> combined alert
  res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 125_000, usedPct: 50, cacheHitPct: 20, ttftSec: 22, sessionCostUsd: 0.6 },
    config: DEFAULT_CONFIG,
    nowMs: base + 125_000,
  });
  const msg = res.output.injectSteps[0].systemMessage.systemMessage;
  assert.match(msg, /125\.0k/);
  assert.match(msg, /20%/);
  assert.match(msg, /TTFT 22\.0s/);

  // 5. Next turn at 130k + 25% cache hit -> deduplicated (context tier unchanged, cache drop on cooldown)
  res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 130_000, usedPct: 52, cacheHitPct: 25, ttftSec: 5, sessionCostUsd: 0.7 },
    config: DEFAULT_CONFIG,
    nowMs: base + 130_000,
  });
  assert.deepEqual(res.output, {});

  // 6. Escalation past 150k -> danger alert fires immediately
  res = evaluatePreInvocation({
    payload: { conversationId: 'c1', invocationNum: 2 },
    state,
    metrics: { promptTokens: 155_000, usedPct: 62, cacheHitPct: 90, ttftSec: 5, sessionCostUsd: 0.8 },
    config: DEFAULT_CONFIG,
    nowMs: base + 135_000,
  });
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /155\.0k/);

  // 7. Mid-context model-lock hint fires once at >= 50k and does not repeat
  res = evaluatePreInvocation({
    payload: { conversationId: 'c2', invocationNum: 1 },
    state,
    metrics: { promptTokens: 52_000, usedPct: 12, cacheHitPct: 92, ttftSec: 4, sessionCostUsd: 0.3 },
    config: DEFAULT_CONFIG,
    nowMs: base + 200_000,
  });
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /中长对话锁模提示/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /gemini-helium-medium/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /Neon/);

  res = evaluatePreInvocation({
    payload: { conversationId: 'c2', invocationNum: 1 },
    state,
    metrics: { promptTokens: 65_000, usedPct: 15, cacheHitPct: 94, ttftSec: 4, sessionCostUsd: 0.35 },
    config: DEFAULT_CONFIG,
    nowMs: base + 210_000,
  });
  assert.deepEqual(res.output, {});

  // 8. Model-lock hint can be disabled via config
  res = evaluatePreInvocation({
    payload: { conversationId: 'c3', invocationNum: 1 },
    state,
    metrics: { promptTokens: 60_000, usedPct: 15, cacheHitPct: 92, ttftSec: 4, sessionCostUsd: 0.3 },
    config: { ...DEFAULT_CONFIG, modelLockHintEnabled: false },
    nowMs: base + 220_000,
  });
  assert.deepEqual(res.output, {});

  // 9. Cold TTL + high context % triggers one-shot terminate guard, and immediate resend passes cleanly
  state.conversations.c4 = {
    turnCount: 3,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 0,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
  };
  res = evaluatePreInvocation({
    payload: { conversationId: 'c4', invocationNum: 1 },
    state,
    metrics: { promptTokens: 260_000, usedPct: 26, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.9 },
    config: DEFAULT_CONFIG,
    nowMs: base + 65_000,
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /26\.0%/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /防手滑拦截/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /开新对话零 Token 交接/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /冷缓存下慎用 `\/compact`/);

  // Immediate retry proceeds (not deadlocked) and includes proactive CreateConversation handoff prompt
  res = evaluatePreInvocation({
    payload: { conversationId: 'c4', invocationNum: 1 },
    state,
    metrics: { promptTokens: 260_000, usedPct: 26, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.9 },
    config: DEFAULT_CONFIG,
    nowMs: base + 70_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /CreateConversation/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /"model": "gemini-helium-medium"/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /handoff\.mjs.*-c c4/);

  // 10. Cold-cache block can be disabled via config (falls back to normal TTL warning, no cold "好" handoff)
  state.conversations.c5 = {
    turnCount: 2,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 2,
    lastBlockedTier: 2,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
  };
  res = evaluatePreInvocation({
    payload: { conversationId: 'c5', invocationNum: 1 },
    state,
    metrics: { promptTokens: 260_000, usedPct: 26, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.9 },
    config: { ...DEFAULT_CONFIG, coldCompactBlockEnabled: false, dangerContextBlockEnabled: false },
    nowMs: base + 65_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /26\.0%/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /Cache TTL/);

  // 10b. Split idle thresholds: 40m idle warns softly without hard-blocking; 95m idle hard-blocks
  state.conversations.c5b = {
    turnCount: 2,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 2,
    lastBlockedTier: 2,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
  };
  const splitConfig = { ...DEFAULT_CONFIG, ttlWarnSec: 1800, coldCompactBlockIdleSec: 5400 };
  res = evaluatePreInvocation({
    payload: { conversationId: 'c5b', invocationNum: 1 },
    state,
    metrics: { promptTokens: 80_000, usedPct: 26, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.4 },
    config: splitConfig,
    nowMs: base + 2_400_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /Cache TTL/);

  state.conversations.c5b.lastTurnEndAtMs = base;
  res = evaluatePreInvocation({
    payload: { conversationId: 'c5b', invocationNum: 1 },
    state,
    metrics: { promptTokens: 80_000, usedPct: 26, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.4 },
    config: splitConfig,
    nowMs: base + 5_700_000,
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /防手滑拦截/);

  // 11. High context (277.7k) + 0% cache hit -> pre-emptive low-hit terminate (zero model tokens)
  res = evaluatePreInvocation({
    payload: { conversationId: 'c6', invocationNum: 1, lastUserInput: '继续帮我分析一下' },
    state,
    metrics: { promptTokens: 277_700, usedPct: 54.3, cacheHitPct: 0, ttftSec: 12, sessionCostUsd: 6.02 },
    config: { ...DEFAULT_CONFIG, contextWarnTokens: 250_000, contextDangerTokens: 350_000 },
    nowMs: base + 300_000,
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /低命中拦截/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /0%/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /handoff\.mjs.*-c c6/);

  // Resend within 60s override window -> passes, deduplicates model-lock, and does NOT suggest extra "好" turn
  res = evaluatePreInvocation({
    payload: { conversationId: 'c6', invocationNum: 1, lastUserInput: '继续帮我分析一下' },
    state,
    metrics: { promptTokens: 277_700, usedPct: 54.3, cacheHitPct: 0, ttftSec: 12, sessionCostUsd: 6.02 },
    config: { ...DEFAULT_CONFIG, contextWarnTokens: 250_000, contextDangerTokens: 350_000 },
    nowMs: base + 320_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);
  const c6Msg = res.output.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(c6Msg, /ConversationService\/CreateConversation/);
  assert.match(c6Msg, /do NOT ask the user to reply "好"/);
  assert.match(c6Msg, /prefer opening a fresh session over \/compact/);
  assert.match(c6Msg, /handoff\.mjs.*-c c6/);
  assert.match(c6Msg, /直接开新对话/);

  // 12. Danger-tier context triggers pre-emptive gate, but /compact or handoff input bypasses cleanly
  res = evaluatePreInvocation({
    payload: { conversationId: 'c7', invocationNum: 1, lastUserInput: '帮我加个新功能' },
    state,
    metrics: { promptTokens: 360_000, usedPct: 76, cacheHitPct: 90, ttftSec: 6, sessionCostUsd: 2.1 },
    config: { ...DEFAULT_CONFIG, contextWarnTokens: 250_000, contextDangerTokens: 350_000 },
    nowMs: base + 400_000,
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /高水位拦截/);

  // 12b. Danger-tier hard block fires at most once per conversation (no repeat block on tier 3 after override)
  res = evaluatePreInvocation({
    payload: { conversationId: 'c7', invocationNum: 1, lastUserInput: '继续写' },
    state,
    metrics: { promptTokens: 410_000, usedPct: 82, cacheHitPct: 90, ttftSec: 6, sessionCostUsd: 2.3 },
    config: { ...DEFAULT_CONFIG, contextWarnTokens: 250_000, contextDangerTokens: 350_000 },
    nowMs: base + 470_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);

  res = evaluatePreInvocation({
    payload: { conversationId: 'c8', invocationNum: 1, lastUserInput: '/compact' },
    state,
    metrics: { promptTokens: 360_000, usedPct: 76, cacheHitPct: 90, ttftSec: 6, sessionCostUsd: 2.1 },
    config: { ...DEFAULT_CONFIG, contextWarnTokens: 250_000, contextDangerTokens: 350_000 },
    nowMs: base + 410_000,
  });
  assert.equal(res.output.terminationBehavior, undefined);

  // 13. Same-turn cache-drop + model-lock deduplicates model recommendation
  res = evaluatePreInvocation({
    payload: { conversationId: 'c9', invocationNum: 1, lastUserInput: '普通问题' },
    state,
    metrics: { promptTokens: 80_000, usedPct: 16, cacheHitPct: 10, ttftSec: 6, sessionCostUsd: 0.4 },
    config: DEFAULT_CONFIG,
    nowMs: base + 420_000,
  });
  const c9Msg = res.output.injectSteps[0].systemMessage.systemMessage;
  assert.equal((c9Msg.match(/gemini-helium-medium/g) || []).length, 1);

  // 14. Window-adaptive thresholds (200k / 256k / 512k / 1M) + explicit override precedence
  assert.equal(inferContextLimit({ promptTokens: 128_000, usedPct: 50 }), 256_000);
  const t200 = resolveAdaptiveThresholds({ contextLimit: 200_000 }, { ...DEFAULT_CONFIG, adaptiveThresholds: true });
  assert.equal(t200.contextWarnTokens, 120_000);
  assert.equal(t200.contextDangerTokens, 150_000);

  const t256 = resolveAdaptiveThresholds({ promptTokens: 64_000, usedPct: 25 }, { ...DEFAULT_CONFIG, adaptiveThresholds: true });
  assert.equal(t256.contextWarnTokens, 150_000);
  assert.equal(t256.contextDangerTokens, 190_000);

  const t512 = resolveAdaptiveThresholds({ contextLimit: 512_000 }, { ...DEFAULT_CONFIG, adaptiveThresholds: true });
  assert.equal(t512.contextWarnTokens, 180_000);
  assert.equal(t512.contextDangerTokens, 250_000);

  const t1m = resolveAdaptiveThresholds({ contextLimit: 1_000_000 }, { ...DEFAULT_CONFIG, adaptiveThresholds: true });
  assert.equal(t1m.contextWarnTokens, 200_000);
  assert.equal(t1m.contextDangerTokens, 300_000);

  // 14b. Ultra efficiency mode tightens window-adaptive thresholds and model-lock / tool-loop gates
  const u256 = resolveAdaptiveThresholds(
    { contextLimit: 256_000 },
    { ...DEFAULT_CONFIG, efficiencyMode: 'ultra', adaptiveThresholds: true }
  );
  assert.equal(u256.contextWarnTokens, 130_000);
  assert.equal(u256.contextDangerTokens, 175_000);
  assert.equal(u256.contextWarnPct, 55);
  assert.equal(u256.contextDangerPct, 70);
  assert.equal(u256.modelLockMinTokens, 40_000);
  assert.equal(u256.toolLoopWarnInvocations, 6);

  // 14c. Tool-loop guard triggers on high invocationNum at high context and respects cooldown
  state.conversations.cLoop = {
    turnCount: 2,
    lastSeenAtMs: base,
    lastTurnEndAtMs: 0,
    lastActiveAtMs: base,
    lastContextWarnTier: 1,
    lastBlockedTier: 0,
    lastBlockedAtMs: 0,
    lastCacheDropTurn: -999,
    lastCacheDropBlockTurn: -999,
    lastToolLoopWarnInvocation: 0,
    modelLockWarned: true,
  };
  res = evaluatePreInvocation({
    payload: { conversationId: 'cLoop', invocationNum: 6 },
    state,
    metrics: { promptTokens: 85_000, usedPct: 33, cacheHitPct: 97, ttftSec: 4, sessionCostUsd: 0.3 },
    config: { ...DEFAULT_CONFIG, efficiencyMode: 'ultra' },
    nowMs: base + 10_000,
  });
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /高频工具空转警告/);

  res = evaluatePreInvocation({
    payload: { conversationId: 'cLoop', invocationNum: 7 },
    state,
    metrics: { promptTokens: 86_000, usedPct: 33.5, cacheHitPct: 97, ttftSec: 4, sessionCostUsd: 0.32 },
    config: { ...DEFAULT_CONFIG, efficiencyMode: 'ultra' },
    nowMs: base + 12_000,
  });
  assert.deepEqual(res.output, {});

  const tOverride = resolveAdaptiveThresholds(
    { contextLimit: 512_000 },
    { ...DEFAULT_CONFIG, contextWarnTokens: 160_000, adaptiveThresholds: true },
    new Set(['contextWarnTokens'])
  );
  assert.equal(tOverride.contextWarnTokens, 160_000);
  assert.equal(tOverride.contextDangerTokens, 250_000);

  // 15. Opt-in useUserMarkdown emits zero-token metadata.user_markdown when explicitly enabled
  res = evaluatePreInvocation({
    payload: { conversationId: 'c10', invocationNum: 1 },
    state,
    metrics: { promptTokens: 55_000, usedPct: 21, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.25 },
    config: { ...DEFAULT_CONFIG, useUserMarkdown: true },
    nowMs: base + 430_000,
  });
  assert.equal(res.output.injectSteps[0].systemMessage.systemMessage, '');
  assert.match(res.output.injectSteps[0].systemMessage.metadata.user_markdown, /中长对话锁模提示/);
}

function runCliTests() {
  const dir = mkdtempSync(join(tmpdir(), 'cache-guard-test-'));
  try {
    const snapPath = join(dir, 'cli-status-snapshot.json');
    writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAtMs: Date.now(),
        activeConversation: {
          cascadeId: 'sub1',
          latestPromptTokens: 130_000,
          usedPct: 65,
          latestCacheHitPct: 22,
          latestTtftSec: 19,
          sessionCostUsd: 0.42,
        },
      })
    );

    const env = {
      ...process.env,
      PLUGIN_DATA: dir,
      USAGE_MONITOR_SNAPSHOT_PATH: snapPath,
    };

    const execHook = (eventName, inputText) =>
      spawnSync('node', [resolve(ROOT_DIR, 'scripts', 'guard.mjs'), eventName], {
        cwd: ROOT_DIR,
        env,
        input: inputText,
        encoding: 'utf8',
      });

    assert.equal(execHook('SessionStart', JSON.stringify({ conversationId: 'sub1' })).stdout, '{}');
    assert.equal(execHook('Stop', JSON.stringify({ conversationId: 'sub1' })).stdout, '{}');

    const preRes = execHook('PreInvocation', JSON.stringify({ conversationId: 'sub1', invocationNum: 1 }));
    assert.equal(preRes.status, 0);
    const parsed = JSON.parse(preRes.stdout);
    // 65% >= contextWarnPct (60%) + 22% cache hit -> pre-emptive low-hit intercept
    assert.equal(parsed.terminationBehavior, 'terminate');
    assert.match(parsed.injectSteps[0].errorMessage.userMessage, /130\.0k/);

    // Fail-open on malformed stdin
    const badRes = execHook('PreInvocation', '{invalid-json');
    assert.equal(badRes.status, 0);
    assert.equal(badRes.stdout, '{}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

runUnitTests();
runCliTests();

async function runReminderTests() {
  const dir = mkdtempSync(join(tmpdir(), 'cache-guard-rem-'));
  try {
    const snapPath = join(dir, 'cli-status-snapshot.json');
    const notifyLog = join(dir, 'notify.jsonl');
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        reminderEnabled: true,
        reminderPreWarnSec: 0.15,
        reminderExpireSec: 0.35,
        reminderMinContextTokens: 80_000,
      })
    );
    writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAtMs: Date.now(),
        activeConversation: {
          cascadeId: 'rem1',
          latestPromptTokens: 120_000,
          usedPct: 24,
          latestCacheHitPct: 95,
          latestTtftSec: 3,
          sessionCostUsd: 0.2,
        },
      })
    );

    const env = {
      ...process.env,
      PLUGIN_DATA: dir,
      USAGE_MONITOR_SNAPSHOT_PATH: snapPath,
      CACHE_GUARD_TEST_NOTIFY_LOG: notifyLog,
    };
    const execHook = (eventName, inputText) =>
      spawnSync('node', [resolve(ROOT_DIR, 'scripts', 'guard.mjs'), eventName], {
        cwd: ROOT_DIR,
        env,
        input: inputText,
        encoding: 'utf8',
      });

    // Case 1: Stop -> both pre-warn and expire notifications fire
    assert.equal(execHook('Stop', JSON.stringify({ conversationId: 'rem1' })).status, 0);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(existsSync(notifyLog), true);
    const lines = readFileSync(notifyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.match(lines[0].title, /即将过期/);
    assert.match(lines[1].title, /已过期/);

    // Case 2: Stop followed immediately by PreInvocation -> cancelled, zero new notifications
    assert.equal(execHook('Stop', JSON.stringify({ conversationId: 'rem1' })).status, 0);
    assert.equal(execHook('PreInvocation', JSON.stringify({ conversationId: 'rem1', invocationNum: 1 })).status, 0);
    await new Promise((r) => setTimeout(r, 600));
    const linesAfter = readFileSync(notifyLog, 'utf8').trim().split('\n');
    assert.equal(linesAfter.length, 2);

    // Case 3: Stop at danger-tier context immediately emits high-watermark toast once per tier
    writeFileSync(
      snapPath,
      JSON.stringify({
        updatedAtMs: Date.now(),
        activeConversation: {
          cascadeId: 'remDanger',
          latestPromptTokens: 195_000,
          usedPct: 76,
          latestCacheHitPct: 95,
          latestTtftSec: 3,
          sessionCostUsd: 0.4,
        },
      })
    );
    assert.equal(execHook('Stop', JSON.stringify({ conversationId: 'remDanger' })).status, 0);
    await new Promise((r) => setTimeout(r, 500));
    const linesDanger = readFileSync(notifyLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(linesDanger.length, 5);
    assert.match(linesDanger[2].title, /高水位/);
    assert.match(linesDanger[3].title, /即将过期/);
    assert.match(linesDanger[4].title, /已过期/);

    // Consecutive Stop at same tier does not duplicate the instant high-watermark toast
    assert.equal(execHook('Stop', JSON.stringify({ conversationId: 'remDanger' })).status, 0);
    assert.equal(execHook('PreInvocation', JSON.stringify({ conversationId: 'remDanger', invocationNum: 1 })).status, 0);
    await new Promise((r) => setTimeout(r, 500));
    const linesDanger2 = readFileSync(notifyLog, 'utf8').trim().split('\n');
    assert.equal(linesDanger2.length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await runReminderTests();

function runHandoffTests() {
  const dir = mkdtempSync(join(tmpdir(), 'cache-guard-handoff-'));
  try {
    const transcriptPath = join(dir, 'transcript.jsonl');
    const outPath = join(dir, 'HANDOFF.md');
    const olderLongReq = 'A'.repeat(450);
    const latestLongReq = 'B'.repeat(900);
    const olderLongReply = 'R'.repeat(450);
    const latestLongReply = 'L'.repeat(1800);
    const sampleLines = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-09T12:00:00Z',
        content: '<USER_REQUEST>\nRefactor cache-guard thresholds\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nignore\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-09T12:00:05Z',
        content: `<USER_REQUEST>\n${olderLongReq}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T12:00:06Z',
        model: 'gemini-4-neon-medium',
        content: olderLongReply,
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-09T12:00:08Z',
        content: `<USER_REQUEST>\n${latestLongReq}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T12:00:10Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 185000,
        cache_read_tokens: 160000,
        content: `Completed adaptive thresholds and verified all unit tests pass. ${latestLongReply}`,
      }),
    ];
    writeFileSync(transcriptPath, `${sampleLines.join('\n')}\n`, 'utf8');

    const data = buildHandoffFromTranscript({
      transcriptPath,
      conversationId: 'conv-test-1',
      maxTurns: 3,
      maxReplyChars: 300,
    });
    assert.equal(data.model, 'gemini-4-neon-medium');
    assert.equal(data.lastInputTokens, 185000);
    assert.equal(data.firstUserRequest, 'Refactor cache-guard thresholds');
    assert.match(data.recentUserTurns[1].text, /\.\.\. \[truncated\]$/);
    assert.equal(data.recentUserTurns[2].text, latestLongReq);
    assert.match(data.recentAssistantReplies[0].text, /\.\.\. \[truncated\]$/);
    assert.equal(data.recentAssistantReplies[1].text.includes(latestLongReply), true);
    const md = renderHandoffMarkdown(data);
    assert.match(md, /Session Handoff/);
    assert.match(md, /conv-test-1/);
    assert.match(md, /Completed adaptive thresholds/);

    const cliRes = spawnSync(
      'node',
      [resolve(ROOT_DIR, 'scripts', 'handoff.mjs'), '--transcript', transcriptPath, '--conversation', 'conv-test-1', '--out', outPath],
      { cwd: ROOT_DIR, encoding: 'utf8' }
    );
    assert.equal(cliRes.status, 0);
    assert.equal(existsSync(outPath), true);
    assert.match(readFileSync(outPath, 'utf8'), /Refactor cache-guard thresholds/);

    // Verify detectConversationModel reads latest model from transcript.jsonl
    assert.equal(detectConversationModel('conv-test-1', transcriptPath), 'gemini-4-neon-medium');
    assert.equal(detectConversationModel('missing-conv', join(dir, 'nope.jsonl')), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

runHandoffTests();

function runHandoffModelInheritanceTests() {
  const base = 1_700_000_000_000;
  const state = { conversations: {} };

  // When currentModel is provided, CreateConversation directive inherits it and persists conv.lastModel
  let res = evaluatePreInvocation({
    payload: { conversationId: 'inherit1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 160_000, usedPct: 60, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 0.9 },
    config: { ...DEFAULT_CONFIG, dangerContextBlockEnabled: false },
    nowMs: base,
    currentModel: 'gemini-carbon-high',
  });
  assert.equal(state.conversations.inherit1.lastModel, 'gemini-carbon-high');
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /"model": "gemini-carbon-high"/);

  // Subsequent turn without currentModel reuses persisted conv.lastModel
  res = evaluatePreInvocation({
    payload: { conversationId: 'inherit1', invocationNum: 1 },
    state,
    metrics: { promptTokens: 195_000, usedPct: 72, cacheHitPct: 95, ttftSec: 4, sessionCostUsd: 1.1 },
    config: { ...DEFAULT_CONFIG, dangerContextBlockEnabled: false },
    nowMs: base + 10_000,
  });
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /"model": "gemini-carbon-high"/);

  // Low-hit block message also includes the detected model
  res = evaluatePreInvocation({
    payload: { conversationId: 'inheritBlock', invocationNum: 1, lastUserInput: '继续' },
    state,
    metrics: { promptTokens: 200_000, usedPct: 50, cacheHitPct: 0, ttftSec: 5, sessionCostUsd: 1.5 },
    config: DEFAULT_CONFIG,
    nowMs: base + 20_000,
    currentModel: 'gemini-helium-medium',
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /gemini-helium-medium/);
}

runHandoffModelInheritanceTests();

function runModeCliTests() {
  const dir = mkdtempSync(join(tmpdir(), 'cache-guard-mode-'));
  try {
    const cfgPath = join(dir, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ ttlWarnSec: 240, reminderEnabled: true }), 'utf8');

    const env = { ...process.env, PLUGIN_DATA: dir };
    const execMode = (args) =>
      spawnSync('node', [resolve(ROOT_DIR, 'scripts', 'mode.mjs'), ...args], {
        cwd: ROOT_DIR,
        env,
        encoding: 'utf8',
      });

    // Default status before efficiencyMode is set
    const statusBefore = JSON.parse(execMode(['status', '--json']).stdout);
    assert.equal(statusBefore.mode, 'balanced');
    assert.equal(statusBefore.explicit, false);

    // Switch to ultra while preserving existing custom keys
    const setUltra = execMode(['ultra', '--json']);
    assert.equal(setUltra.status, 0);
    const ultraRes = JSON.parse(setUltra.stdout);
    assert.equal(ultraRes.mode, 'ultra');
    assert.deepEqual(ultraRes.preservedKeys.sort(), ['reminderEnabled', 'ttlWarnSec']);

    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.efficiencyMode, 'ultra');
    assert.equal(saved.ttlWarnSec, 240);
    assert.equal(saved.reminderEnabled, true);

    // Switch back to balanced
    const setBalanced = execMode(['balanced']);
    assert.equal(setBalanced.status, 0);
    assert.match(setBalanced.stdout, /ultra -> balanced/);

    // Invalid mode fails cleanly
    const bad = execMode(['turbo']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Invalid mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

runModeCliTests();

function runUltraIdleAndStaleMetricsTests() {
  const base = 1_700_000_000_000;
  const state = { conversations: {} };

  // 1. Ultra mode tightens coldCompactBlockIdleSec to 240s (4m TTL cliff), blocking BEFORE burning cold cache
  state.conversations.ultraIdle = {
    turnCount: 3,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 0,
    lastBlockedTier: 0,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
  };
  let res = evaluatePreInvocation({
    payload: { conversationId: 'ultraIdle', invocationNum: 1, lastUserInput: '继续查一下' },
    state,
    metrics: { promptTokens: 82_000, usedPct: 32, cacheHitPct: 92, ttftSec: 3.2, sessionCostUsd: 0.54 },
    config: { ...DEFAULT_CONFIG, coldCompactBlockIdleSec: 5400, efficiencyMode: 'ultra', ttlWarnSec: 240 },
    explicitConfigKeys: new Set(['efficiencyMode', 'ttlWarnSec']),
    nowMs: base + 300_000, // 5m idle (> 240s ultra coldCompactBlockIdleSec)
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /防手滑拦截/);

  // 2. Stale live snapshot (metrics = null) still falls back to persisted conv.lastMetrics for idle block
  state.conversations.staleSnap = {
    turnCount: 4,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 0,
    lastBlockedTier: 0,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
    lastMetrics: { promptTokens: 82_000, usedPct: 32, contextLimit: 256_000, updatedAtMs: base },
  };
  res = evaluatePreInvocation({
    payload: { conversationId: 'staleSnap', invocationNum: 1, lastUserInput: '继续' },
    state,
    metrics: null,
    config: { ...DEFAULT_CONFIG, coldCompactBlockIdleSec: 5400, efficiencyMode: 'ultra', ttlWarnSec: 240 },
    explicitConfigKeys: new Set(['efficiencyMode', 'ttlWarnSec']),
    nowMs: base + 3_900_000, // 65m idle with stale snapshot
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /防手滑拦截/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /32\.0% \(82\.0k\)/);

  // 3. Low-hit block message mentions idle TTL expiry alongside model/effort/image causes
  state.conversations.lowHitMsg = {
    turnCount: 2,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 0,
    lastBlockedTier: 0,
    lastCacheDropTurn: -999,
    modelLockWarned: true,
  };
  res = evaluatePreInvocation({
    payload: { conversationId: 'lowHitMsg', invocationNum: 1, lastUserInput: '继续' },
    state,
    metrics: { promptTokens: 81_900, usedPct: 32, cacheHitPct: 0, ttftSec: 2.7, sessionCostUsd: 0.67 },
    config: { ...DEFAULT_CONFIG, coldCompactBlockIdleSec: 5400, efficiencyMode: 'ultra' },
    explicitConfigKeys: new Set(['efficiencyMode']),
    nowMs: base + 10_000,
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /停顿过久缓存过期/);
}

runUltraIdleAndStaleMetricsTests();

function runModelUpgradeGuardTests() {
  const base = 1_700_000_000_000;
  const state = { conversations: {} };

  // Model classification
  assert.equal(isLowTierModel('gemini-helium-medium'), true);
  assert.equal(isLowTierModel('gemini-hydrogen-low'), true);
  assert.equal(isLowTierModel('gemini-flash'), true);
  assert.equal(isLowTierModel('gemini-4-neon-medium'), false);
  assert.equal(isLowTierModel('gemini-carbon-high'), false);
  assert.equal(isLowTierModel('claude-opus-4'), false);
  assert.equal(isLowTierModel(''), false);

  // Orchestrator detection
  assert.equal(isOrchestratorModels(['claude-opus-5-5-medium', 'gemini-helium-medium']), true);
  assert.equal(isOrchestratorModels(['orchestrator-neon']), true);
  assert.equal(isOrchestratorModels(['gemini-helium-medium']), false);
  assert.equal(isOrchestratorModels(['claude-opus-5-5-medium']), false);

  // Heavy-task prompt detection
  assert.equal(isHeavyTaskPrompt('帮我做一次跨模块大重构和状态机排查'), true);
  assert.equal(isHeavyTaskPrompt('Run a security audit and concurrency review'), true);
  assert.equal(isHeavyTaskPrompt('帮我把按钮颜色改成蓝色'), false);
  assert.equal(isHeavyTaskPrompt('# Session Handoff\n## Original Goal\n架构设计'), false);

  // 1. Early-turn heavy-task hint fires once for low-tier model
  let res = evaluatePreInvocation({
    payload: { conversationId: 'upg1', invocationNum: 1, lastUserInput: '帮我做跨模块架构设计并拆解任务批量派 worker' },
    state,
    metrics: { promptTokens: 12_000, usedPct: 5, cacheHitPct: 80, ttftSec: 2, sessionCostUsd: 0.01 },
    config: DEFAULT_CONFIG,
    nowMs: base,
    currentModel: 'gemini-helium-medium',
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /主脑升档提示/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /gemini-4-neon-medium/);

  // Does not repeat on turn 2
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg1', invocationNum: 1, lastUserInput: '继续安全审计' },
    state,
    metrics: { promptTokens: 15_000, usedPct: 6, cacheHitPct: 90, ttftSec: 2, sessionCostUsd: 0.02 },
    config: DEFAULT_CONFIG,
    nowMs: base + 10_000,
    currentModel: 'gemini-helium-medium',
  });
  assert.deepEqual(res.output, {});

  // 2. High-tier model never gets upgrade hint or runaway block
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg2', invocationNum: 1, lastUserInput: '帮我做跨模块架构设计' },
    state,
    metrics: { promptTokens: 12_000, usedPct: 5, cacheHitPct: 80, ttftSec: 2, sessionCostUsd: 0.05 },
    config: DEFAULT_CONFIG,
    nowMs: base,
    currentModel: 'gemini-4-neon-medium',
  });
  assert.deepEqual(res.output, {});

  res = evaluatePreInvocation({
    payload: { conversationId: 'upg2', invocationNum: 7, lastUserInput: '继续' },
    state,
    metrics: { promptTokens: 60_000, usedPct: 24, cacheHitPct: 90, ttftSec: 2, sessionCostUsd: 0.1 },
    config: DEFAULT_CONFIG,
    nowMs: base + 10_000,
    currentModel: 'gemini-4-neon-medium',
  });
  assert.deepEqual(res.output, {});

  // 3. Dynamic runaway soft-warns standalone low-tier model at >=6 invocations, once per conversation
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg3', invocationNum: 6, lastUserInput: '继续查 bug' },
    state,
    metrics: { promptTokens: 25_000, usedPct: 10, cacheHitPct: 85, ttftSec: 2, sessionCostUsd: 0.04 },
    config: DEFAULT_CONFIG,
    nowMs: base,
    currentModel: 'gemini-helium-medium',
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /主脑升档提示/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /gemini-4-neon-medium/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /handoff\.mjs/);

  // Does not repeat soft warning on next step
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg3', invocationNum: 7, lastUserInput: '继续查 bug' },
    state,
    metrics: { promptTokens: 28_000, usedPct: 11, cacheHitPct: 85, ttftSec: 2, sessionCostUsd: 0.05 },
    config: DEFAULT_CONFIG,
    nowMs: base + 5_000,
    currentModel: 'gemini-helium-medium',
  });
  assert.deepEqual(res.output, {});

  // Escalates to hard block only at high runaway invocation count (>=12), once per conversation
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg3', invocationNum: 12, lastUserInput: '继续查 bug' },
    state,
    metrics: { promptTokens: 32_000, usedPct: 13, cacheHitPct: 85, ttftSec: 2, sessionCostUsd: 0.06 },
    config: DEFAULT_CONFIG,
    nowMs: base + 10_000,
    currentModel: 'gemini-helium-medium',
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /升档拦截/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /gemini-4-neon-medium/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /handoff\.mjs/);

  // Override / subsequent step passes through and never re-blocks in same conversation
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg3', invocationNum: 13, lastUserInput: '继续查 bug' },
    state,
    metrics: { promptTokens: 34_000, usedPct: 14, cacheHitPct: 85, ttftSec: 2, sessionCostUsd: 0.07 },
    config: DEFAULT_CONFIG,
    nowMs: base + 15_000,
    currentModel: 'gemini-helium-medium',
  });
  assert.deepEqual(res.output, {});

  // 4. Context >= 50k with >= 4 invocations triggers soft warning (non-blocking) for standalone low-tier
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg4', invocationNum: 4, lastUserInput: '继续改' },
    state,
    metrics: { promptTokens: 55_000, usedPct: 22, cacheHitPct: 90, ttftSec: 2, sessionCostUsd: 0.08 },
    config: DEFAULT_CONFIG,
    nowMs: base,
    currentModel: 'gemini-hydrogen-medium',
  });
  assert.equal(res.output.terminationBehavior, undefined);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /55\.0k/);
  assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /主脑升档提示/);

  // 5. High context (>=100k) with >= 8 invocations escalates to hard block for standalone low-tier
  res = evaluatePreInvocation({
    payload: { conversationId: 'upg4', invocationNum: 8, lastUserInput: '继续改' },
    state,
    metrics: { promptTokens: 105_000, usedPct: 42, cacheHitPct: 90, ttftSec: 2, sessionCostUsd: 0.14 },
    config: DEFAULT_CONFIG,
    nowMs: base + 10_000,
    currentModel: 'gemini-hydrogen-medium',
  });
  assert.equal(res.output.terminationBehavior, 'terminate');
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /105\.0k/);
  assert.match(res.output.injectSteps[0].errorMessage.userMessage, /升档拦截/);
}

function runOrchestratorExecutorTests() {
  const base = 1_700_000_000_000;
  const state = { conversations: {} };

  // 1. Executor in Orchestrator mode is NEVER blocked by modelUpgradeGuard, coldCompactBlock, cacheDropBlock, or dangerContextBlock
  state.conversations.orch1 = {
    turnCount: 3,
    lastSeenAtMs: base,
    lastTurnEndAtMs: base,
    lastActiveAtMs: base,
    lastContextWarnTier: 0,
    lastBlockedTier: 0,
    lastBlockedAtMs: 0,
    lastCacheDropTurn: -999,
    lastCacheDropBlockTurn: -999,
    modelLockWarned: true,
    seenModels: ['claude-opus-5-5-medium', 'gemini-helium-medium'],
  };
  let res = evaluatePreInvocation({
    payload: { conversationId: 'orch1', invocationNum: 4, lastUserInput: '继续' },
    state,
    metrics: { promptTokens: 102_000, usedPct: 40, cacheHitPct: 10, ttftSec: 2, sessionCostUsd: 1.5 },
    config: DEFAULT_CONFIG,
    nowMs: base + 120_000,
    currentModel: 'gemini-helium-medium',
    recentModels: ['claude-opus-5-5-medium', 'gemini-helium-medium'],
  });
  assert.equal(res.output.terminationBehavior, undefined);

  // Even at invocation 1 with danger-tier context + cold idle + 0% cache hit, executor runs uninterrupted
  state.conversations.orch1.lastTurnEndAtMs = base;
  res = evaluatePreInvocation({
    payload: { conversationId: 'orch1', invocationNum: 1, lastUserInput: '继续执行' },
    state,
    metrics: { promptTokens: 190_000, usedPct: 76, cacheHitPct: 0, ttftSec: 3, sessionCostUsd: 2.0 },
    config: DEFAULT_CONFIG,
    nowMs: base + 600_000,
    currentModel: 'gemini-helium-medium',
    recentModels: ['claude-opus-5-5-medium', 'gemini-helium-medium'],
  });
  assert.equal(res.output.terminationBehavior, undefined);

  // 2. Planner turn switching back from executor in Orchestrator mode is NOT blocked by cacheDropBlock
  res = evaluatePreInvocation({
    payload: { conversationId: 'orch2', invocationNum: 1, lastUserInput: '优化 LinkedIn' },
    state,
    metrics: { promptTokens: 145_000, usedPct: 58, cacheHitPct: 25.1, ttftSec: 3, sessionCostUsd: 1.2 },
    config: { ...DEFAULT_CONFIG, cacheDropBlockMinTokens: 100_000 },
    nowMs: base + 10_000,
    currentModel: 'claude-opus-5-5-medium',
    recentModels: ['claude-opus-5-5-medium', 'gemini-helium-medium'],
  });
  assert.equal(res.output.terminationBehavior, undefined);

  // 3. detectConversationModels extracts distinct chronological models from transcript
  const tmpDir = mkdtempSync(join(tmpdir(), 'cg-orch-'));
  try {
    const txPath = join(tmpDir, 'transcript.jsonl');
    writeFileSync(
      txPath,
      [
        JSON.stringify({ model: 'claude-opus-5-5-medium' }),
        JSON.stringify({ model: 'gemini-helium-medium' }),
        JSON.stringify({ model: 'gemini-helium-medium' }),
        JSON.stringify({ model: 'claude-opus-5-5-medium' }),
      ].join('\n') + '\n',
      'utf8'
    );
    assert.deepEqual(detectConversationModels('t1', txPath), ['gemini-helium-medium', 'claude-opus-5-5-medium']);
    assert.equal(detectConversationModel('t1', txPath), 'claude-opus-5-5-medium');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

runModelUpgradeGuardTests();
runOrchestratorExecutorTests();
console.log('cache-guard tests passed.');
