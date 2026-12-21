import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpClient, findBrowserExecutable } from './browserVideo.ts';
import { BROWSER_FINGERPRINT_SCRIPT } from './browserFingerprint.ts';
import { vault } from '../vault.ts';
import { CookieJar } from '../chaoxing/cookieJar.ts';

/**
 * 桌面端安全验证窗口：启动一个可见的真实 Chrome/Edge，通过 CDP 注入当前学习通 Cookie，
 * 再打开验证页。用户在真实浏览器里完成滑块/人脸/二次验证等，页面会自然携带 Cookie。
 */

interface OpenWindow {
  child: ChildProcess;
  cdp: CdpClient;
  userDataDir: string;
}

const windows = new Map<string, OpenWindow>();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function cookieList(): Array<{ name: string; value: string; domain: string; path: string; secure: boolean }> {
  const cookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  const jar = new CookieJar(cookies);
  jar.setHostSnapshot(vault.get<Record<string, Record<string, string>>>('chaoxingHostCookies', {}));
  const scoped = jar.hostCookieEntries();
  const scopedNames = new Set(scoped.map((c) => c.name.toLowerCase()));
  const shared = Object.entries(cookies)
    .filter(([name]) => !scopedNames.has(name.toLowerCase()))
    .filter(([, value]) => value != null && value !== '')
    .map(([name, value]) => ({ name, value: String(value), domain: '.chaoxing.com', path: '/', secure: true }));
  // 主机隔离的 JSESSIONID/route 按各自域名注入，避免被共享表里的回退值覆盖。
  const hostScoped = scoped.map((c) => ({ name: c.name, value: c.value, domain: c.host, path: '/', secure: true }));
  return [...shared, ...hostScoped];
}

const openingWindows = new Map<string, Promise<{ ok: boolean; message: string }>>();

export async function openVerificationInBrowser(sessionId: string, verifyUrl: string): Promise<{ ok: boolean; message: string }> {
  const existing = windows.get(sessionId);
  if (existing) return { ok: true, message: '验证窗口已打开，请在该窗口完成验证' };
  const pending = openingWindows.get(sessionId);
  if (pending) return pending;
  const task = openVerificationInBrowserInternal(sessionId, verifyUrl).finally(() => openingWindows.delete(sessionId));
  openingWindows.set(sessionId, task);
  return task;
}

async function openVerificationInBrowserInternal(sessionId: string, verifyUrl: string): Promise<{ ok: boolean; message: string }> {
  if (!/^https:\/\//i.test(verifyUrl)) return { ok: false, message: '验证地址无效' };
  const exe = findBrowserExecutable();
  if (!exe) return { ok: false, message: '未找到本机 Chrome/Edge，无法打开验证窗口；请安装浏览器后重试' };
  const cookies = cookieList();
  if (!cookies.length) return { ok: false, message: '没有可用的学习通 Cookie，请重新登录' };

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-verify-'));
  let child: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  try {
    child = spawn(exe, [
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-features=Translate',
      '--new-window',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: false, detached: false });

    let wsUrl = '';
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    for (let i = 0; i < 150; i++) {
      if (child.exitCode !== null) throw new Error(`浏览器启动失败（退出码 ${child.exitCode}）`);
      if (fs.existsSync(portFile)) {
        const [port] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (port && /^\d+$/.test(port)) {
          try {
            const ver = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json()) as { webSocketDebuggerUrl?: string };
            if (ver?.webSocketDebuggerUrl) { wsUrl = ver.webSocketDebuggerUrl; break; }
          } catch { /* retry */ }
        }
      }
      await sleep(200);
    }
    if (!wsUrl) throw new Error('浏览器启动超时，未能连接调试端口');

    cdp = new CdpClient(wsUrl, { onEvent: () => {} });
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const session = String(attached.sessionId || '');
    if (!session) throw new Error('无法附加到验证窗口');
    await cdp.send('Network.enable', {}, session);
    await cdp.send('Page.enable', {}, session);
    await cdp.send('Network.setCookies', { cookies }, session);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_FINGERPRINT_SCRIPT }, session);
    await cdp.send('Page.navigate', { url: verifyUrl }, session);
    windows.set(sessionId, { child, cdp, userDataDir });
    const activeChild = child;
    activeChild.once('exit', () => {
      const item = windows.get(sessionId);
      if (item && item.child === activeChild) {
        windows.delete(sessionId);
        try { fs.rmSync(item.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });
    return { ok: true, message: '已打开验证窗口，请在该窗口完成验证后回到课序点击“我已完成验证，继续”' };
  } catch (error) {
    try { await cdp?.send('Browser.close'); } catch { /* ignore */ }
    try { child?.kill(); } catch { /* ignore */ }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return { ok: false, message: (error as Error).message || '打开验证窗口失败' };
  }
}

/** 验证通过、取消、超时后关闭对应验证窗口；重复调用安全。 */
export async function closeVerificationBrowser(sessionId: string): Promise<void> {
  const item = windows.get(sessionId);
  if (!item) return;
  windows.delete(sessionId);
  try { await item.cdp.send('Browser.close'); } catch { /* ignore */ }
  await sleep(200);
  try { if (item.child.exitCode === null) item.child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(item.userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function closeAllVerificationBrowsers(): void {
  for (const id of [...windows.keys()]) void closeVerificationBrowser(id);
}
