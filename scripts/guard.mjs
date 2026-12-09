import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULTS = {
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
  cacheDropBlockEnabled: true,
  cacheDropBlockMinTokens: 150_000,
  dangerContextBlockEnabled: true,
  blockOverrideWindowSec: 60,
  adaptiveThresholds: true,
  useUserMarkdown: false,
  reminderEnabled: false,
  reminderPreWarnSec: 210,
  reminderExpireSec: 240,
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

function scheduleReminder({ statePath, conversationId, token, promptTokens, usedPct, config }) {
  if (!config.reminderEnabled) return 0;
  const preWarnSec = Number(config.reminderPreWarnSec || 0);
  const expireSec = Number(config.reminderExpireSec || 0);
  if (preWarnSec <= 0 && expireSec <= 0) return 0;
  if (promptTokens < Number(config.reminderMinContextTokens || 0)) return 0;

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
          preWarnSec,
          expireSec,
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

export function resolveAdaptiveThresholds(metrics, config, explicitKeys = new Set()) {
  if (!config || config.adaptiveThresholds === false) return config;
  const limit = inferContextLimit(metrics);
  if (!limit) return config;

  let tier;
  if (limit <= 220_000) {
    tier = {
      contextWarnTokens: 120_000,
      contextDangerTokens: 150_000,
      contextRepeatStepTokens: 30_000,
      cacheDropBlockMinTokens: 100_000,
    };
  } else if (limit <= 320_000) {
    tier = {
      contextWarnTokens: 150_000,
      contextDangerTokens: 190_000,
      contextRepeatStepTokens: 35_000,
      cacheDropBlockMinTokens: 120_000,
    };
  } else if (limit <= 650_000) {
    tier = {
      contextWarnTokens: 180_000,
      contextDangerTokens: 250_000,
      contextRepeatStepTokens: 50_000,
      cacheDropBlockMinTokens: 150_000,
    };
  } else {
    tier = {
      contextWarnTokens: 200_000,
      contextDangerTokens: 300_000,
      contextRepeatStepTokens: 60_000,
      cacheDropBlockMinTokens: 160_000,
    };
  }

  const resolved = { ...config };
  for (const [k, v] of Object.entries(tier)) {
    if (!explicitKeys.has(k)) {
      resolved[k] = v;
    }
  }
  return resolved;
}

export function evaluatePreInvocation({
  payload,
  state,
  metrics,
  config,
  nowMs,
  explicitConfigKeys,
}) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return { output: {}, stateChanged: false };

  const effectiveConfig = explicitConfigKeys
    ? resolveAdaptiveThresholds(metrics, config, explicitConfigKeys)
    : config;
  config = effectiveConfig;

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
    modelLockWarned: false,
  };

  if (invocationNum === 1) {
    conv.turnCount = Number(conv.turnCount || 0) + 1;
  }
  conv.lastSeenAtMs = nowMs;

  const alerts = [];
  const promptTokens = metrics ? Number(metrics.promptTokens || 0) : 0;
  const usedPct = metrics ? Number(metrics.usedPct || 0) : 0;
  const cacheHitPct = metrics?.cacheHitPct ?? null;
  const hasValidCacheHit = cacheHitPct !== null && Number.isFinite(cacheHitPct);
  const usageLabel = formatUsageLabel(promptTokens, usedPct);
  let suggestAutoHandoff = false;
  let idleSec = 0;

  const overrideWindowSec = Number(config.blockOverrideWindowSec ?? DEFAULTS.blockOverrideWindowSec);
  const isWithinOverrideWindow =
    invocationNum === 1 &&
    Number(conv.lastBlockedAtMs || 0) > 0 &&
    overrideWindowSec > 0 &&
    (nowMs - Number(conv.lastBlockedAtMs)) / 1000 <= overrideWindowSec;

  if (isWithinOverrideWindow) {
    conv.lastBlockedAtMs = 0;
  }

  const bypassBlock = isWithinOverrideWindow || isHandoffOrCompactInput(payload?.lastUserInput);

  // Compute context tier upfront so pre-emptive gates and alerts share one source of truth.
  let contextTier = 0;
  if (metrics && (promptTokens >= config.contextWarnTokens || usedPct >= config.contextWarnPct)) {
    if (promptTokens >= config.contextDangerTokens || usedPct >= config.contextDangerPct) {
      const stepsAbove = Math.max(
        0,
        Math.floor((promptTokens - config.contextDangerTokens) / config.contextRepeatStepTokens)
      );
      contextTier = 2 + stepsAbove;
    } else {
      contextTier = 1;
    }
  }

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
      config.coldCompactBlockEnabled !== false &&
      metrics &&
      idleSec >= config.ttlWarnSec &&
      isHighContextForColdBlock
    ) {
      conv.lastBlockedAtMs = nowMs;
      conv.lastActiveAtMs = nowMs;
      state.conversations[conversationId] = conv;
      return {
        output: buildBlockOutput(
          `🛑 [cache-guard 防手滑拦截] 缓存已过期（空闲 ${formatDuration(idleSec)}）且当前上下文已达 **${usageLabel}**，直接发送将按原价冷重读全部上下文。\n建议先发送 \`/compact\` 或直接新开会话（可用 \`node scripts/handoff.mjs\` 零 Token 生成交接摘要）；若确实要强行继续，${overrideWindowSec} 秒内再发一次即可放行。`
        ),
        stateChanged: true,
      };
    }

    if (promptTokens >= config.ttlMinContextTokens && idleSec >= config.ttlWarnSec) {
      alerts.push(
        `⏳ **Cache TTL 提示**：距离上轮结束已间隔 **${formatDuration(idleSec)}**（\`${usageLabel}\`），Prompt Cache 可能已过期，首字延迟或重算开销可能升高。`
      );
    }
  }

  // 1b. Pre-emptive gate: high context + broken/cold cache (e.g. 0% hit after model/effort switch or image read)
  const cacheDropBlockMinTokens = Number(config.cacheDropBlockMinTokens ?? DEFAULTS.cacheDropBlockMinTokens);
  const isHighContextForCacheDropBlock =
    (cacheDropBlockMinTokens > 0 && promptTokens >= cacheDropBlockMinTokens) ||
    usedPct >= config.contextWarnPct;

  if (
    invocationNum === 1 &&
    !bypassBlock &&
    config.cacheDropBlockEnabled !== false &&
    metrics &&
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
        `🛑 [cache-guard 低命中拦截] 上下文已达 **${usageLabel}**，但上步缓存命中率跌至 **${cacheHitPct}%**（常见于切模型/切思考深度/主会话读图打穿缓存）。继续发送将按高价冷重读。\n建议直接新开会话（可用 \`node scripts/handoff.mjs\` 零 Token 提取交接摘要，勿让主会话多跑一轮）或锁定单模型；若确实要继续，${overrideWindowSec} 秒内再发一次即可放行。`
      ),
      stateChanged: true,
    };
  }

  // 1c. Pre-emptive gate: danger-tier high context (once per danger tier, zero model tokens)
  if (
    invocationNum === 1 &&
    !bypassBlock &&
    config.dangerContextBlockEnabled !== false &&
    metrics &&
    contextTier >= 2 &&
    contextTier > Number(conv.lastBlockedTier || 0)
  ) {
    conv.lastBlockedAtMs = nowMs;
    conv.lastBlockedTier = contextTier;
    conv.lastContextWarnTier = Math.max(Number(conv.lastContextWarnTier || 0), contextTier);
    conv.lastActiveAtMs = nowMs;
    state.conversations[conversationId] = conv;
    return {
      output: buildBlockOutput(
        `🛑 [cache-guard 高水位拦截] 上下文已达危险线 **${usageLabel}**（警戒线 ${config.contextDangerPct}% / ${formatTokens(config.contextDangerTokens)}）。\n建议现在直接发送 \`/compact\` 或新开会话交接（可用 \`node scripts/handoff.mjs\` 零 Token 提取交接摘要）；若需在本轮继续，${overrideWindowSec} 秒内再发一次即可放行。`
      ),
      stateChanged: true,
    };
  }

  const cacheIsCold =
    idleSec >= config.ttlWarnSec || (hasValidCacheHit && cacheHitPct < config.cacheHitLowPct);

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
            ? `🔴 **高上下文预警（\`${usageLabel}\`）**：已超警戒线且缓存偏冷，建议直接 \`/compact\` 或新开会话（勿多跑一轮总结）。`
            : `🔴 **高上下文预警（\`${usageLabel}\`）**：已超警戒线（\`${config.contextDangerPct}%\` / \`${formatTokens(config.contextDangerTokens)}\`），建议本轮收尾后 \`/compact\` 或回复「好」自动新开接力会话。`
        );
      } else {
        alerts.push(
          cacheIsCold
            ? `🟡 **上下文水位提示（\`${usageLabel}\`）**：已达水位线且缓存偏冷，建议里程碑后直接 \`/compact\` 或新开会话。`
            : `🟡 **上下文水位提示（\`${usageLabel}\`）**：已达水位线（\`${config.contextWarnPct}%\` / \`${formatTokens(config.contextWarnTokens)}\`），可考虑在当前里程碑后 \`/compact\` 或自动新开接力会话。`
        );
      }
    }
  }

  // 3. Sudden cache-hit drop check
  let cacheDropAlertAdded = false;
  if (
    invocationNum === 1 &&
    metrics &&
    hasValidCacheHit &&
    promptTokens >= config.cacheDropMinTokens &&
    cacheHitPct < config.cacheHitLowPct &&
    conv.turnCount - Number(conv.lastCacheDropTurn ?? -999) >= config.cacheDropCooldownTurns
  ) {
    conv.lastCacheDropTurn = conv.turnCount;
    cacheDropAlertAdded = true;
    alerts.push(
      `⚠️ **缓存命中率偏低（${cacheHitPct}%）**：\`${usageLabel}\` 下命中率跌破 \`${config.cacheHitLowPct}%\`（常见于停顿过久、Orchestrator 切模型、改思考深度或主会话读图；中长对话建议锁单模型：常规→Hydrogen，复杂→Neon）。`
    );
  }

  // 4. Mid/long-context single-model lock reminder (once per conversation, deduplicated if cache-drop already mentioned it)
  const modelLockMinTokens = Number(config.modelLockMinTokens ?? DEFAULTS.modelLockMinTokens);
  if (
    invocationNum === 1 &&
    config.modelLockHintEnabled !== false &&
    metrics &&
    modelLockMinTokens > 0 &&
    promptTokens >= modelLockMinTokens &&
    !conv.modelLockWarned
  ) {
    conv.modelLockWarned = true;
    if (!cacheDropAlertAdded) {
      alerts.push(
        contextAlertAdded
          ? `🎯 **锁模提示**：已超 \`${formatTokens(modelLockMinTokens)}\`，建议锁单模型（常规→Hydrogen，复杂→Neon）且勿中途改思考深度。`
          : `🎯 **中长对话锁模提示（\`${usageLabel}\`）**：已达 \`${formatTokens(modelLockMinTokens)}\`，跨模型切换打穿缓存成本高于模型差价。若正用 Orchestrator 建议改锁单模型：常规/明确任务→独开 Hydrogen，复杂/多轮讨论→独开 Neon（重活交外部 worker）；勿中途改思考深度。`
      );
    }
  }

  conv.lastActiveAtMs = nowMs;
  state.conversations[conversationId] = conv;

  if (alerts.length === 0) {
    return { output: {}, stateChanged: true };
  }

  const extras = [];
  if (metrics?.ttftSec != null && Number.isFinite(metrics.ttftSec) && metrics.ttftSec >= 18) {
    extras.push(`上步 TTFT ${metrics.ttftSec.toFixed(1)}s`);
  }
  if (metrics?.sessionCostUsd != null && Number.isFinite(metrics.sessionCostUsd) && metrics.sessionCostUsd > 0) {
    extras.push(`会话累计 $${metrics.sessionCostUsd.toFixed(2)}`);
  }
  const footer = extras.length > 0 ? ` (${extras.join(' · ')})` : '';
  let handoffDirective = '';
  if (suggestAutoHandoff) {
    handoffDirective = cacheIsCold
      ? ` Cache is cold—do NOT ask the user to reply "好" for an extra summary turn; briefly advise /compact or opening a fresh session directly.`
      : ` Also ask the user at the end of your reply whether they want you to summarize current progress and automatically start a fresh handoff conversation via ConversationService/CreateConversation (so they only need to reply "好").`;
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
        if (config.reminderEnabled && promptTokens >= Number(config.reminderMinContextTokens || 0)) {
          const token = `${nowMs}-${process.pid}`;
          conv.reminderToken = token;
          state.conversations[conversationId] = conv;
          writeJsonAtomic(statePath, state);
          const pid = scheduleReminder({ statePath, conversationId, token, promptTokens, usedPct, config });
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
    const { output, stateChanged } = evaluatePreInvocation({
      payload,
      state,
      metrics,
      config,
      nowMs,
      explicitConfigKeys,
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
