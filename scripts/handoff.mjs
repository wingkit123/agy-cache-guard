#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function printHelp() {
  console.log(`agy-cache-guard handoff — Zero-token local conversation handoff generator

Usage:
  node scripts/handoff.mjs [options]

Options:
  -c, --conversation <id>  Conversation ID (default: $ANTIGRAVITY_CONVERSATION_ID or latest transcript)
      --transcript <path>  Explicit path to transcript.jsonl
  -n, --turns <num>        Recent user/assistant turns to include (default: 5)
      --max-chars <num>    Max characters per older reply excerpt (default: 600; latest >= 3000)
      --cwd <path>         Optional git workspace path to include branch/status/recent commits
  -o, --out <path>         Write handoff Markdown/JSON to file instead of stdout
      --json               Output structured JSON instead of Markdown
  -h, --help               Show this help

Examples:
  node scripts/handoff.mjs
  node scripts/handoff.mjs --turns 6 --cwd "C:\\path\\to\\repo" --out HANDOFF.md
  node scripts/handoff.mjs --conversation <id> --json`);
}

function parseArgs(argv) {
  const opts = {
    conversationId: '',
    transcriptPath: '',
    turns: 5,
    maxChars: 600,
    cwd: '',
    outPath: '',
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if ((a === '-c' || a === '--conversation') && argv[i + 1]) opts.conversationId = argv[++i];
    else if (a === '--transcript' && argv[i + 1]) opts.transcriptPath = argv[++i];
    else if ((a === '-n' || a === '--turns') && argv[i + 1]) opts.turns = Math.max(1, Number(argv[++i]) || 5);
    else if (a === '--max-chars' && argv[i + 1]) opts.maxChars = Math.max(120, Number(argv[++i]) || 600);
    else if (a === '--cwd' && argv[i + 1]) opts.cwd = argv[++i];
    else if ((a === '-o' || a === '--out') && argv[i + 1]) opts.outPath = argv[++i];
  }
  return opts;
}

function resolveBrainDir() {
  const geminiBase = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim() || join(homedir(), '.gemini');
  return join(geminiBase, 'antigravity', 'brain');
}

export function findTranscriptPath({ conversationId, transcriptPath, brainDir } = {}) {
  if (transcriptPath && existsSync(transcriptPath)) {
    return { conversationId: conversationId || '', transcriptPath };
  }
  const base = brainDir || resolveBrainDir();
  const targetId = String(conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (targetId) {
    const p = join(base, targetId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(p)) return { conversationId: targetId, transcriptPath: p };
  }

  if (!existsSync(base)) return null;
  let best = null;
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(base, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(candidate)) continue;
    try {
      const mtimeMs = statSync(candidate).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) {
        best = { conversationId: entry.name, transcriptPath: candidate, mtimeMs };
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return best ? { conversationId: best.conversationId, transcriptPath: best.transcriptPath } : null;
}

export function cleanUserContent(raw) {
  let text = String(raw || '');
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');
  text = text.replace(/<\/?USER_REQUEST>/gi, '');
  return text.replace(/\r\n/g, '\n').trim();
}

function truncateText(text, maxChars) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars).trimEnd()}\n... [truncated]`;
}

function collectGitSnapshot(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const runGit = (args) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000 });
    return res.status === 0 ? res.stdout.trim() : null;
  };
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return null;
  const status = runGit(['status', '--short']) || '';
  const recentCommits = runGit(['log', '-n', '3', '--oneline']) || '';
  return {
    cwd,
    branch,
    dirtyFiles: status ? status.split(/\r?\n/).filter(Boolean).slice(0, 20) : [],
    recentCommits: recentCommits ? recentCommits.split(/\r?\n/).filter(Boolean) : [],
  };
}

export function buildHandoffFromTranscript({
  transcriptPath,
  conversationId = '',
  maxTurns = 5,
  maxReplyChars = 600,
  gitCwd = '',
}) {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    throw new Error(`Transcript not found: ${transcriptPath || '(none)'}`);
  }

  const lines = readFileSync(transcriptPath, 'utf8').split(/\r?\n/);
  const userTurns = [];
  const assistantReplies = [];
  let lastModel = '';
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj.model) lastModel = String(obj.model);
    if (Number.isFinite(Number(obj.input_tokens)) && Number(obj.input_tokens) > 0) {
      lastInputTokens = Number(obj.input_tokens);
    }
    if (Number.isFinite(Number(obj.cache_read_tokens)) && Number(obj.cache_read_tokens) >= 0) {
      lastCacheReadTokens = Number(obj.cache_read_tokens);
    }
    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const cleaned = cleanUserContent(obj.content);
      if (cleaned) {
        userTurns.push({ timestamp: obj.created_at || '', text: cleaned });
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string') {
      const cleaned = obj.content.trim();
      if (cleaned.length > 20) {
        assistantReplies.push({ timestamp: obj.created_at || '', text: cleaned });
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    conversationId,
    transcriptPath,
    model: lastModel,
    lastInputTokens,
    lastCacheReadTokens,
    totalUserTurns: userTurns.length,
    firstUserRequest: userTurns[0] ? truncateText(userTurns[0].text, 300) : '',
    recentUserTurns: userTurns.slice(-maxTurns).map((t, idx, arr) => ({
      timestamp: t.timestamp,
      text: truncateText(t.text, idx === arr.length - 1 ? 1500 : 300),
    })),
    recentAssistantReplies: assistantReplies.slice(-Math.min(3, maxTurns)).map((r, idx, arr) => ({
      timestamp: r.timestamp,
      text: truncateText(r.text, idx === arr.length - 1 ? Math.max(maxReplyChars, 3000) : maxReplyChars),
    })),
    git: gitCwd ? collectGitSnapshot(gitCwd) : null,
  };
}

export function renderHandoffMarkdown(data) {
  const parts = [];
  parts.push('# Session Handoff (Zero-Token Local Extract)');
  parts.push('');
  if (data.conversationId) {
    parts.push(`- **Source Conversation**: [${data.conversationId}](conversation://${data.conversationId})`);
  }
  if (data.model) parts.push(`- **Last Model**: \`${data.model}\``);
  if (data.lastInputTokens > 0) {
    parts.push(`- **Last Input Tokens**: \`${data.lastInputTokens.toLocaleString('en-US')}\` (cache read: \`${data.lastCacheReadTokens.toLocaleString('en-US')}\`)`);
  }
  parts.push(`- **User Turns**: ${data.totalUserTurns} | **Extracted At**: ${data.generatedAt}`);
  parts.push('');

  if (data.firstUserRequest) {
    parts.push('## Original Goal');
    parts.push(data.firstUserRequest);
    parts.push('');
  }

  if (data.git) {
    parts.push('## Workspace Git Snapshot');
    parts.push(`- **Branch**: \`${data.git.branch}\` (\`${data.git.cwd}\`)`);
    if (data.git.recentCommits.length > 0) {
      parts.push('- **Recent Commits**:');
      for (const c of data.git.recentCommits) parts.push(`  - \`${c}\``);
    }
    if (data.git.dirtyFiles.length > 0) {
      parts.push('- **Uncommitted Changes**:');
      for (const f of data.git.dirtyFiles) parts.push(`  - \`${f}\``);
    } else {
      parts.push('- **Working Tree**: clean');
    }
    parts.push('');
  }

  if (data.recentUserTurns.length > 0) {
    parts.push('## Recent User Requests');
    for (const t of data.recentUserTurns) {
      const ts = t.timestamp ? ` (${t.timestamp})` : '';
      parts.push(`- **User${ts}**: ${t.text.replace(/\n+/g, ' ')}`);
    }
    parts.push('');
  }

  if (data.recentAssistantReplies.length > 0) {
    parts.push('## Latest Assistant Conclusions');
    for (const r of data.recentAssistantReplies) {
      const ts = r.timestamp ? ` (${r.timestamp})` : '';
      parts.push(`### Reply${ts}`);
      parts.push(r.text);
      parts.push('');
    }
  }

  parts.push('---');
  parts.push('Continue from the state above without re-reading the full previous transcript unless needed.');
  return parts.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const found = findTranscriptPath({
    conversationId: opts.conversationId,
    transcriptPath: opts.transcriptPath,
  });
  if (!found) {
    console.error('Error: Could not locate a transcript.jsonl. Pass --conversation <id> or --transcript <path>.');
    process.exit(1);
  }

  const data = buildHandoffFromTranscript({
    transcriptPath: found.transcriptPath,
    conversationId: found.conversationId,
    maxTurns: opts.turns,
    maxReplyChars: opts.maxChars,
    gitCwd: opts.cwd,
  });

  const output = opts.json ? JSON.stringify(data, null, 2) : renderHandoffMarkdown(data);
  if (opts.outPath) {
    mkdirSync(dirname(resolve(opts.outPath)), { recursive: true });
    writeFileSync(opts.outPath, output, 'utf8');
    console.log(`Handoff written to ${resolve(opts.outPath)}`);
  } else {
    process.stdout.write(`${output}\n`);
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main();
}
