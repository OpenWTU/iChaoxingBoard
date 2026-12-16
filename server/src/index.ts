import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { api } from './routes.ts';
import { HOST, PORT, WEB_DIST, APP_NAME, APP_VERSION, DATA_DIR } from './config.ts';
import { getAccountStatus } from './services/session.ts';
import { syncAll, getSyncStatus } from './services/sync.ts';
import { startReminderLoop, stopReminderLoop } from './services/reminders.ts';
import { startAutomationLoop, stopAutomationLoop } from './services/automation.ts';
import { getSetting, setSetting, logActivity } from './db.ts';
import { AuthError } from './chaoxing/client.ts';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use('/api', api);

if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      return res.sendFile(path.join(WEB_DIST, 'index.html'));
    }
    return next();
  });
} else {
  app.get('/', (_req, res) => res.json({ name: APP_NAME, version: APP_VERSION, message: '前端尚未构建，请先运行 npm run build；开发模式请打开 Vite 地址。' }));
}

app.use((error: Error, _req: any, res: any, _next: any) => {
  if (res.headersSent) return;
  const status = error instanceof AuthError ? 401 : (error as any)?.status && Number((error as any).status) < 500 ? Number((error as any).status) : 500;
  const message = error?.message || '服务内部错误';
  if (status >= 500) console.error('[api]', error);
  res.status(status).json({ error: message });
});

let syncTimer: NodeJS.Timeout | null = null;
let lastAutoSyncAttempt = 0;

function maybeAutoSync(): void {
  if (!getSetting<boolean>('autoSyncEnabled', true)) return;
  if (getSyncStatus().inFlight) return;
  const minutes = Math.max(10, Number(getSetting('syncIntervalMinutes', 30)));
  const last = Number(getSetting('lastAutoSyncAtMs', 0));
  if (Date.now() - last < minutes * 60_000) return;
  if (!getAccountStatus().bound) return;
  lastAutoSyncAttempt = Date.now();
  setSetting('lastAutoSyncAtMs', lastAutoSyncAttempt);
  void syncAll('auto').catch((error) => console.error('[auto-sync]', error));
}

const server = app.listen(PORT, HOST, () => {
  console.log(`[${APP_NAME}] ${APP_VERSION} listening on http://${HOST}:${PORT}`);
  console.log(`[data] ${DATA_DIR}`);
  startReminderLoop(60_000);
  startAutomationLoop(5000);
  syncTimer = setInterval(maybeAutoSync, 60_000);
  setTimeout(maybeAutoSync, 5000);
  logActivity('system', `服务启动 v${APP_VERSION}`);
});

function shutdown(signal: string): void {
  console.log(`\n[${APP_NAME}] ${signal}, shutting down...`);
  if (syncTimer) clearInterval(syncTimer);
  stopReminderLoop();
  stopAutomationLoop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

