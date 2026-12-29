# cache-guard

[简体中文](README.zh-CN.md) · English

A zero-intrusion lifecycle hook plugin for **Google Antigravity** (`agy` CLI / Desktop / IDE). It reads persisted telemetry snapshots from [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) in read-only mode to surface inline warnings when Prompt Cache TTL expires, context grows past compaction thresholds, or cache hit rate drops sharply—without touching `usage-monitor` files or injecting extra tokens into the model context.

## Features

- **Zero modification to `usage-monitor`**: Only reads `cli-status-snapshot.json` under Antigravity's persisted `sidecar_data/usage-monitor/panel/data/` directory, so `usage-monitor` updates never overwrite your setup.
- **Minimal overhead**: Injects a concise `systemMessage` notice only when a threshold triggers (silent `{}` on normal turns), avoiding `systemMessage.metadata` which triggers a proto map panic in current Antigravity builds.
- **Fail-open safety**: Any missing file, parse failure, or I/O error outputs `{}` immediately with exit code `0`.
- **Four built-in guards (with turn-level deduplication)**:
  1. **Cache TTL Idle Alert**: Warns at the start of a new user turn when idle time since the last turn end is `>= 1800s` (default `ttlWarnSec`) and context is `>= 30k` tokens.
  2. **Context Threshold Alert**: Tiered warning at `120k` tokens (or `60%` window) and strong warning at `150k` tokens (or `75%` window), repeating only every `+30k` growth thereafter.
  3. **Cache Hit Drop Alert**: Warns when context is `>= 30k` tokens and the latest step cache hit rate drops below `30%` (2-turn cooldown).
  4. **Low-Tier Model Upgrade Guard (tiered)**: Soft non-blocking hint once per session at step `6` or `>= 50k` tokens (with `>= 4` steps) — plus early-turn heavy-task hints — and hard block fallback only at step `12` or `>= 100k` tokens (with `>= 8` steps). Skipped in Orchestrator planner+executor mode.

## Requirements

- **Node.js >= 20**
- **Google Antigravity** with [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) installed and running

## Installation

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.sh | sh
```

### Manual Clone

```bash
# macOS / Linux
git clone https://github.com/wingkit123/agy-cache-guard.git ~/.gemini/config/plugins/cache-guard
```

```powershell
# Windows (PowerShell)
git clone https://github.com/wingkit123/agy-cache-guard.git "$env:USERPROFILE\.gemini\config\plugins\cache-guard"
```

Open a **new session** in Antigravity (or check **Customizations -> Installed -> `cache-guard`**) to activate all hooks.

## Efficiency Modes (`balanced` vs `ultra`)

`cache-guard` defaults to `balanced` so general users aren't interrupted too early. If you want maximum prompt-cache hit rate and minimum token cost, switch to `ultra`:

| Setting | `balanced` (default) | `ultra` (max efficiency) |
| :--- | :--- | :--- |
| Context warn / danger % | `60%` / `75%` | `55%` / `70%` |
| 200k window warn / danger | `120k` / `150k` | `100k` / `140k` |
| Single-model lock hint | `50k` | `40k` |
| Cold/low-hit hard block | `100k–160k` | `60k–90k` |
| Cold-cache block idle | `5400s` (90m) | `240s` (4m) |
| Serial tool-loop guard | Step `8` (`>= 80k`) | Step `6` (`>= 50k`) |

### Switch Mode Anytime (1 Command)

```bash
# Check current mode
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs

# Switch to ultra or balanced (preserves all other config.json keys)
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs ultra
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs balanced

# Interactive picker
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs --pick
```

Or pre-select during installation:

```powershell
$env:CACHE_GUARD_MODE = "ultra"; irm https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.ps1 | iex
```

```bash
CACHE_GUARD_MODE=ultra curl -fsSL https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.sh | sh
```

## Configuration (Optional)

Default thresholds work out of the box. Only add the specific keys you want to override in `config.json` inside the plugin's `PLUGIN_DATA` directory (by default `~/.gemini/antigravity/plugin_data/cache-guard/config.json`) — any explicit key in `config.json` overrides both `efficiencyMode` presets and window-adaptive tiers:

```json
{
  "efficiencyMode": "ultra"
}
```

Example explicit override (overrides the preset for those keys):

```json
{
  "ttlWarnSec": 1800,
  "contextWarnTokens": 120000,
  "contextDangerTokens": 150000
}
```

## Verification

Run the included test suite (requires Node.js >= 20):

```bash
node tests/guard.test.mjs
```

## License

[MIT](LICENSE)
