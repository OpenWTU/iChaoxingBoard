import { execFile } from 'node:child_process';
import nodemailer from 'nodemailer';
import { run, get } from '../db.ts';
import { nowIso } from '../time.ts';
import { vault } from '../vault.ts';

export interface NotificationSettings {
  desktop: boolean;
  serverChanKey: string;
  wecomWebhook: string;
  qmsgKey: string;
  qmsgType: 'send' | 'send/private';
  email: { enabled: boolean; host: string; port: number; secure: boolean; user: string; pass: string; to: string };
  webhook: string;
  barkUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
  quietStart: string;
  quietEnd: string;
}

export function defaultNotificationSettings(): NotificationSettings {
  return {
    desktop: true, serverChanKey: '', wecomWebhook: '', qmsgKey: '', qmsgType: 'send',
    email: { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', to: '' },
    webhook: '', barkUrl: '', telegramBotToken: '', telegramChatId: '', quietStart: '', quietEnd: '',
  };
}

export function getNotificationSettings(): NotificationSettings {
  return { ...defaultNotificationSettings(), ...vault.get<Partial<NotificationSettings>>('notifications', {}) };
}

export function saveNotificationSettings(value: Partial<NotificationSettings>): NotificationSettings {
  const current = getNotificationSettings();
  const next: NotificationSettings = {
    ...current, ...value,
    email: { ...current.email, ...(value.email || {}) },
  };
  vault.set('notifications', next);
  return next;
}

function inQuietHours(settings: NotificationSettings, date = new Date()): boolean {
  if (!settings.quietStart || !settings.quietEnd) return false;
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  const now = local.slice(0, 5);
  const { quietStart: s, quietEnd: e } = settings;
  if (s <= e) return now >= s && now < e;
  return now >= s || now < e;
}

export function notifyInApp(level: string, title: string, body = '', taskId: string | null = null, kind = 'system', meta: unknown = {}): number {
  const now = nowIso();
  const result = run(
    'INSERT INTO notifications(level, title, body, task_id, created_at, meta) VALUES (?, ?, ?, ?, ?, ?)',
    level, title, body, taskId, now, JSON.stringify({ kind, ...(typeof meta === 'object' ? meta as object : {}) }),
  );
  const settings = getNotificationSettings();
  if (settings.desktop && process.env.DESKTOP_NOTIFY !== '0') {
    const fn = kind === 'reminder' ? 'notify-send' : null;
    if (fn) execFile(fn, ['课序 · 学习提醒', `${title}${body ? ` — ${body}` : ''}`], { timeout: 4000 }, () => undefined);
  }
  return Number(result.lastInsertRowid);
}

export interface ChannelResult { channel: string; ok: boolean; error?: string }

export async function sendOutbound(title: string, body: string, opts: { urgent?: boolean; skipQuiet?: boolean } = {}): Promise<ChannelResult[]> {
  const settings = getNotificationSettings();
  const results: ChannelResult[] = [];
  if (!opts.skipQuiet && !opts.urgent && inQuietHours(settings)) {
    return [{ channel: 'quiet_hours', ok: true }];
  }
  const text = `${title}\n${body}`;

  if (settings.wecomWebhook) {
    try {
      const res = await fetch(settings.wecomWebhook, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: `【课序】${text}` } }),
        signal: AbortSignal.timeout(10_000),
      });
      const json: any = await res.json().catch(() => ({}));
      results.push({ channel: 'wecom', ok: res.ok && (json.errcode === undefined || json.errcode === 0), error: json.errmsg });
    } catch (e) { results.push({ channel: 'wecom', ok: false, error: (e as Error).message }); }
  }

  if (settings.serverChanKey) {
    try {
      const res = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(settings.serverChanKey)}.send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title, desp: body }),
        signal: AbortSignal.timeout(10_000),
      });
      const json: any = await res.json().catch(() => ({}));
      results.push({ channel: 'wechat_serverchan', ok: res.ok && (json.code === undefined || json.code === 0), error: json.message });
    } catch (e) { results.push({ channel: 'wechat_serverchan', ok: false, error: (e as Error).message }); }
  }

  if (settings.qmsgKey) {
    try {
      const res = await fetch(`https://qmsg.zendee.cn/${settings.qmsgType || 'send'}/${encodeURIComponent(settings.qmsgKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ msg: `【课序】${text}` }),
        signal: AbortSignal.timeout(10_000),
      });
      const json: any = await res.json().catch(() => ({}));
      results.push({ channel: 'qq_qmsg', ok: res.ok && json.success !== false, error: json.reason });
    } catch (e) { results.push({ channel: 'qq_qmsg', ok: false, error: (e as Error).message }); }
  }

  if (settings.email.enabled && settings.email.host && settings.email.to) {
    try {
      const transport = nodemailer.createTransport({
        host: settings.email.host, port: Number(settings.email.port) || 465,
        secure: settings.email.secure !== false,
        auth: settings.email.user ? { user: settings.email.user, pass: settings.email.pass } : undefined,
        connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
      });
      try {
        await transport.sendMail({
          from: settings.email.user || settings.email.to,
          to: settings.email.to, subject: `课序 · ${title}`, text: body || title,
        });
      } finally {
        transport.close();
      }
      results.push({ channel: 'email', ok: true });
    } catch (e) { results.push({ channel: 'email', ok: false, error: (e as Error).message }); }
  }

  if (settings.webhook) {
    try {
      const res = await fetch(settings.webhook, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'study-dashboard', title, body, urgent: Boolean(opts.urgent), timestamp: nowIso() }),
        signal: AbortSignal.timeout(10_000),
      });
      results.push({ channel: 'webhook', ok: res.ok, error: res.ok ? undefined : `HTTP ${res.status}` });
    } catch (e) { results.push({ channel: 'webhook', ok: false, error: (e as Error).message }); }
  }


  if (settings.barkUrl) {
    try {
      const base = settings.barkUrl.replace(/\/+$/, '');
      const res = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `课序 · ${title}`, body: body || title, group: 'iChaoxingBoard' }),
        signal: AbortSignal.timeout(10_000),
      });
      const json: any = await res.json().catch(() => ({}));
      results.push({ channel: 'bark', ok: res.ok && (json.code === undefined || json.code === 200), error: json.message });
    } catch (e) { results.push({ channel: 'bark', ok: false, error: (e as Error).message }); }
  }

  if (settings.telegramBotToken && settings.telegramChatId) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(settings.telegramBotToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: settings.telegramChatId, text: `【课序】${text}` }),
        signal: AbortSignal.timeout(10_000),
      });
      const json: any = await res.json().catch(() => ({}));
      results.push({ channel: 'telegram', ok: res.ok && json.ok !== false, error: json.description });
    } catch (e) { results.push({ channel: 'telegram', ok: false, error: (e as Error).message }); }
  }

  return results;
}

export function notificationChannels(): Array<{ id: string; name: string; configured: boolean; description: string }> {
  const s = getNotificationSettings();
  return [
    { id: 'inapp', name: '面板内', configured: true, description: '始终开启，显示在铃铛与提醒列表' },
    { id: 'browser', name: '浏览器通知', configured: true, description: '页面打开时由浏览器推送系统通知' },
    { id: 'desktop', name: '本机桌面通知', configured: s.desktop, description: '通过系统 notify-send 弹出' },
    { id: 'wecom', name: '企业微信群机器人', configured: Boolean(s.wecomWebhook), description: '群机器人 Webhook，稳定直接' },
    { id: 'wechat_serverchan', name: 'Server酱（微信）', configured: Boolean(s.serverChanKey), description: '通过 Server酱 推送到微信' },
    { id: 'qq_qmsg', name: 'Qmsg（QQ）', configured: Boolean(s.qmsgKey), description: 'QQ 消息推送' },
    { id: 'email', name: '邮箱 SMTP', configured: Boolean(s.email.enabled && s.email.host && s.email.to), description: '使用自己的邮箱发送提醒' },
    { id: 'bark', name: 'Bark（iOS 推送）', configured: Boolean(s.barkUrl), description: '通过 Bark 服务端推送到 iOS 设备' },
    { id: 'telegram', name: 'Telegram Bot', configured: Boolean(s.telegramBotToken && s.telegramChatId), description: '通过 Telegram 机器人推送通知' },
    { id: 'webhook', name: '通用 Webhook', configured: Boolean(s.webhook), description: '转发 JSON 到自定义地址' },
  ];
}

