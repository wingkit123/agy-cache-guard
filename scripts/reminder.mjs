import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';

function formatTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatDurationZh(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m > 0 && rem > 0) return `${m}分${rem}秒`;
  if (m > 0) return `${m}分钟`;
  return `${rem}秒`;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isTokenStillActive(statePath, conversationId, token) {
  try {
    if (!statePath || !existsSync(statePath)) return false;
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    return state?.conversations?.[conversationId]?.reminderToken === token;
  } catch {
    return false;
  }
}

const DEFAULT_TOAST_EXPIRE_SEC = 1800;

function sendDesktopNotification(title, body, { toastExpireSec = DEFAULT_TOAST_EXPIRE_SEC } = {}) {
  return new Promise((resolve) => {
    const testLog = String(process.env.CACHE_GUARD_TEST_NOTIFY_LOG || '').trim();
    if (testLog) {
      try {
        appendFileSync(testLog, JSON.stringify({ ts: Date.now(), title, body }) + '\n', 'utf8');
      } catch {
        // Ignore test log errors
      }
      resolve(true);
      return;
    }

    if (process.platform === 'win32') {
      const safeToastExpireSec = Number.isFinite(Number(toastExpireSec))
        ? Math.round(Number(toastExpireSec))
        : 0;
      const xmlText = `<toast><visual><binding template="ToastText02"><text id="1">${escapeXml(title)}</text><text id="2">${escapeXml(body)}</text></binding></visual></toast>`;
      const psLines = [
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        `$xml.LoadXml('${xmlText.replace(/'/g, "''")}')`,
        '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      ];
      if (safeToastExpireSec > 0) {
        psLines.push(`$toast.ExpirationTime = [System.DateTimeOffset]::Now.AddSeconds(${safeToastExpireSec})`);
      }
      psLines.push(
        "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
        '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)'
      );
      const psScript = psLines.join('\n');
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 10_000 },
        (err) => resolve(!err)
      );
      return;
    }

    if (process.platform === 'darwin') {
      const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      execFile(
        'osascript',
        ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`],
        { timeout: 5_000 },
        (err) => resolve(!err)
      );
      return;
    }

    execFile('notify-send', [title, body], { timeout: 5_000 }, (err) => resolve(!err));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function main() {
  if (process.argv[2] === '--test-notify') {
    const ok = await sendDesktopNotification(
      'cache-guard 通知测试',
      'Windows 桌面缓存过期提醒通道已就绪（3分30秒预警 + 4分钟过期提醒）'
    );
    process.stdout.write(ok ? 'TOAST_OK\n' : 'TOAST_FAIL\n');
    process.exit(ok ? 0 : 1);
  }

  const raw = process.argv[2];
  if (!raw) return;

  let job;
  try {
    job = JSON.parse(raw);
  } catch {
    return;
  }

  const statePath = String(job.statePath || '');
  const conversationId = String(job.conversationId || '');
  const token = String(job.token || '');
  const promptTokens = Number(job.promptTokens || 0);
  const usedPct = Number(job.usedPct || 0);
  const preWarnSec = Number(job.preWarnSec || 0);
  const expireSec = Number(job.expireSec || 0);
  const toastExpireSec = job.toastExpireSec ?? DEFAULT_TOAST_EXPIRE_SEC;
  const instantAlert = job.instantAlert && typeof job.instantAlert === 'object' ? job.instantAlert : null;
  const tokLabel = usedPct > 0 && Number.isFinite(usedPct)
    ? `${usedPct.toFixed(1)}% / ${formatTokens(promptTokens)}`
    : formatTokens(promptTokens);

  if (instantAlert?.title && instantAlert?.body) {
    if (!token || isTokenStillActive(statePath, conversationId, token)) {
      await sendDesktopNotification(String(instantAlert.title), String(instantAlert.body), { toastExpireSec });
    }
  }

  const stages = [];
  if (preWarnSec > 0 && (expireSec <= 0 || preWarnSec < expireSec)) {
    const remainSec = expireSec > preWarnSec ? expireSec - preWarnSec : 30;
    stages.push({
      atSec: preWarnSec,
      title: `⏳ 缓存即将过期（${tokLabel}）`,
      body: `已空闲 ${formatDurationZh(preWarnSec)}，约 ${formatDurationZh(remainSec)} 后将进入过期线；如需续聊或趁热 /compact 请尽快操作。`,
    });
  }
  if (expireSec > 0) {
    stages.push({
      atSec: expireSec,
      title: `🧊 缓存大概率已过期（${tokLabel}）`,
      body: `已空闲 ${formatDurationZh(expireSec)}，缓存已冷；代码已落盘优先开新对话，勿等冷掉后再 /compact（会按全价冷重读）。`,
    });
  }

  let elapsedSec = 0;
  for (const stage of stages) {
    const waitMs = Math.max(0, (stage.atSec - elapsedSec) * 1000);
    await sleep(waitMs);
    elapsedSec = stage.atSec;

    if (!isTokenStillActive(statePath, conversationId, token)) {
      return;
    }
    await sendDesktopNotification(stage.title, stage.body, { toastExpireSec });
  }
}

main().catch(() => {});
