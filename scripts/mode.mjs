#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VALID_MODES = ['balanced', 'ultra'];

export const MODE_SUMMARIES = {
  balanced: {
    label: 'balanced (default)',
    description: 'General-purpose defaults with gentler thresholds (60%/75% window, 50k model lock, 8-step tool guard).',
  },
  ultra: {
    label: 'ultra (max cache & token efficiency)',
    description: 'Tighter thresholds for minimum token spend (55%/70% window, 40k model lock, 6-step tool guard).',
  },
};

export function resolveConfigPath(env = process.env) {
  const envData = String(env.PLUGIN_DATA || '').trim();
  if (envData && !envData.includes('${')) {
    return join(envData, 'config.json');
  }
  const geminiBase = String(env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  return join(geminiBase, 'antigravity', 'plugin_data', 'cache-guard', 'config.json');
}

function readConfigSafe(configPath) {
  try {
    if (!existsSync(configPath)) return {};
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export function normalizeMode(raw) {
  const normalized = String(raw || '').trim().toLowerCase();
  return VALID_MODES.includes(normalized) ? normalized : null;
}

export function getModeStatus(configPath = resolveConfigPath()) {
  const exists = existsSync(configPath);
  const config = readConfigSafe(configPath);
  const currentMode = normalizeMode(config.efficiencyMode) || 'balanced';
  return {
    configPath,
    exists,
    mode: currentMode,
    explicit: normalizeMode(config.efficiencyMode) !== null,
  };
}

export function setEfficiencyMode(mode, configPath = resolveConfigPath()) {
  const normalized = normalizeMode(mode);
  if (!normalized) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(', ')}.`);
  }
  const existing = readConfigSafe(configPath);
  const previousMode = normalizeMode(existing.efficiencyMode) || 'balanced';
  const next = { ...existing, efficiencyMode: normalized };
  writeJsonAtomic(configPath, next);
  return {
    configPath,
    previousMode,
    mode: normalized,
    preservedKeys: Object.keys(existing).filter((k) => k !== 'efficiencyMode'),
  };
}

async function promptModeInteractive(currentMode) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\nCurrent mode: ${currentMode}`);
    console.log('Select cache-guard efficiency mode:');
    console.log(`  1) ${MODE_SUMMARIES.balanced.label} - ${MODE_SUMMARIES.balanced.description}`);
    console.log(`  2) ${MODE_SUMMARIES.ultra.label} - ${MODE_SUMMARIES.ultra.description}`);
    const answer = (await rl.question(`Enter choice [1/2] (Enter keeps ${currentMode}): `)).trim().toLowerCase();
    if (!answer) return currentMode;
    if (answer === '1' || answer === 'balanced') return 'balanced';
    if (answer === '2' || answer === 'ultra') return 'ultra';
    throw new Error(`Unrecognized choice "${answer}".`);
  } finally {
    rl.close();
  }
}

function printStatus(status) {
  console.log(`cache-guard mode: ${status.mode}${status.explicit ? '' : ' (default)'}`);
  console.log(`  ${MODE_SUMMARIES[status.mode].description}`);
  console.log(`  config: ${status.configPath}${status.exists ? '' : ' (not created yet)'}`);
  console.log('\nSwitch anytime:');
  console.log(`  node "${fileURLToPath(import.meta.url)}" ultra`);
  console.log(`  node "${fileURLToPath(import.meta.url)}" balanced`);
}

async function main() {
  const args = process.argv.slice(2);
  const jsonFlag = args.includes('--json');
  const interactiveFlag = args.includes('--pick') || args.includes('-i');
  const positional = args.filter((a) => !a.startsWith('-'));
  const cmd = positional[0];

  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/mode.mjs [balanced|ultra|status] [--pick|-i] [--json]');
    return;
  }

  const configPath = resolveConfigPath();

  if (interactiveFlag) {
    const status = getModeStatus(configPath);
    const chosen = await promptModeInteractive(status.mode);
    const result = setEfficiencyMode(chosen, configPath);
    if (jsonFlag) {
      console.log(JSON.stringify(result));
    } else {
      console.log(`Updated cache-guard mode: ${result.previousMode} -> ${result.mode}`);
      console.log(`Config saved: ${result.configPath}`);
    }
    return;
  }

  if (!cmd || cmd === 'status') {
    const status = getModeStatus(configPath);
    if (jsonFlag) {
      console.log(JSON.stringify(status));
    } else {
      printStatus(status);
    }
    return;
  }

  const result = setEfficiencyMode(cmd, configPath);
  if (jsonFlag) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`Updated cache-guard mode: ${result.previousMode} -> ${result.mode}`);
    console.log(`  ${MODE_SUMMARIES[result.mode].description}`);
    console.log(`  config: ${result.configPath}`);
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
