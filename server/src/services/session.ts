import crypto from 'node:crypto';
import { AuthError, ChaoxingClient, CookieJar } from '../chaoxing/client.ts';
import { vault } from '../vault.ts';
import { nowIso } from '../time.ts';
import { logActivity } from '../db.ts';

interface StoredAccount { username: string; password: string }

function markAuthExpired(): void { vault.set('chaoxingAuthExpired', true); }
function clearAuthExpired(): void { vault.delete('chaoxingAuthExpired'); }

export function saveSession(client: ChaoxingClient): void {
  vault.set('chaoxingCookies', client.jar.toJSON());
  // 主机隔离的 JSESSIONID/route 也必须持久化，否则重启后会丢失各子域正确会话或回退旧值。
  vault.set('chaoxingHostCookies', client.jar.hostSnapshot());
  vault.set('chaoxingCookieUpdatedAt', nowIso());
}

/** 学习通每次轮换 Cookie 都写回保险库，扫码登录没有密码兜底时尤其重要。 */
function persistRefreshedCookies(client: ChaoxingClient): void {
  if (!vault.get<Record<string, string> | null>('chaoxingCookies', null)) return;
  saveSession(client);
}

function attachPersistence(client: ChaoxingClient): ChaoxingClient {
  client.onCookieChange = persistRefreshedCookies;
  return client;
}

export async function bindChaoxingAccount(username: string, password: string): Promise<ChaoxingClient> {
  const client = new ChaoxingClient();
  await client.login(username, password);
  if (!(await client.validateSession())) throw new AuthError('登录后会话校验失败，请尝试其他登录方式');
  vault.set('chaoxingAccount', { username, password } satisfies StoredAccount);
  vault.set('chaoxingLastLoginAt', nowIso());
  clearAuthExpired();
  saveSession(client);
  attachPersistence(client);
  logActivity('account', '学习通账号已绑定', { username });
  return client;
}

export async function importCookie(cookie: string): Promise<ChaoxingClient> {
  const client = new ChaoxingClient({ cookies: cookie });
  if (!(await client.validateSession())) throw new AuthError('这段 Cookie 已失效，请从已登录的学习通网页重新复制');
  vault.delete('chaoxingAccount');
  clearAuthExpired();
  saveSession(client);
  attachPersistence(client);
  logActivity('account', '已导入学习通 Cookie');
  return client;
}

/**
 * Android 隐藏 WebView 在成功加载学习通页面后回传 Cookie。
 * WebView 可能拿到比 Node 保险库更新的会话 Cookie；合并而不是整库替换，避免丢失其他域 Cookie。
 */
export function mergeAndroidWebViewCookies(cookieHeader: string): boolean {
  const incoming = new CookieJar(String(cookieHeader || ''));
  if (!incoming.map.size) return false;
  const current = vault.get<Record<string, string>>('chaoxingCookies', {});
  const merged: Record<string, string> = { ...current };
  for (const [name, value] of incoming.map.entries()) merged[name] = value;
  vault.set('chaoxingCookies', merged);
  vault.set('chaoxingCookieUpdatedAt', nowIso());
  // WebView 能加载课程页说明这份 Cookie 可用，清掉可能由后台同步瞬时失败设置的失效标记。
  clearAuthExpired();
  return true;
}

export async function getChaoxingClient(): Promise<ChaoxingClient> {
  const storedCookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  const storedHostCookies = vault.get<Record<string, Record<string, string>>>('chaoxingHostCookies', {});
  const client = attachPersistence(new ChaoxingClient({ cookies: storedCookies }));
  client.jar.setHostSnapshot(storedHostCookies);
  if (client.isCookiePresent()) {
    let valid = false;
    try {
      valid = await client.validateSession();
    } catch (error) {
      // 学习通风控/验证码不是登录失效：保留原始 VerificationRequiredError，由自动化队列弹出验证码窗口并续跑。
      // 瞬时网络/限流/服务异常也不能当成 Cookie 失效，否则扫码登录会被误踢回登录页。
      throw error;
    }
    if (valid) { clearAuthExpired(); return client; }
  }

  const account = vault.get<StoredAccount | null>('chaoxingAccount', null);
  if (!account?.username || !account?.password) {
    markAuthExpired();
    throw new AuthError('学习通尚未绑定或 Cookie 已过期，请重新登录');
  }
  try {
    await client.login(account.username, account.password);
    saveSession(client);
    attachPersistence(client);
    vault.set('chaoxingLastLoginAt', nowIso());
    logActivity('account', 'Cookie 已自动续期');
    return client;
  } catch (error) {
    if (error instanceof AuthError) markAuthExpired();
    logActivity('account', '自动续期失败', { error: (error as Error).message });
    throw error;
  }
}

/* ------------------------------ 扫码登录 ------------------------------ */

interface QrLoginEntry { client: ChaoxingClient; uuid: string; enc: string; createdAt: number; }
const qrLogins = new Map<string, QrLoginEntry>();
const QR_LOGIN_TTL_MS = 5 * 60_000;

function sweepQrLogins(): void {
  const now = Date.now();
  for (const [id, entry] of qrLogins) if (now - entry.createdAt > QR_LOGIN_TTL_MS) qrLogins.delete(id);
}

export async function createQrLogin(): Promise<{ id: string; image: string; expiresIn: number }> {
  sweepQrLogins();
  const client = new ChaoxingClient({ minIntervalMs: 0 });
  const qr = await client.createQrCode();
  const id = crypto.randomUUID();
  qrLogins.set(id, { client, uuid: qr.uuid, enc: qr.enc, createdAt: Date.now() });
  return { id, image: qr.image, expiresIn: 150 };
}

export type QrLoginPollResult =
  | { state: 'waiting' }
  | { state: 'scanned'; nickname: string }
  | { state: 'confirmed'; uid: string }
  | { state: 'expired' }
  | { state: 'canceled' }
  | { state: 'error'; message: string };

export async function pollQrLogin(id: string): Promise<QrLoginPollResult> {
  sweepQrLogins();
  const entry = qrLogins.get(id);
  if (!entry) return { state: 'expired' };
  let data: any;
  try {
    data = await entry.client.pollQrCodeStatus(entry.uuid, entry.enc);
  } catch (error) {
    return { state: 'error', message: (error as Error).message || '获取扫码状态失败' };
  }
  if (data?.status) {
    qrLogins.delete(id);
    if (data.containTwoFactorLogin) {
      return { state: 'error', message: '该账号开启了二次验证，扫码后仍需额外验证，请改用 Cookie 登录' };
    }
    try {
      await entry.client.completeQrLogin();
      if (!(await entry.client.validateSession())) {
        throw new AuthError('扫码登录后会话校验失败，请重新扫码或改用 Cookie 登录');
      }
      vault.delete('chaoxingAccount');
      clearAuthExpired();
      saveSession(entry.client);
      attachPersistence(entry.client);
      vault.set('chaoxingLastLoginAt', nowIso());
      logActivity('account', '学习通扫码登录成功', { nickname: String(data.nickname || data.name || '') });
      return { state: 'confirmed', uid: entry.client.uid };
    } catch (error) {
      return { state: 'error', message: (error as Error).message || '扫码登录失败' };
    }
  }
  const type = Number(data?.type);
  if (type === 4) return { state: 'scanned', nickname: String(data?.nickname || '') };
  if (type === 2) { qrLogins.delete(id); return { state: 'expired' }; }
  if (type === 6) { qrLogins.delete(id); return { state: 'canceled' }; }
  if (type === 7) {
    qrLogins.delete(id);
    return { state: 'error', message: String(data?.mes || '学习通扫码登录失败') };
  }
  return { state: 'waiting' };
}

export function cancelQrLogin(id: string): void {
  qrLogins.delete(id);
}

export function getAccountStatus(): { bound: boolean; username: string; cookieUpdatedAt: string | null; lastLoginAt: string | null } {
  const account = vault.get<StoredAccount | null>('chaoxingAccount', null);
  const expired = Boolean(vault.get<boolean>('chaoxingAuthExpired', false));
  return {
    bound: !expired && Boolean(account?.username || Object.keys(vault.get<Record<string, unknown>>('chaoxingCookies', {})).length),
    username: account?.username || '',
    cookieUpdatedAt: vault.get<string | null>('chaoxingCookieUpdatedAt', null),
    lastLoginAt: vault.get<string | null>('chaoxingLastLoginAt', null),
  };
}
