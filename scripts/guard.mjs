import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULTS = {
  ttlWarnSec: 1800,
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
  defaultHandoffModel: 'gemini-helium-medium',
  modelUpgradeGuardEnabled: true,
  modelUpgradeTarget: 'gemini-4-neon-medium',
  modelUpgradeMaxTurn: 2,
  modelUpgradeWarnInvocations: 6,
  modelUpgradeMinTokens: 50_000,
  modelUpgradeBlockInvocations: 12,
  modelUpgradeBlockMinTokens: 100_000,
  coldCompactBlockEnabled: true,
  coldCompactBlockPct: 25,
  coldCompactBlockIdleSec: 5400,
  cacheDropBlockEnabled: true,
  cacheDropBlockMinTokens: 150_000,
  dangerContextBlockEnabled: true,
  blockOverrideWindowSec: 60,
  adaptiveThresholds: true,
  efficiencyMode: 'balanced',
  toolLoopGuardEnabled: true,
  toolLoopWarnInvocations: 8,
  toolLoopMinTokens: 80_000,
  toolLoopCooldownInvocations: 4,
  useUserMarkdown: false,
  reminderEnabled: false,
  reminderPreWarnSec: 3000,
  reminderExpireSec: 3600,
  reminderMinContextTokens: 80_000,
  maxSnapshotAgeMs: 5 * 60_000,
  stateRetentionMs: 7 * 24 * 60 * 60_000,
};

function readJsonSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, filePath);
  } catch {
    // Fail open: state persistence failure must never block the agent loop.
  }
}

function resolvePluginDataDir() {
  const envData = String(process.env.PLUGIN_DATA || '').trim();
  if (envData && !envData.includes('${')) {
    return envData;
  }
  const geminiBase = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  return join(geminiBase, 'antigravity', 'plugin_data', 'cache-guard');
}

function resolveSnapshotCandidates(transcriptPath) {
  const candidates = [];
  const explicit = String(process.env.USAGE_MONITOR_SNAPSHOT_PATH || '').trim();
  if (explicit) candidates.push(explicit);

  // Infer product root (antigravity / antigravity-cli / antigravity-ide) from transcriptPath when available.
  if (transcriptPath) {
    const match = String(transcriptPath).match(/^(.*[/\\]\.gemini[/\\][^/\\]+)/i);
    if (match) {
      candidates.push(join(match[1], 'sidecar_data', 'usage-monitor', 'panel', 'data', 'cli-status-snapshot.json'));
    }
  }

  const geminiBase = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  for (const dir of ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-idea']) {
    const p = join(geminiBase, dir, 'sidecar_data', 'usage-monitor', 'panel', 'data', 'cli-status-snapshot.json');
    if (!candidates.includes(p)) candidates.push(p);
  }
  return candidates;
}

function resolveTranscriptPath(conversationId, transcriptPath) {
  if (transcriptPath && existsSync(transcriptPath)) {
    return transcriptPath;
  }
  if (!conversationId) return '';
  const geminiBase = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  for (const dir of ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-idea']) {
    const p = join(geminiBase, dir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(p)) return p;
  }
  return '';
}

/**
 * Reads the tail of a conversation transcript to detect its most recently used model ID.
 */
export function detectConversationModel(conversationId, transcriptPath) {
  const models = detectConversationModels(conversationId, transcriptPath);
  return models.length > 0 ? models[models.length - 1] : '';
}

/**
 * Reads the tail of a conversation transcript to detect unique model IDs in chronological order.
 */
export function detectConversationModels(conversationId, transcriptPath) {
  const target = resolveTranscriptPath(conversationId, transcriptPath);
  if (!target) return [];
  let fd;
  try {
    const size = statSync(target).size;
    if (size <= 0) return [];
    const maxBytes = 256 * 1024;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(target, 'r');
    const bytesRead = readSync(fd, buf, 0, len, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split(/\r?\n/);
    const seen = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || !line.includes('"model"')) continue;
      try {
        const obj = JSON.parse(line);
        if (typeof obj?.model === 'string' && obj.model.trim()) {
          const m = obj.model.trim();
          const idx = seen.indexOf(m);
          if (idx !== -1) seen.splice(idx, 1);
          seen.push(m);
        }
      } catch {
        // Ignore truncated first line when reading from an offset.
      }
    }
    return seen;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function loadActiveConversationMetrics(conversationId, transcriptPath, maxAgeMs, nowMs) {
  if (!conversationId) return null;
  for (const candidate of resolveSnapshotCandidates(transcriptPath)) {
    const snap = readJsonSafe(candidate);
    if (!snap || typeof snap !== 'object') continue;
    const updatedAtMs = Number(snap.updatedAtMs || 0);
    if (updatedAtMs > 0 && nowMs - updatedAtMs > maxAgeMs) continue;
    const active = snap.activeConversation;
    if (active && active.cascadeId === conversationId) {
      const explicitLimit = Number(active.contextLimit ?? active.contextWindowTokens ?? 0);
      return {
        promptTokens: Number(active.latestPromptTokens ?? 0),
        usedPct: Number(active.usedPct ?? 0),
        contextLimit: explicitLimit > 0 && Number.isFinite(explicitLimit) ? explicitLimit : null,
        cacheHitPct: active.latestCacheHitPct != null ? Number(active.latestCacheHitPct) : null,
        ttftSec: active.latestTtftSec != null ? Number(active.latestTtftSec) : null,
        sessionCostUsd: active.sessionCostUsd != null ? Number(active.sessionCostUsd) : null,
      };
    }
  }
  return null;
}

function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatUsageLabel(promptTokens, usedPct) {
  const tok = formatTokens(promptTokens);
  if (usedPct > 0 && Number.isFinite(usedPct)) {
    return `${usedPct.toFixed(1)}% (${tok})`;
  }
  return tok;
}

function formatDuration(sec) {
  if (sec >= 3600) return `${(sec / 3600).toFixed(1)}h`;
  if (sec >= 60) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec % 60);
    return s > 0 ? `${m}m${s}s` : `${m}m`;
  }
  return `${Math.round(sec)}s`;
}

function cancelReminder(conv) {
  if (!conv) return;
  const pid = Number(conv.reminderPid || 0);
  if (pid > 0 && pid !== process.pid) {
    try {
      process.kill(pid);
    } catch {
      // Already exited or inaccessible.
    }
  }
  conv.reminderPid = 0;
  conv.reminderToken = '';
}

function scheduleReminder({ statePath, conversationId, token, promptTokens, usedPct, config, instantAlert = null }) {
  if (!config.reminderEnabled) return 0;
  const preWarnSec = Number(config.reminderPreWarnSec || 0);
  const expireSec = Number(config.reminderExpireSec || 0);
  const hasStages = (preWarnSec > 0 || expireSec > 0) && promptTokens >= Number(config.reminderMinContextTokens || 0);
  if (!hasStages && !instantAlert) return 0;

  const reminderScript = join(dirname(fileURLToPath(import.meta.url)), 'reminder.mjs');
  if (!existsSync(reminderScript)) return 0;

  try {
    const child = spawn(
      process.execPath,
      [
        reminderScript,
        JSON.stringify({
          statePath,
          conversationId,
          token,
          promptTokens,
          usedPct,
          preWarnSec: hasStages ? preWarnSec : 0,
          expireSec: hasStages ? expireSec : 0,
          instantAlert,
        }),
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      }
    );
    child.unref();
    return Number(child.pid || 0);
  } catch {
    return 0;
  }
}

function pruneOldConversations(state, nowMs, retentionMs) {
  const convs = state.conversations || {};
  for (const [id, entry] of Object.entries(convs)) {
    const last = Number(entry?.lastSeenAtMs || 0);
    if (last > 0 && nowMs - last > retentionMs) {
      delete convs[id];
    }
  }
}

function isHandoffOrCompactInput(lastUserInput) {
  const text = String(lastUserInput || '').trim();
  if (!text) return false;
  return /^\/compact\b/i.test(text) || /(总结|交接|新开|handoff|compact)/i.test(text);
}

/**
 * Returns true for lower-tier models eligible for heavy-task upgrade prompts.
 */
export function isLowTierModel(modelId) {
  const m = String(modelId || '').trim().toLowerCase();
  if (!m) return false;
  if (/(neon|carbon|pro|opus|sonnet|ultra|orchestrator)/i.test(m)) return false;
  return /(helium|hydrogen|flash[-_]?lite|flash)/i.test(m);
}

/**
 * Detects whether a conversation is running in Orchestrator planner+executor mode.
 */
export function isOrchestratorModels(models = []) {
  const list = Array.isArray(models) ? models.filter((m) => typeof m === 'string' && m.trim()) : [];
  if (list.some((m) => /orchestrator/i.test(m))) return true;
  let hasHighTier = false;
  let hasLowTier = false;
  for (const m of list) {
    if (isLowTierModel(m)) {
      hasLowTier = true;
    } else {
      hasHighTier = true;
    }
  }
  return hasHighTier && hasLowTier;
}

/**
 * Detects high-complexity prompts where a low-tier model is likely to rework or mis-delegate.
 */
export function isHeavyTaskPrompt(lastUserInput) {
  const text = String(lastUserInput || '').trim();
  if (!text || text.startsWith('# Session Handoff') || isHandoffOrCompactInput(text)) {
    return false;
  }
  return /(架构设计|整体架构|系统设计|重构方案|跨模块|大重构|状态机|并发排查|竞态|死锁|安全审计|漏洞审计|迁移方案|拆解任务.{0,8}(?:派|worker|并行)|批量.{0,6}worker|多路.{0,6}worker|\b(?:architect(?:ure|ural)|cross-module|major refactor|state machine|concurrency|race condition|deadlock|security audit|migration plan|multi-worker|parallel workers?)\b)/i.test(
    text
  );
}

function buildBlockOutput(userMessage) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

/**
 * Builds a copy-pasteable local terminal command for zero-token handoff extraction.
 */
function formatHandoffCommand(conversationId) {
  const handoffScript = join(dirname(fileURLToPath(import.meta.url)), 'handoff.mjs');
  const convFlag = conversationId ? ` -c ${conversationId}` : '';
  return `node "${handoffScript}"${convFlag}`;
}

export function inferContextLimit(metrics) {
  if (!metrics) return null;
  const explicit = Number(metrics.contextLimit ?? metrics.contextWindowTokens ?? 0);
  if (explicit > 0 && Number.isFinite(explicit)) return explicit;
  const promptTokens = Number(metrics.promptTokens ?? 0);
  const usedPct = Number(metrics.usedPct ?? 0);
  if (promptTokens >= 5_000 && usedPct >= 2 && Number.isFinite(usedPct)) {
    return Math.round(promptTokens / (usedPct / 100));
  }
  return null;
}

export function resolveEfficiencyPreset(config, explicitKeys = new Set()) {
  if (!config || config.efficiencyMode !== 'ultra') return config;
  const ultraDefaults = {
    contextWarnTokens: 130_000,
    contextDangerTokens: 175_000,
    contextRepeatStepTokens: 35_000,
    contextWarnPct: 55,
    contextDangerPct: 70,
    cacheDropBlockMinTokens: 70_000,
    coldCompactBlockIdleSec: 240,
    modelLockMinTokens: 40_000,
    toolLoopWarnInvocations: 6,
    toolLoopMinTokens: 50_000,
    toolLoopCooldownInvocations: 4,
  };
  const resolved = { ...config };
  for (const [k, v] of Object.entries(ultraDefaults)) {
    if (!explicitKeys.has(k)) {
      resolved[k] = v;
    }
  }
  return resolved;
}

export function resolveAdaptiveThresholds(metrics, config, explicitKeys = new Set()) {
  const baseConfig = resolveEfficiencyPreset(config, explicitKeys);
  if (!baseConfig || baseConfig.adaptiveThresholds === false) return baseConfig;
  const limit = inferContextLimit(metrics);
  if (!limit) return baseConfig;

  const isUltra = baseConfig.efficiencyMode === 'ultra';
  let tier;
  if (limit <= 220_000) {
    tier = isUltra
      ? {
          contextWarnTokens: 100_000,
          contextDangerTokens: 140_000,
          contextRepeatStepTokens: 30_000,
          cacheDropBlockMinTokens: 60_000,
        }
      : {
          contextWarnTokens: 120_000,
          contextDangerTokens: 150_000,
          contextRepeatStepTokens: 30_000,
          cacheDropBlockMinTokens: 100_000,
        };
  } else if (limit <= 320_000) {
    tier = isUltra
      ? {
          contextWarnTokens: 130_000,
          contextDangerTokens: 175_000,
          contextRepeatStepTokens: 35_000,
          cacheDropBlockMinTokens: 70_000,
        }
      : {
          contextWarnTokens: 150_000,
          contextDangerTokens: 190_000,
          contextRepeatStepTokens: 35_000,
          cacheDropBlockMinTokens: 120_000,
        };
  } else if (limit <= 650_000) {
    tier = isUltra
      ? {
          contextWarnTokens: 150_000,
          contextDangerTokens: 220_000,
          contextRepeatStepTokens: 45_000,
          cacheDropBlockMinTokens: 80_000,
        }
      : {
          contextWarnTokens: 180_000,
          contextDangerTokens: 250_000,
          contextRepeatStepTokens: 50_000,
          cacheDropBlockMinTokens: 150_000,
        };
  } else {
    tier = isUltra
      ? {
          contextWarnTokens: 180_000,
          contextDangerTokens: 260_000,
          contextRepeatStepTokens: 50_000,
          cacheDropBlockMinTokens: 90_000,
        }
      : {
          contextWarnTokens: 200_000,
          contextDangerTokens: 300_000,
          contextRepeatStepTokens: 60_000,
          cacheDropBlockMinTokens: 160_000,
        };
  }

  const resolved = { ...baseConfig };
  for (const [k, v] of Object.entries(tier)) {
    if (!explicitKeys.has(k)) {
      resolved[k] = v;
    }
  }
  return resolved;
}

function computeContextTier(metrics, config) {
  if (!metrics) return 0;
  const promptTokens = Number(metrics.promptTokens || 0);
  const usedPct = Number(metrics.usedPct || 0);
  if (promptTokens < config.contextWarnTokens && usedPct < config.contextWarnPct) {
    return 0;
  }
  if (promptTokens >= config.contextDangerTokens || usedPct >= config.contextDangerPct) {
    const stepsAbove = Math.max(
      0,
      Math.floor((promptTokens - config.contextDangerTokens) / config.contextRepeatStepTokens)
    );
    return 2 + stepsAbove;
  }
  return 1;
}

export function evaluatePreInvocation({
  payload,
  state,
  metrics,
  config,
  nowMs,
  explicitConfigKeys,
  currentModel = '',
  recentModels = [],
}) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return { output: {}, stateChanged: false };

  const invocationNum = Number(payload?.invocationNum ?? 1);
  const conv = state.conversations[conversationId] || {
    turnCount: 0,
    lastSeenAtMs: nowMs,
    lastTurnEndAtMs: 0,
    lastActiveAtMs: 0,
    lastContextWarnTier: 0,
    lastBlockedTier: 0,
    lastBlockedAtMs: 0,
    lastCacheDropTurn: -999,
    lastCacheDropBlockTurn: -999,
    lastToolLoopWarnInvocation: 0,
    modelLockWarned: false,
  };

  const seenModels = Array.isArray(conv.seenModels) ? [...conv.seenModels] : [];
  const addSeenModel = (m) => {
    const trimmed = String(m || '').trim();
    if (!trimmed) return;
    if (!seenModels.includes(trimmed)) {
      seenModels.push(trimmed);
      if (seenModels.length > 8) seenModels.shift();
    }
  };
  if (conv.lastModel) addSeenModel(conv.lastModel);
  for (const m of Array.isArray(recentModels) ? recentModels : []) addSeenModel(m);
  if (typeof currentModel === 'string' && currentModel.trim()) {
    conv.lastModel = currentModel.trim();
    addSeenModel(conv.lastModel);
  }
  conv.seenModels = seenModels;

  const handoffModel =
    String(conv.lastModel || '').trim() ||
    String(config.defaultHandoffModel || DEFAULTS.defaultHandoffModel).trim();
  const activeModel = String(currentModel || conv.lastModel || '').trim();
  const upgradeTarget = String(config.modelUpgradeTarget || DEFAULTS.modelUpgradeTarget).trim();
  const isOrchestratorMode = isOrchestratorModels(seenModels);
  const isOrchestratorExecutor = isOrchestratorMode && isLowTierModel(activeModel);
  const isLowTier =
    config.modelUpgradeGuardEnabled !== false &&
    !isOrchestratorMode &&
    isLowTierModel(activeModel);

  if (metrics && Number(metrics.promptTokens || 0) > 0) {
    conv.lastMetrics = {
      promptTokens: Number(metrics.promptTokens),
      usedPct: Number(metrics.usedPct || 0),
      contextLimit: inferContextLimit(metrics),
      updatedAtMs: nowMs,
    };
  }

  // Fall back to persisted token/window size when the live snapshot is stale (>5m idle/sleep),
  // leaving cacheHitPct/ttftSec/cost null so post-step hit checks never fire on stale values.
  const activeMetrics =
    metrics ||
    (conv.lastMetrics && Number(conv.lastMetrics.promptTokens || 0) > 0
      ? {
          promptTokens: Number(conv.lastMetrics.promptTokens || 0),
          usedPct: Number(conv.lastMetrics.usedPct || 0),
          contextLimit: conv.lastMetrics.contextLimit ?? null,
          cacheHitPct: null,
          ttftSec: null,
          sessionCostUsd: null,
        }
      : null);

  const effectiveConfig = explicitConfigKeys
    ? resolveAdaptiveThresholds(activeMetrics, config, explicitConfigKeys)
    : resolveEfficiencyPreset(config);
  config = effectiveConfig;

  if (invocationNum === 1) {
    conv.turnCount = Number(conv.turnCount || 0) + 1;
    conv.lastToolLoopWarnInvocation = 0;
  }
  conv.lastSeenAtMs = nowMs;

  const alerts = [];
  const promptTokens = activeMetrics ? Number(activeMetrics.promptTokens || 0) : 0;
  const usedPct = activeMetrics ? Number(activeMetrics.usedPct || 0) : 0;
  const cacheHitPct = activeMetrics?.cacheHitPct ?? null;
  const hasValidCacheHit = cacheHitPct !== null && Number.isFinite(cacheHitPct);
  const usageLabel = formatUsageLabel(promptTokens, usedPct);
  let suggestAutoHandoff = false;
  let idleSec = 0;

  const overrideWindowSec = Number(config.blockOverrideWindowSec ?? DEFAULTS.blockOverrideWindowSec);
  const isWithinOverrideWindow =
    Number(conv.lastBlockedAtMs || 0) > 0 &&
    overrideWindowSec > 0 &&
    (nowMs - Number(conv.lastBlockedAtMs)) / 1000 <= overrideWindowSec;

  if (isWithinOverrideWindow) {
    conv.lastBlockedAtMs = 0;
  }

  const bypassBlock = isWithinOverrideWindow || isHandoffOrCompactInput(payload?.lastUserInput);

  // 0. Low-tier model dynamic runaway gate (never fires in Orchestrator planner+executor mode)
  // Soft warn at moderate step/token count; hard block only at high runaway thresholds.
  const upgradeWarnInvocations = Number(config.modelUpgradeWarnInvocations ?? DEFAULTS.modelUpgradeWarnInvocations);
  const upgradeMinTokens = Number(config.modelUpgradeMinTokens ?? DEFAULTS.modelUpgradeMinTokens);
  const upgradeBlockInvocations = Number(
    config.modelUpgradeBlockInvocations ?? DEFAULTS.modelUpgradeBlockInvocations
  );
  const upgradeBlockMinTokens = Number(
    config.modelUpgradeBlockMinTokens ?? DEFAULTS.modelUpgradeBlockMinTokens
  );
  const isLowTierRunawayBlock =
    isLowTier &&
    (invocationNum >= upgradeBlockInvocations ||
      (promptTokens >= upgradeBlockMinTokens && invocationNum >= 8));

  if (!bypassBlock && isLowTierRunawayBlock && !conv.modelUpgradeBlocked) {
    conv.modelUpgradeBlocked = true;
    conv.modelUpgradeWarned = true;
    conv.lastBlockedAtMs = nowMs;
    conv.lastActiveAtMs = nowMs;
    state.conversations[conversationId] = conv;
    const reasonLabel =
      invocationNum >= upgradeBlockInvocations
        ? `当前第 ${invocationNum} 步仍在密集调工具`
        : `上下文已达 ${usageLabel} 且已连续调用 ${invocationNum} 步`;
    return {
      output: buildBlockOutput(
        `🛑 [cache-guard 升档拦截] 检测到低阶主脑 \`${activeModel}\` 正在硬扛高消耗任务（${reasonLabel}），继续盲目试错容易打转或拆错单。\n建议操作（二选一）：\n1. **新开会话升档到 \`${upgradeTarget}\`（推荐，不打穿当前缓存）**：打开本地终端提取零 Token 摘要，粘贴到选择 \`${upgradeTarget}\` 的新会话：\n   \`${formatHandoffCommand(conversationId)}\`\n2. **强行继续**：${overrideWindowSec} 秒内再发一次即可放行（本会话不再重复拦截升档）。`
      ),
      stateChanged: true,
    };
  }

  const isLowTierRunawayWarn =
    isLowTier &&
    (invocationNum >= upgradeWarnInvocations ||
      (promptTokens >= upgradeMinTokens && invocationNum >= 4));

  if (isLowTierRunawayWarn && !conv.modelUpgradeWarned && !conv.modelUpgradeBlocked) {
    conv.modelUpgradeWarned = true;
    const reasonLabel =
      invocationNum >= upgradeWarnInvocations
        ? `当前第 ${invocationNum} 步仍在调工具`
        : `上下文已达 ${usageLabel} 且已连续调用 ${invocationNum} 步`;
    alerts.push(
      `🧠 **主脑升档提示（\`${activeModel}\`）**：检测到 ${reasonLabel}（非阻断提醒）。若感觉在打转或任务偏复杂，建议新开会话升档到 \`${upgradeTarget}\`：\n\`${formatHandoffCommand(conversationId)}\``
    );
  }

  // Compute context tier upfront so pre-emptive gates and alerts share one source of truth.
  const contextTier = computeContextTier(activeMetrics, config);

  const coldCompactBlockIdleSec = Number(config.coldCompactBlockIdleSec ?? DEFAULTS.coldCompactBlockIdleSec);

  // 1. Prompt Cache TTL idle gap check (only at the start of a new user turn)
  if (invocationNum === 1 && conv.lastTurnEndAtMs > 0) {
    idleSec = (nowMs - conv.lastTurnEndAtMs) / 1000;
    conv.lastTurnEndAtMs = 0;

    const coldCompactBlockPct = Number(config.coldCompactBlockPct ?? DEFAULTS.coldCompactBlockPct);
    const isHighContextForColdBlock =
      (coldCompactBlockPct > 0 && usedPct >= coldCompactBlockPct) ||
      promptTokens >= config.contextWarnTokens;

    if (
      !bypassBlock &&
      !isOrchestratorExecutor &&
      config.coldCompactBlockEnabled !== false &&
      activeMetrics &&
      idleSec >= coldCompactBlockIdleSec &&
      isHighContextForColdBlock
    ) {
      conv.lastBlockedAtMs = nowMs;
      conv.lastActiveAtMs = nowMs;
      state.conversations[conversationId] = conv;
      return {
        output: buildBlockOutput(
          `🛑 [cache-guard 防手滑拦截] 缓存已冷（空闲 ${formatDuration(idleSec)}）且当前上下文已达 **${usageLabel}**，直接发送将按原价冷重读全部上下文。\n建议操作（三选一）：\n1. **开新对话零 Token 交接（首选，最省钱干净）**：代码已落盘直接开新会话读文件/diff 更划算；可用本地终端提取摘要粘贴到新会话：\n   \`${formatHandoffCommand(conversationId)}\`\n2. **冷缓存下慎用 \`/compact\`**：\`/compact\` 仍会按全价冷重读旧历史并额外付总结 output（应趁缓存热时在离开前压；仅在未落盘且需继续长干时发 \`/compact\`）。\n3. **强行继续**：仅适合短上下文或马上连续重度交互十来轮摊薄预热费；${overrideWindowSec} 秒内再发一次即可放行。`
        ),
        stateChanged: true,
      };
    }

    if (promptTokens >= config.ttlMinContextTokens && idleSec >= config.ttlWarnSec) {
      const ttlAdvice =
        promptTokens >= 50_000
          ? '代码已落盘优先开新对话（冷缓存下勿再 `/compact`，避免全价重读+总结开销）。'
          : '当前上下文较短，直接续聊或马上连续重度开发影响较小。';
      alerts.push(
        `⏳ **Cache TTL 提示**：距离上轮结束已间隔 **${formatDuration(idleSec)}**（\`${usageLabel}\`），Prompt Cache 可能已过期。${ttlAdvice}`
      );
    }
  }

  // 1b. Pre-emptive gate: high context + broken/cold cache (e.g. 0% hit after model/effort switch or image read)
  const cacheDropBlockMinTokens = Number(config.cacheDropBlockMinTokens ?? DEFAULTS.cacheDropBlockMinTokens);
  const isHighContextForCacheDropBlock =
    (cacheDropBlockMinTokens > 0 && promptTokens >= cacheDropBlockMinTokens) ||
    usedPct >= config.contextWarnPct;

  // Skip cache-drop hard blocks in Orchestrator mode because planner/executor alternation naturally drops cache hit.
  if (
    invocationNum === 1 &&
    !bypassBlock &&
    !isOrchestratorMode &&
    config.cacheDropBlockEnabled !== false &&
    activeMetrics &&
    hasValidCacheHit &&
    cacheHitPct < config.cacheHitLowPct &&
    isHighContextForCacheDropBlock &&
    conv.turnCount - Number(conv.lastCacheDropBlockTurn ?? -999) >= config.cacheDropCooldownTurns
  ) {
    conv.lastBlockedAtMs = nowMs;
    conv.lastCacheDropBlockTurn = conv.turnCount;
    conv.lastCacheDropTurn = conv.turnCount;
    conv.lastActiveAtMs = nowMs;
    state.conversations[conversationId] = conv;
    return {
      output: buildBlockOutput(
        `🛑 [cache-guard 低命中拦截] 上下文已达 **${usageLabel}**，但上步缓存命中率跌至 **${cacheHitPct}%**（常见于停顿过久缓存过期/切模型/切思考深度/主会话读图打穿缓存）。继续发送将按高价冷重读。\n建议操作（二选一）：\n1. **新开会话零 Token 交接（推荐）**：勿让本会话多跑一轮，打开本地终端运行以下命令提取摘要，再粘贴到新会话（新会话建议锁定单模型：\`${handoffModel}\`）：\n   \`${formatHandoffCommand(conversationId)}\`\n2. **强行继续**：${overrideWindowSec} 秒内再发一次即可放行（将按冷重读计费）。`
      ),
      stateChanged: true,
    };
  }

  // 1c. Pre-emptive gate: danger-tier high context (once per conversation; never interrupt Orchestrator executor)
  if (
    invocationNum === 1 &&
    !bypassBlock &&
    !isOrchestratorExecutor &&
    config.dangerContextBlockEnabled !== false &&
    activeMetrics &&
    contextTier >= 2 &&
    Number(conv.lastBlockedTier || 0) < 2
  ) {
    conv.lastBlockedAtMs = nowMs;
    conv.lastBlockedTier = contextTier;
    conv.lastContextWarnTier = Math.max(Number(conv.lastContextWarnTier || 0), contextTier);
    conv.lastActiveAtMs = nowMs;
    state.conversations[conversationId] = conv;
    return {
      output: buildBlockOutput(
        `🛑 [cache-guard 高水位拦截] 上下文已达危险线 **${usageLabel}**（警戒线 ${config.contextDangerPct}% / ${formatTokens(config.contextDangerTokens)}）。\n建议操作（三选一）：\n1. **新开会话零 Token 交接（推荐）**：打开本地终端运行以下命令提取摘要，再粘贴到新会话：\n   \`${formatHandoffCommand(conversationId)}\`\n2. **本会话压缩**：直接发送 \`/compact\`。\n3. **强行继续**：${overrideWindowSec} 秒内再发一次即可放行。`
      ),
      stateChanged: true,
    };
  }

  const cacheIsCold =
    idleSec >= coldCompactBlockIdleSec || (hasValidCacheHit && cacheHitPct < config.cacheHitLowPct);

  // 0b. Early-turn heavy-task upgrade hint (gentle one-time prompt for standalone low-tier models)
  const upgradeMaxTurn = Number(config.modelUpgradeMaxTurn ?? DEFAULTS.modelUpgradeMaxTurn);
  if (
    invocationNum === 1 &&
    isLowTier &&
    !conv.modelUpgradeHinted &&
    conv.turnCount <= upgradeMaxTurn &&
    isHeavyTaskPrompt(payload?.lastUserInput)
  ) {
    conv.modelUpgradeHinted = true;
    alerts.push(
      `🧠 **主脑升档提示（\`${activeModel}\`）**：检测到高复杂度任务（架构/大重构/并发/安全审计/多路派单），建议先切到 \`${upgradeTarget}\` 开新会话规划或拆单，避免低阶模型拆错导致下游返工。`
    );
  }

  // 2. Context bloat threshold check (tiered + anti-spam across turns)
  let contextAlertAdded = false;
  if (contextTier > 0) {
    const shouldNotifyContext =
      contextTier > Number(conv.lastContextWarnTier || 0) &&
      (invocationNum === 1 || contextTier >= 2);

    if (shouldNotifyContext) {
      conv.lastContextWarnTier = contextTier;
      suggestAutoHandoff = true;
      contextAlertAdded = true;
      if (contextTier >= 2) {
        alerts.push(
          cacheIsCold
            ? `🔴 **高上下文预警（\`${usageLabel}\`）**：已超警戒线且缓存已冷，**首选直接开新对话**（勿多跑一轮总结，也勿在冷缓存下 \`/compact\` 白付全价重读+总结费）。`
            : `🔴 **高上下文预警（\`${usageLabel}\`）**：已超警戒线（\`${config.contextDangerPct}%\` / \`${formatTokens(config.contextDangerTokens)}\`），建议本轮收尾后趁热 \`/compact\` 或回复「好」自动新开接力会话。`
        );
      } else {
        alerts.push(
          cacheIsCold
            ? `🟡 **上下文水位提示（\`${usageLabel}\`）**：已达水位线且缓存已冷，代码已落盘建议**直接开新对话**（\`/compact\` 应趁缓存热时在离开前使用，冷掉后再压不划算）。`
            : `🟡 **上下文水位提示（\`${usageLabel}\`）**：已达水位线（\`${config.contextWarnPct}%\` / \`${formatTokens(config.contextWarnTokens)}\`），可考虑在当前里程碑后趁热 \`/compact\` 或自动新开接力会话。`
        );
      }
    }
  }

  // 3. Sudden cache-hit drop check
  let cacheDropAlertAdded = false;
  if (
    invocationNum === 1 &&
    activeMetrics &&
    hasValidCacheHit &&
    promptTokens >= config.cacheDropMinTokens &&
    cacheHitPct < config.cacheHitLowPct &&
    conv.turnCount - Number(conv.lastCacheDropTurn ?? -999) >= config.cacheDropCooldownTurns
  ) {
    conv.lastCacheDropTurn = conv.turnCount;
    cacheDropAlertAdded = true;
    alerts.push(
      `⚠️ **缓存命中率偏低（${cacheHitPct}%）**：\`${usageLabel}\` 下命中率跌破 \`${config.cacheHitLowPct}%\`（常见于停顿过久、Orchestrator 切模型、改思考深度或主会话读图；中长对话建议锁单模型：当前/默认→\`${handoffModel}\`，复杂架构可按需用 Neon/Carbon）。`
    );
  }

  // 4. Mid/long-context single-model lock reminder (once per conversation, deduplicated if cache-drop already mentioned it)
  const modelLockMinTokens = Number(config.modelLockMinTokens ?? DEFAULTS.modelLockMinTokens);
  if (
    invocationNum === 1 &&
    config.modelLockHintEnabled !== false &&
    activeMetrics &&
    modelLockMinTokens > 0 &&
    promptTokens >= modelLockMinTokens &&
    !conv.modelLockWarned
  ) {
    conv.modelLockWarned = true;
    if (!cacheDropAlertAdded) {
      alerts.push(
        contextAlertAdded
          ? `🎯 **锁模与降档提示**：已超 \`${formatTokens(modelLockMinTokens)}\`，建议锁单模型（默认/新开→\`${handoffModel}\`，复杂架构→Neon/Carbon 定案落盘后切 \`${handoffModel}\` 执行；git push/跑命令等杂活交本地终端）且勿中途改思考深度。`
          : `🎯 **中长对话锁模提示（\`${usageLabel}\`）**：已达 \`${formatTokens(modelLockMinTokens)}\`，跨模型切换打穿缓存成本高于模型差价。常规/明确修改→新开 \`${handoffModel}\`；复杂架构→Neon/Carbon 定案落盘后切 \`${handoffModel}\` 执行（勿中途改思考深度，纯命令行杂活交本地终端）。`
      );
    }
  }

  // 5. High-invocation tool-loop guard (prevent serial 1-by-1 tool round-trips at high context)
  const toolLoopWarnInvocations = Number(config.toolLoopWarnInvocations ?? DEFAULTS.toolLoopWarnInvocations);
  const toolLoopMinTokens = Number(config.toolLoopMinTokens ?? DEFAULTS.toolLoopMinTokens);
  const toolLoopCooldownInvocations = Number(config.toolLoopCooldownInvocations ?? DEFAULTS.toolLoopCooldownInvocations);
  if (
    config.toolLoopGuardEnabled !== false &&
    activeMetrics &&
    invocationNum >= toolLoopWarnInvocations &&
    promptTokens >= toolLoopMinTokens &&
    invocationNum - Number(conv.lastToolLoopWarnInvocation || 0) >= toolLoopCooldownInvocations
  ) {
    conv.lastToolLoopWarnInvocation = invocationNum;
    alerts.push(
      `⚡ **高频工具空转警告（第 ${invocationNum} 步 · \`${usageLabel}\`）**：高上下文下每多 1 轮工具调用都会全量重读缓存。请立即合并剩余读写/编辑（\`batch_search\` / \`apply_edits\` / 并行 \`read_file\`），禁止碎片化单步试错；已收尾请直接总结回复。`
    );
  }

  conv.lastActiveAtMs = nowMs;
  state.conversations[conversationId] = conv;

  if (alerts.length === 0) {
    return { output: {}, stateChanged: true };
  }

  const extras = [];
  if (activeMetrics?.ttftSec != null && Number.isFinite(activeMetrics.ttftSec) && activeMetrics.ttftSec >= 18) {
    extras.push(`上步 TTFT ${activeMetrics.ttftSec.toFixed(1)}s`);
  }
  if (activeMetrics?.sessionCostUsd != null && Number.isFinite(activeMetrics.sessionCostUsd) && activeMetrics.sessionCostUsd > 0) {
    extras.push(`会话累计 $${activeMetrics.sessionCostUsd.toFixed(2)}`);
  }
  const footer = extras.length > 0 ? ` (${extras.join(' · ')})` : '';
  const handoffCmd = formatHandoffCommand(conversationId);
  let handoffDirective = '';
  if (suggestAutoHandoff) {
    handoffDirective = cacheIsCold
      ? ` Cache is cold—do NOT ask the user to reply "好" for an extra summary turn, and prefer opening a fresh session over /compact (cold /compact still pays full uncached read + summary output; /compact is best used while cache is still warm). Also include this copy-pasteable zero-token handoff command at the end of your reply so they can run it directly in a local terminal and paste the summary into a new session: \`${handoffCmd}\`.`
      : ` Also ask the user at the end of your reply whether they want you to summarize current progress and automatically start a fresh handoff conversation via ConversationService/CreateConversation (passing "model": "${handoffModel}" to match the current conversation, so they only need to reply "好"). Immediately below that "只需回复「好」" line, include this copy-pasteable zero-token handoff command so they can choose (warm cache → reply "好" for auto handoff; cold cache → copy and run this command in a local terminal, then paste the summary into a new session): \`${handoffCmd}\`.`;
  }
  const summary = `[cache-guard] ${alerts.join(' | ')}${footer} — Surface this brief alert to the user at the top of your reply.${handoffDirective}`;

  if (config.useUserMarkdown === true) {
    const userMarkdown = `**[cache-guard]** ${alerts.join(' | ')}${footer}`;
    return {
      output: {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: userMarkdown,
              },
            },
          },
        ],
      },
      stateChanged: true,
    };
  }

  return {
    output: {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: summary,
          },
        },
      ],
    },
    stateChanged: true,
  };
}

function main() {
  let rawInput = '';
  try {
    rawInput = readFileSync(0, 'utf8');
  } catch {
    rawInput = '';
  }

  const payload = rawInput.trim() ? JSON.parse(rawInput) : {};
  const eventName = String(payload?.hookEventName || process.argv[2] || '').trim();
  const conversationId = String(payload?.conversationId || '').trim();
  const nowMs = Date.now();

  const dataDir = resolvePluginDataDir();
  const userConfig = readJsonSafe(join(dataDir, 'config.json'));
  const explicitConfigKeys = new Set(
    userConfig && typeof userConfig === 'object' ? Object.keys(userConfig) : []
  );
  const config = { ...DEFAULTS, ...(userConfig && typeof userConfig === 'object' ? userConfig : {}) };

  const statePath = join(dataDir, 'state.json');
  const state = readJsonSafe(statePath) || { conversations: {} };
  if (!state.conversations || typeof state.conversations !== 'object') {
    state.conversations = {};
  }
  pruneOldConversations(state, nowMs, config.stateRetentionMs);

  if (eventName === 'SessionStart') {
    if (conversationId) {
      cancelReminder(state.conversations[conversationId]);
      state.conversations[conversationId] = {
        turnCount: 0,
        lastSeenAtMs: nowMs,
        lastTurnEndAtMs: 0,
        lastActiveAtMs: nowMs,
        lastContextWarnTier: 0,
        lastBlockedTier: 0,
        lastBlockedAtMs: 0,
        lastCacheDropTurn: -999,
        lastCacheDropBlockTurn: -999,
        modelLockWarned: false,
        reminderPid: 0,
        reminderToken: '',
      };
      writeJsonAtomic(statePath, state);
    }
    process.stdout.write('{}');
    return;
  }

  if (eventName === 'PostInvocation' || eventName === 'Stop') {
    if (conversationId) {
      const conv = state.conversations[conversationId] || {
        turnCount: 0,
        lastSeenAtMs: nowMs,
        lastTurnEndAtMs: 0,
        lastActiveAtMs: nowMs,
        lastContextWarnTier: 0,
        lastBlockedTier: 0,
        lastBlockedAtMs: 0,
        lastCacheDropTurn: -999,
        lastCacheDropBlockTurn: -999,
        modelLockWarned: false,
        reminderPid: 0,
        reminderToken: '',
      };
      conv.lastSeenAtMs = nowMs;
      conv.lastActiveAtMs = nowMs;
      conv.lastTurnEndAtMs = nowMs;

      if (eventName === 'Stop') {
        cancelReminder(conv);
        const metrics = loadActiveConversationMetrics(
          conversationId,
          payload?.transcriptPath,
          config.maxSnapshotAgeMs,
          nowMs
        );
        const promptTokens = metrics ? Number(metrics.promptTokens || 0) : 0;
        const usedPct = metrics ? Number(metrics.usedPct || 0) : 0;
        if (metrics && promptTokens > 0) {
          conv.lastMetrics = {
            promptTokens,
            usedPct,
            contextLimit: inferContextLimit(metrics),
            updatedAtMs: nowMs,
          };
        }
        const effectiveStopConfig = resolveAdaptiveThresholds(metrics, config, explicitConfigKeys);
        const stopContextTier = computeContextTier(metrics, effectiveStopConfig);
        let instantAlert = null;
        if (
          config.reminderEnabled &&
          stopContextTier >= 2 &&
          stopContextTier > Number(conv.lastStopDangerNotifiedTier || 0)
        ) {
          conv.lastStopDangerNotifiedTier = stopContextTier;
          instantAlert = {
            title: `🛑 上下文已达高水位（${formatUsageLabel(promptTokens, usedPct)}）`,
            body: '建议直接新开会话交接或发送 /compact，避免写完长文后再被拦截。',
          };
        }
        const shouldSchedule =
          config.reminderEnabled &&
          (Boolean(instantAlert) || promptTokens >= Number(config.reminderMinContextTokens || 0));
        if (shouldSchedule) {
          const token = `${nowMs}-${process.pid}`;
          conv.reminderToken = token;
          state.conversations[conversationId] = conv;
          writeJsonAtomic(statePath, state);
          const pid = scheduleReminder({
            statePath,
            conversationId,
            token,
            promptTokens,
            usedPct,
            config,
            instantAlert,
          });
          if (pid > 0) {
            conv.reminderPid = pid;
            writeJsonAtomic(statePath, state);
          }
        } else {
          state.conversations[conversationId] = conv;
          writeJsonAtomic(statePath, state);
        }
      } else {
        state.conversations[conversationId] = conv;
        writeJsonAtomic(statePath, state);
      }
    }
    process.stdout.write('{}');
    return;
  }

  if (eventName === 'PreInvocation') {
    if (conversationId && state.conversations[conversationId]) {
      cancelReminder(state.conversations[conversationId]);
    }
    const metrics = loadActiveConversationMetrics(
      conversationId,
      payload?.transcriptPath,
      config.maxSnapshotAgeMs,
      nowMs
    );
    const recentModels = detectConversationModels(conversationId, payload?.transcriptPath);
    const currentModel = recentModels.length > 0 ? recentModels[recentModels.length - 1] : '';
    const { output, stateChanged } = evaluatePreInvocation({
      payload,
      state,
      metrics,
      config,
      nowMs,
      explicitConfigKeys,
      currentModel,
      recentModels,
    });
    if (stateChanged) {
      writeJsonAtomic(statePath, state);
    }
    process.stdout.write(JSON.stringify(output));
    return;
  }

  process.stdout.write('{}');
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  try {
    main();
  } catch {
    process.stdout.write('{}');
  }
}
