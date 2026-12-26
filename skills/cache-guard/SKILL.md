---
name: cache-guard
description: Apply the user's cache and context warning thresholds in Codex when Codex provides reliable session usage data; distinguish Codex visibility limits from Antigravity telemetry.
---

# Cache Guard for Codex

Use these thresholds as guidance when the user asks about cache usage, context pressure, or whether to compact or continue a long Codex session. The source implementation is the Antigravity plugin at `C:\Users\Wing Kit\.gemini\config\plugins\cache-guard`.

## Thresholds

- At 60% of the context window or 120k prompt tokens, give a brief heads-up.
- At 75% or 150k tokens, recommend finishing a safe milestone, updating `HANDOFF.md` when useful, then using `/compact` or starting a new session.
- Repeat a high-context warning only after another 30k tokens of growth.
- Treat an idle gap of at least 55 seconds with at least 30k context tokens as possible cache TTL expiry, not proof that the cache expired.
- Treat cache hit below 30% as a warning only when reliable telemetry for this same Codex session explicitly reports it; apply the source plugin's 2-turn cooldown.
- At 50k+ context tokens in Antigravity, trigger a one-time single-model lock reminder: avoid Orchestrator cross-model switching on mid/long conversations (default/handoff -> current conversation's model, falling back to `gemini-helium-medium`; complex architecture -> Neon/Carbon), and avoid mid-session thinking-effort switches.
- In `ultra` efficiency mode (`efficiencyMode: "ultra"`): tighten adaptive warn/danger thresholds (`75k–100k` warn / `110k–150k` danger, `40%`/`60%` window), trigger model-lock guidance at `40k`, and trigger tool-loop batching alerts at `>= 6` tool invocations (`>= 50k` tokens; `>= 8` invocations / `>= 80k` in `balanced` mode).
- Users can check or switch modes anytime via `node "<pluginDir>/scripts/mode.mjs" [balanced|ultra|--pick]` without manually editing JSON.
- When starting a handoff conversation via `ConversationService/CreateConversation`, pass the current conversation's model (default fallback: `gemini-helium-medium`); keep Neon/Carbon for architecture/planning (`<40k` -> persist `PLAN.md`), then execute implementation in a fresh `gemini-helium-medium` session; run pure local commands (`git push`, `git status`) in terminal rather than high-context turns.

## Cold-Cache & Compaction Policy (Idle > 5 min / TTL Expired)

When the prompt cache is already cold (e.g., idle > ~5 minutes or cache hit dropped), choose based on billing timing:

1. **Prefer a fresh conversation (default best choice)**: Especially when old context is long (`>= 50k–100k` tokens) or code changes are already on disk. In a fresh session, reading target files / `git diff` / a handoff note avoids paying full uncached input price for cluttered history.
2. **Continue directly only when cheap or amortized**: Safe when old context is short (`< 30k–50k` tokens), or when critical unpersisted discussion exists and you will immediately run 10+ heavy turns to amortize the one-time warmup. Never ask 1–2 quick questions on a cold `150k+` history.
3. **Do NOT `/compact` after cache goes cold**: `/compact` still reads the entire cold history at full uncached input price plus summary output tokens. Run `/compact` **while cache is still warm** (before stepping away, after a milestone, or near context limits). Only `/compact` on a cold cache if the history is very long, unpersisted, and you must keep the thread for many more turns.

## Data limits

Codex lifecycle hook input does not provide the Antigravity plugin's prompt-token count, cache-hit rate, TTFT, or session cost. Do not read the Antigravity `usage-monitor` snapshot as if it belonged to Codex, and do not estimate these metrics from transcript size or undocumented Codex files.

Use an exact context percentage or token count only when Codex itself exposes it in the current session or the user supplies it. If the value is unavailable, say that the threshold cannot be checked and give the user the relevant threshold; do not invent a measurement. Cache hit rate and TTFT remain unavailable unless Codex exposes same-session telemetry.

These instructions provide Codex with the guard policy; they do not install an automatic Codex lifecycle hook. The Antigravity plugin remains responsible for automatic alerts in AGY.
