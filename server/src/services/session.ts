import { AuthError, ChaoxingClient } from '../chaoxing/client.ts';
import { vault } from '../vault.ts';
import { nowIso } from '../time.ts';
import { logActivity } from '../db.ts';

interface StoredAccount { username: string; password: string }

export function saveSession(client: ChaoxingClient): void {
  vault.set('chaoxingCookies', client.jar.toJSON());
  vault.set('chaoxingCookieUpdatedAt', nowIso());
}

export async function bindChaoxingAccount(username: string, password: string): Promise<ChaoxingClient> {
  const client = new ChaoxingClient();
  await client.login(username, password);
  if (!(await client.validateSession())) throw new AuthError('登录后会话校验失败，请尝试其他登录方式');
  vault.set('chaoxingAccount', { username, password } satisfies StoredAccount);
  vault.set('chaoxingLastLoginAt', nowIso());
  saveSession(client);
  logActivity('account', '学习通账号已绑定', { username });
  return client;
}

export async function importCookie(cookie: string): Promise<ChaoxingClient> {
  const client = new ChaoxingClient({ cookies: cookie });
  if (!(await client.validateSession())) throw new AuthError('这段 Cookie 已失效，请从已登录的学习通网页重新复制');
  saveSession(client);
  logActivity('account', '已导入学习通 Cookie');
  return client;
}

export async function getChaoxingClient(): Promise<ChaoxingClient> {
  const storedCookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  const client = new ChaoxingClient({ cookies: storedCookies });
  if (client.isCookiePresent() && await client.validateSession()) return client;

  const account = vault.get<StoredAccount | null>('chaoxingAccount', null);
  if (!account?.username || !account?.password) {
    throw new AuthError('学习通尚未绑定或 Cookie 已过期，请重新登录');
  }
  try {
    await client.login(account.username, account.password);
    saveSession(client);
    vault.set('chaoxingLastLoginAt', nowIso());
    logActivity('account', 'Cookie 已自动续期');
    return client;
  } catch (error) {
    logActivity('account', '自动续期失败', { error: (error as Error).message });
    throw error;
  }
}

export function getAccountStatus(): { bound: boolean; username: string; cookieUpdatedAt: string | null; lastLoginAt: string | null } {
  const account = vault.get<StoredAccount | null>('chaoxingAccount', null);
  return {
    bound: Boolean(account?.username || Object.keys(vault.get<Record<string, unknown>>('chaoxingCookies', {})).length),
    username: account?.username || '',
    cookieUpdatedAt: vault.get<string | null>('chaoxingCookieUpdatedAt', null),
    lastLoginAt: vault.get<string | null>('chaoxingLastLoginAt', null),
  };
}

