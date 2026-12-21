import { createApp } from './app.ts';
import { HOST, PORT, APP_NAME, APP_VERSION, DATA_DIR } from './config.ts';
import { getAccountStatus } from './services/session.ts';
import { syncAll, getSyncStatus } from './services/sync.ts';
import { startReminderLoop, stopReminderLoop } from './services/reminders.ts';
import { hasActiveAutomation, startAutomationLoop, stopAutomationLoop } from './services/automation.ts';
import { getPendingVerification } from './services/verification.ts';
import { hasActiveAndroidVideo } from './services/androidVideo.ts';
import { getSetting, setSetting, logActivity } from './db.ts';

let syncTimer: NodeJS.Timeout | null = null;

function maybeAutoSync(): void {
  if (!getSetting<boolean>('autoSyncEnabled', true)) return;
  if (getSyncStatus().inFlight) return;
  const minutes = Math.max(10, Number(getSetting('syncIntervalMinutes', 60)));
  const last = Number(getSetting('lastAutoSyncAtMs', 0));
  if (Date.now() - last < minutes * 60_000) return;
  if (!getAccountStatus().bound) return;
  // 隐藏 WebView 播放期间不跑自动同步：学习通 Cookie 可能被页面刷新，而 Node 侧旧 Cookie 校验失败会误标登录失效。
  if (process.env.STUDY_ANDROID_SHELL === '1' && hasActiveAndroidVideo()) return;
  // 自动化任务进行中或正在等待验证码时不叠加后台同步请求（旧项目只做按需请求，因此几乎不触发验证码）。
  if (hasActiveAutomation()) return;
  if (getPendingVerification()) return;
  setSetting('lastAutoSyncAtMs', Date.now());
  void syncAll('auto').catch((error) => console.error('[auto-sync]', error));
}

/** 启动监听、后台循环和进程信号处理；只在真实服务入口调用。 */
export function startServer() {
  const app = createApp();
  const server = app.listen(PORT, HOST, () => {
    console.log(`[${APP_NAME}] ${APP_VERSION} listening on http://${HOST}:${PORT}`);
    console.log(`[data] ${DATA_DIR}`);
    startReminderLoop(60_000);
    startAutomationLoop(5000);
    syncTimer = setInterval(maybeAutoSync, 60_000);
    startupSyncTimer = setTimeout(maybeAutoSync, 5000);
    startupSyncTimer.unref?.();
    logActivity('system', `服务启动 v${APP_VERSION}`);
  });

  let startupSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[${APP_NAME}] ${signal}, shutting down...`);
    if (syncTimer) clearInterval(syncTimer);
    if (startupSyncTimer) clearTimeout(startupSyncTimer);
    stopReminderLoop();
    stopAutomationLoop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref?.();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}
