# AGENTS.md — cache-guard (Antigravity lifecycle hook plugin)

## Map
- `scripts/guard.mjs`    — hook entry (SessionStart/PreInvocation/PostInvocation/Stop); DEFAULTS, ultra preset, adaptive tiers
- `scripts/mode.mjs`     — balanced/ultra switcher; writes PLUGIN_DATA/config.json atomically
- `scripts/handoff.mjs`  — zero-token transcript -> HANDOFF.md
- `scripts/reminder.mjs` — detached TTL toast scheduler
- `tests/guard.test.mjs` — single test suite (unit + CLI spawn)
- `install.ps1` / `install.sh`, `README.md` + `README.zh-CN.md` (keep both in sync)

## Verify
- `node tests/guard.test.mjs` (Node >= 20, zero deps, no `package.json`)

## Hard Rules
- Fail-open: any error -> stdout `{}`, exit 0. Never throw from a hook.
- Read-only on usage-monitor files; never write under `sidecar_data/`.
- Threshold changes must update `DEFAULTS`/preset, tests, `mode.mjs` descriptions, and both READMEs together.
- Explicit `config.json` keys override presets; preserve this precedence.
- Zero runtime dependencies; Node built-ins only.
- Ship completed changes end-to-end in one pass: sync `README.md` + `README.zh-CN.md` when behavior/thresholds change, run `sync-local.ps1` (tests + local plugin sync + runtime verify), commit locally, and `git push` to `origin/main` without stopping to ask.
