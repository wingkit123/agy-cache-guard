# agy-cache-guard Roadmap & Requirements

独立开发目录用于维护 `cache-guard` 的源码、测试、需求与发布流程；通过 `.\sync-local.ps1` 先跑测试再同步到运行时插件目录 `~/.gemini/config/plugins/cache-guard`。

## 已实现（v1.1）

- **三类零 Token 先一步拦截（`PreInvocation` + `terminationBehavior: "terminate"`）**
  1. 冷缓存超时防手滑拦截（`idleSec >= ttlWarnSec` 且上下文达线）
  2. 高上下文 + 缓存命中率打穿拦截（`>= cacheDropBlockMinTokens` 或 `>= contextWarnPct` 且 `cacheHitPct < cacheHitLowPct`）
  3. 危险高水位拦截（达到 `contextDangerTokens` / `contextDangerPct`，每级仅拦截一次）
- **智能放行**：`60s` 内重发自动放行（`blockOverrideWindowSec`），发送 `/compact` 或含 `总结/交接/新开/handoff` 的消息直接放行。
- **冷缓存不诱导多烧一轮**：缓存已冷时不再提示用户回复「好」触发 `CreateConversation`，改为建议直接 `/compact` 或新开会话。
- **告警去重**：同轮触发低命中率 + 锁模提示时不重复输出模型建议。
- **宿主安全约束**：严格保持 `systemMessage.metadata === undefined`，规避当前 Antigravity 宿主 Panic。
- **桌面 Toast 倒计时提醒**：`Stop` 后定时预警缓存即将过期 / 已过期（`reminder.mjs`）。

## 待评估 / 后续需求

- [ ] **低成本外部交接摘要脚本**：高水位/冷缓存拦截后，提供本地 CLI 命令读取当前 `transcript.jsonl` 尾部，生成轻量交接 Markdown，避免主会话冷重读 250k+。
- [ ] **新版 AGY `metadata.user_markdown` 兼容性验证**：待 Antigravity 修复 `systemMessage.metadata` map Panic 后，再评估为普通提醒启用零 token `user_markdown` 通道。
- [ ] **按模型窗口自适应阈值**：结合 `usage-monitor` 快照里的 `contextLimit` 自动适配 200k / 500k / 1M 窗口。
