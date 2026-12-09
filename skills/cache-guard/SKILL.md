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
- At 50k+ context tokens in Antigravity, trigger a one-time single-model lock reminder: avoid Orchestrator (Neon ↔ Hydrogen) cross-model switching on mid/long conversations (routine/clear tasks -> Hydrogen; complex/multi-turn discussions -> Neon; reserve Orchestrator for fresh `<50k` one-way plan-then-batch-execute sessions), and avoid mid-session thinking-effort switches.

## Data limits

Codex lifecycle hook input does not provide the Antigravity plugin's prompt-token count, cache-hit rate, TTFT, or session cost. Do not read the Antigravity `usage-monitor` snapshot as if it belonged to Codex, and do not estimate these metrics from transcript size or undocumented Codex files.

Use an exact context percentage or token count only when Codex itself exposes it in the current session or the user supplies it. If the value is unavailable, say that the threshold cannot be checked and give the user the relevant threshold; do not invent a measurement. Cache hit rate and TTFT remain unavailable unless Codex exposes same-session telemetry.

These instructions provide Codex with the guard policy; they do not install an automatic Codex lifecycle hook. The Antigravity plugin remains responsible for automatic alerts in AGY.
