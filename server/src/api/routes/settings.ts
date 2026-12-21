import { Router } from 'express';
import { getSetting, setSetting } from '../../db.ts';
import { getAccountStatus } from '../../services/session.ts';
import { notificationChannels, getNotificationSettings, saveNotificationSettings } from '../../services/notifier.ts';
import { vault } from '../../vault.ts';
import { clampTemperature, resolveAiTimeoutMs } from '../../services/ai/defaults.ts';
import { publicTikuConfig, saveTikuConfig } from '../../services/tikuAdapter.ts';

export const settingsRouter = Router();
const router = settingsRouter;

router.get('/settings', (_req, res) => {
  const ai = vault.get<any>('ai', {});
  const ns = getNotificationSettings();
  res.json({
    ai: publicAiConfig(ai),
    tiku: publicTikuConfig(),
    notifications: {
      desktop: ns.desktop, hasServerChanKey: Boolean(ns.serverChanKey), hasWecomWebhook: Boolean(ns.wecomWebhook),
      hasQmsgKey: Boolean(ns.qmsgKey), qmsgType: ns.qmsgType, hasWebhook: Boolean(ns.webhook),
      hasBarkUrl: Boolean(ns.barkUrl), hasTelegramBot: Boolean(ns.telegramBotToken && ns.telegramChatId), telegramChatId: ns.telegramChatId,
      email: { enabled: ns.email.enabled, host: ns.email.host, port: ns.email.port, secure: ns.email.secure, user: ns.email.user, to: ns.email.to, hasPass: Boolean(ns.email.pass) },
      quietStart: ns.quietStart, quietEnd: ns.quietEnd,
    },
    channels: notificationChannels(),
    general: {
      autoSyncEnabled: getSetting('autoSyncEnabled', true),
      autoPlanEnabled: getSetting('autoPlanEnabled', true),
      syncNotices: getSetting('syncNotices', true),
      syncIntervalMinutes: getSetting('syncIntervalMinutes', 60),
      reminderOffsets: getSetting('reminderOffsets', [4320, 1440, 180, 60]),
    },
    account: getAccountStatus(),
  });
});

/** 返回给前端的 AI 配置：不包含 API Key 明文，只暴露是否已配置。 */
function publicAiConfig(ai: any) {
  return {
    enabled: Boolean(ai?.enabled),
    endpoint: String(ai?.endpoint || ''),
    model: String(ai?.model || ''),
    autoSubmit: Boolean(ai?.autoSubmit),
    hasApiKey: Boolean(ai?.apiKey),
    thinking: ai?.thinking !== false,
    temperature: clampTemperature(ai?.temperature),
    requestTimeoutMs: resolveAiTimeoutMs(ai?.requestTimeoutMs),
    reviewTranscribeModel: String(ai?.reviewTranscribeModel || ''),
    reviewVerifyModel: String(ai?.reviewVerifyModel || ''),
    reviewArbitrateModel: String(ai?.reviewArbitrateModel || ''),
    fallbackEndpoint: String(ai?.fallbackEndpoint || ''),
    fallbackModel: String(ai?.fallbackModel || ''),
    hasFallbackApiKey: Boolean(ai?.fallbackApiKey),
  };
}

router.patch('/settings/ai', (req, res) => {
  const current = vault.get<any>('ai', {});
  const body = req.body || {};
  const next = { ...current };
  if ('enabled' in body) next.enabled = Boolean(body.enabled);
  if ('endpoint' in body) next.endpoint = String(body.endpoint || '').trim();
  if ('model' in body) next.model = String(body.model || '').trim();
  if ('autoSubmit' in body) next.autoSubmit = Boolean(body.autoSubmit);
  if ('thinking' in body) next.thinking = Boolean(body.thinking);
  if ('temperature' in body) next.temperature = clampTemperature(body.temperature, clampTemperature(current.temperature));
  if ('requestTimeoutMs' in body) next.requestTimeoutMs = resolveAiTimeoutMs(body.requestTimeoutMs, resolveAiTimeoutMs(current.requestTimeoutMs));
  for (const key of ['reviewTranscribeModel', 'reviewVerifyModel', 'reviewArbitrateModel', 'fallbackEndpoint', 'fallbackModel'] as const) {
    if (key in body) next[key] = String(body[key] || '').trim();
  }
  if ('apiKey' in body && String(body.apiKey || '').trim()) next.apiKey = String(body.apiKey).trim();
  if (body.clearApiKey) delete next.apiKey;
  if ('fallbackApiKey' in body && String(body.fallbackApiKey || '').trim()) next.fallbackApiKey = String(body.fallbackApiKey).trim();
  if (body.clearFallbackApiKey) delete next.fallbackApiKey;
  vault.set('ai', next);
  res.json({ ok: true, ai: publicAiConfig(next) });
});

router.patch('/settings/notifications', (req, res) => {
  const body = req.body || {};
  const current = getNotificationSettings();
  const next: any = { ...current };
  for (const k of ['desktop', 'qmsgType', 'quietStart', 'quietEnd'] as const) if (k in body) next[k] = body[k];
  if ('serverChanKey' in body && String(body.serverChanKey || '').trim()) next.serverChanKey = String(body.serverChanKey).trim();
  if ('wecomWebhook' in body && String(body.wecomWebhook || '').trim()) next.wecomWebhook = String(body.wecomWebhook).trim();
  if ('qmsgKey' in body && String(body.qmsgKey || '').trim()) next.qmsgKey = String(body.qmsgKey).trim();
  if ('webhook' in body && String(body.webhook || '').trim()) next.webhook = String(body.webhook).trim();
  if ('barkUrl' in body && String(body.barkUrl || '').trim()) next.barkUrl = String(body.barkUrl).trim();
  if ('telegramBotToken' in body && String(body.telegramBotToken || '').trim()) next.telegramBotToken = String(body.telegramBotToken).trim();
  if ('telegramChatId' in body) next.telegramChatId = String(body.telegramChatId || '').trim();
  if (body.email && typeof body.email === 'object') {
    const emailPatch: any = { ...body.email };
    const pass = typeof emailPatch.pass === 'string' ? emailPatch.pass.trim() : '';
    delete emailPatch.pass;
    delete emailPatch.hasPass;
    next.email = { ...current.email, ...emailPatch, ...(pass ? { pass } : {}) };
  }
  const saved = saveNotificationSettings(next);
  res.json({ ok: true, channels: notificationChannels(), settings: { desktop: saved.desktop, quietStart: saved.quietStart, quietEnd: saved.quietEnd } });
});

router.patch('/settings/general', (req, res) => {
  const body = req.body || {};
  for (const k of ['autoSyncEnabled', 'autoPlanEnabled', 'syncNotices']) if (k in body) setSetting(k, Boolean(body[k]));
  if ('syncIntervalMinutes' in body) setSetting('syncIntervalMinutes', Math.max(10, Math.min(240, Number(body.syncIntervalMinutes) || 30)));
  if (Array.isArray(body.reminderOffsets)) setSetting('reminderOffsets', body.reminderOffsets.map(Number).filter((n: number) => Number.isFinite(n) && n > 0));
  res.json({ ok: true });
});

router.patch('/settings/tiku', (req, res) => {
  const saved = saveTikuConfig(req.body || {});
  res.json({ ok: true, tiku: publicTikuConfig(saved) });
});
