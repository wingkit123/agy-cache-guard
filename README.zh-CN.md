# cache-guard

简体中文 · [English](README.md)

面向 **Google Antigravity**（`agy` CLI / Desktop / IDE）的零侵入生命周期 Hook 外挂插件。它以**纯只读**方式复用 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) 落盘的实时遥测快照，在 **Prompt Cache TTL 空闲过期、上下文膨胀到拐点、缓存命中率骤降** 时直接在聊天界面给出内联提醒——**不修改 `usage-monitor` 任何源码（不惧插件更新），也不向模型上下文注入额外 Token**。

## 核心特性

- **对 `usage-monitor` 零侵入**：仅只读读取 `sidecar_data/usage-monitor/panel/data/cli-status-snapshot.json`，`usage-monitor` 自动更新不会覆盖任何配置或代码。
- **极低开销与稳定注入**：仅在命中阈值时注入一条简短的 `systemMessage` 提示（正常轮次静默返回 `{}`），规避当前 Antigravity 版本中 `systemMessage.metadata` map 字段触发的宿主 Panic。
- **Fail-open 安全兜底**：任何文件缺失、JSON 损坏或 I/O 异常都会立即返回 `{}`（退出码 `0`），绝不阻塞正常对话。
- **五项内置护栏与先一步拦截**：
  1. **Cache TTL 空闲防手滑拦截**：高上下文下空闲超过 `ttlWarnSec` 时先一步 `terminate` 拦截（0 模型调用成本），60 秒内重发可放行。
  2. **高上下文低命中拦截**：当上下文达 `150k`（或 `60%`）且上步缓存命中率低于 `30%`（如切模型/改思考深度/读图打穿缓存）时先一步拦截，避免继续全价冷重读。
  3. **上下文拐点预警与高水位拦截**：达水位线给出轻提醒；达危险线先一步拦截一次（发送 `/compact` 或交接指令自动放行）。缓存已冷时不再诱导回复「好」多烧一轮。
  4. **中长对话锁模提示（50k+）**：每会话提醒一次锁单模型（默认沿用当前会话模型，缺省→`gemini-helium-medium`；复杂架构可按需用 Neon/Carbon），同轮与低命中告警自动去重。
  5. **低阶主脑分级升档护栏**：单模型低阶会话在第 `6` 步或 `>= 50k`（且 `>= 4` 步）时仅做**非阻断软提醒**（含开场高复杂度任务提示），仅在真正打转兜底（第 `12` 步或 `>= 100k` 且 `>= 8` 步）时触发硬拦截，60 秒内重发可放行；Orchestrator 规划+执行混合模式下自动豁免。

## 环境要求

- **Node.js >= 20**
- **Google Antigravity**（需已安装并启用 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor)）

## 安装方式

### Windows（PowerShell）

```powershell
irm https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.ps1 | iex
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.sh | sh
```

### 手动克隆安装

```bash
# macOS / Linux
git clone https://github.com/wingkit123/agy-cache-guard.git ~/.gemini/config/plugins/cache-guard
```

```powershell
# Windows (PowerShell)
git clone https://github.com/wingkit123/agy-cache-guard.git "$env:USERPROFILE\.gemini\config\plugins\cache-guard"
```

安装完成后，在 Antigravity 中开启一个**新会话**即可激活全部 Hook（也可在 **Customizations -> 已安装 -> `cache-guard`** 中查看或开关）。

## 效率模式选择（`balanced` vs `ultra`）

插件默认使用 `balanced`（平衡模式），对一般用户更温和；如果你追求极致的缓存命中率与 Token 消耗性价比，可以一键切到 `ultra` 模式：

| 指标 | `balanced`（默认） | `ultra`（极致省流） |
| :--- | :--- | :--- |
| 上下文预警 / 危险比例 | `60%` / `75%` | `55%` / `70%` |
| 200k 窗口预警 / 危险线 | `120k` / `150k` | `100k` / `140k` |
| 单模型锁定 / 降档提示 | `50k` | `40k` |
| 低命中率硬拦截门槛 | `100k–160k` | `60k–90k` |
| 冷缓存硬拦截空闲阈值 | `5400s`（90 分钟） | `240s`（4 分钟） |
| 工具连续空转警告 | 第 `8` 步（`>= 80k`） | 第 `6` 步（`>= 50k`） |

### 一键切换模式（保留其他自定义配置）

```bash
# 查看当前模式
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs

# 切换为 ultra 或 balanced
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs ultra
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs balanced

# 交互式选择
node ~/.gemini/config/plugins/cache-guard/scripts/mode.mjs --pick
```

Windows PowerShell 也可在安装时直接指定模式：

```powershell
$env:CACHE_GUARD_MODE = "ultra"; irm https://raw.githubusercontent.com/wingkit123/agy-cache-guard/main/install.ps1 | iex
```

## 自定义阈值（可选）

插件开箱即用。仅在需要覆盖某一项阈值时，才在 `PLUGIN_DATA` 目录（默认 `~/.gemini/antigravity/plugin_data/cache-guard/config.json`）新建 `config.json` 并写入对应字段——**显式写入的字段会覆盖 `efficiencyMode` 预设及窗口自适应档位**：

```json
{
  "efficiencyMode": "ultra"
}
```

如需单独覆盖指定阈值：

```json
{
  "ttlWarnSec": 1800,
  "contextWarnTokens": 120000,
  "contextDangerTokens": 150000
}
```

## 自检测试

```bash
node tests/guard.test.mjs
```

## 开源协议

[MIT](LICENSE)
