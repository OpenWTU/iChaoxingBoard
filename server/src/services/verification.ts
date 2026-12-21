import crypto from 'node:crypto';
import { all, get, run, logActivity } from '../db.ts';
import { nowIso } from '../time.ts';
import { vault } from '../vault.ts';
import { ChaoxingClient, VerificationRequiredError, parseVerificationError, type VerificationKind } from '../chaoxing/client.ts';
import { notifyInApp } from './notifier.ts';
import { closeVerificationBrowser } from './browserVerification.ts';

/** 验证码会话：自动化遇到 invalid_verify 后保留任务，用户在弹窗提交验证码，验证成功后自动重新入队。 */

export interface VerificationSession {
  id: string;
  jobId: number | null;
  taskId: string | null;
  verifyUrl: string;
  unlockUrl: string;
  imageUrl: string;
  kind: VerificationKind;
  status: string;
  message: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
  jobTitle?: string;
  courseName?: string;
}

export interface VerificationSubmitResult {
  ok: boolean;
  message: string;
  requeuedJobId?: number;
  status?: string;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** 验证码流程可能刷新学习通 Cookie，必须写回保险库，否则后续请求仍用旧会话。 */
function createVerificationClient(): ChaoxingClient {
  const cookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  const hostCookies = vault.get<Record<string, Record<string, string>>>('chaoxingHostCookies', {});
  const client = new ChaoxingClient({ cookies, minIntervalMs: 0 });
  client.jar.setHostSnapshot(hostCookies);
  client.onCookieChange = (updated) => {
    vault.set('chaoxingCookies', updated.jar.toJSON());
    vault.set('chaoxingHostCookies', updated.jar.hostSnapshot());
    vault.set('chaoxingCookieUpdatedAt', nowIso());
  };
  return client;
}

function toSession(row: any): VerificationSession {
  return {
    id: String(row.id),
    jobId: row.job_id == null ? null : Number(row.job_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    verifyUrl: String(row.verify_url || ''),
    unlockUrl: String(row.unlock_url || ''),
    imageUrl: String(row.image_url || ''),
    kind: ((String(row.kind || 'generic') === 'generic' && /processVerifyPng|verify_png/i.test(String(row.image_url || ''))) ? 'captcha' : String(row.kind || 'generic')) as VerificationKind,
    status: String(row.status || 'pending'),
    message: String(row.message || ''),
    attempts: Number(row.attempts || 0),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    expiresAt: Number(row.expires_at || 0),
    jobTitle: row.job_title == null ? undefined : String(row.job_title),
    courseName: row.course_name == null ? undefined : String(row.course_name),
  };
}

function expireStaleSessions(): void {
  const now = Date.now();
  const stale = all<any>("SELECT * FROM verification_sessions WHERE status = 'pending' AND expires_at <= ?", now);
  for (const row of stale) {
    const session = toSession(row);
    void closeVerificationBrowser(session.id);
    run("UPDATE verification_sessions SET status = 'expired', message = ?, updated_at = ? WHERE id = ?", '验证码验证已超时，请重新处理任务', nowIso(), session.id);
    if (session.jobId) {
      const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', session.jobId);
      if (job && job.status === 'waiting_verification') {
        run("UPDATE automation_jobs SET status = 'manual_required', message = ?, finished_at = ? WHERE id = ?", '验证码验证超时，请重新处理任务', nowIso(), session.jobId);
        notifyInApp('warning', '验证码验证已超时', `${job.title}：请重新处理任务`, job.task_id, 'automation');
      }
    }
  }
}

/** 为等待验证的任务创建（或复用）验证会话。 */
export function createVerificationSession(jobId: number | null, taskId: string | null, error: VerificationRequiredError, ttlMs = DEFAULT_TTL_MS): VerificationSession {
  expireStaleSessions();
  if (jobId != null) {
    const existing = get<any>("SELECT * FROM verification_sessions WHERE job_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1", jobId);
    if (existing) {
      const session = toSession(existing);
      if (session.verifyUrl === error.verifyUrl) {
        run('UPDATE verification_sessions SET updated_at = ?, expires_at = ?, message = ?, kind = ? WHERE id = ?', nowIso(), Date.now() + ttlMs, error.message, error.kind || 'generic', session.id);
        return { ...session, message: error.message, kind: error.kind || 'generic', updatedAt: nowIso(), expiresAt: Date.now() + ttlMs };
      }
      void closeVerificationBrowser(session.id);
      run("UPDATE verification_sessions SET status = 'cancelled', updated_at = ? WHERE id = ?", nowIso(), session.id);
    }
  }
  const id = crypto.randomUUID();
  const now = nowIso();
  const expiresAt = Date.now() + ttlMs;
  run(`INSERT INTO verification_sessions(id, job_id, task_id, verify_url, unlock_url, image_url, kind, status, message, attempts, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?)`,
    id, jobId, taskId, error.verifyUrl, error.unlockUrl || '', error.imageUrl || '', error.kind || 'generic', error.message, now, now, expiresAt);
  return { id, jobId, taskId, verifyUrl: error.verifyUrl, unlockUrl: error.unlockUrl || '', imageUrl: error.imageUrl || '', kind: error.kind || 'generic', status: 'pending', message: error.message, attempts: 0, createdAt: now, updatedAt: now, expiresAt };
}

/** 返回当前等待用户处理的验证会话（含任务标题）。 */
export function getPendingVerification(): VerificationSession | null {
  expireStaleSessions();
  const row = get<any>(`SELECT v.*, j.title AS job_title, t.course_name AS course_name
    FROM verification_sessions v
    LEFT JOIN automation_jobs j ON j.id = v.job_id
    LEFT JOIN tasks t ON t.id = v.task_id
    WHERE v.status = 'pending' ORDER BY v.created_at DESC LIMIT 1`);
  return row ? toSession(row) : null;
}

export function getVerificationSession(id: string): VerificationSession | null {
  const row = get<any>(`SELECT v.*, j.title AS job_title, t.course_name AS course_name
    FROM verification_sessions v
    LEFT JOIN automation_jobs j ON j.id = v.job_id
    LEFT JOIN tasks t ON t.id = v.task_id
    WHERE v.id = ?`, id);
  return row ? toSession(row) : null;
}

/** 读取验证码图片并转成 data URL，供前端弹窗直接显示；不暴露 Cookie。 */
export async function getVerificationCaptcha(id: string): Promise<string | null> {
  const session = getVerificationSession(id);
  if (!session || session.status !== 'pending' || session.expiresAt <= Date.now()) return null;
  const cookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  if (!Object.keys(cookies).length) return null;
  const client = createVerificationClient();
  const imageUrl = session.imageUrl || new URL('/processVerifyPng.ac', session.verifyUrl).toString();
  const separator = imageUrl.includes('?') ? '&' : '?';
  try {
    const binary = await client.fetchBinary(`${imageUrl}${separator}t=${Date.now()}`, session.verifyUrl);
    if (!binary.contentType.startsWith('image/')) return null;
    return `data:${binary.contentType};base64,${binary.buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

/** 探测学习通会话：区分有效、仍需验证码、登录失效、其他错误。 */
async function probeSession(client?: ChaoxingClient): Promise<{ ok: boolean; verification?: VerificationRequiredError; authExpired?: boolean; message?: string }> {
  const active = client || createVerificationClient();
  try {
    const res = await active.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { allowRedirect: false, allowVerification: true });
    if (res.status === 401) return { ok: false, authExpired: true, message: '学习通登录已失效，请重新登录' };
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') || '';
      if (/passport2\.chaoxing\.com/.test(location)) return { ok: false, authExpired: true, message: '学习通登录已失效，请重新登录' };
      return { ok: false, message: `会话校验被重定向（HTTP ${res.status}）` };
    }
    if (res.status !== 200 && res.status !== 202) return { ok: false, message: `会话校验接口异常（HTTP ${res.status}）` };
    const verification = parseVerificationError(res.status, res.text, res.finalUrl);
    if (verification) return { ok: false, verification, message: verification.message };
    if (/passport2\.chaoxing\.com|请登录|登录超时|重新登录/.test(res.text)) return { ok: false, authExpired: true, message: '学习通登录已失效，请重新登录' };
    if (res.status === 200 && (res.text.includes('channelList') || res.text.includes('"course"'))) return { ok: true };
    return { ok: false, message: `会话校验尚未确认（HTTP ${res.status}）` };
  } catch (error) {
    if (error instanceof VerificationRequiredError) return { ok: false, verification: error, message: error.message };
    return { ok: false, message: (error as Error).message };
  }
}

function isAllowedVerifyActionUrl(targetUrl: string, verifyUrl: string): boolean {
  try {
    const u = new URL(targetUrl);
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && (host === 'chaoxing.com' || host.endsWith('.chaoxing.com'))) return true;
    const base = new URL(verifyUrl);
    return u.origin === base.origin && (host === '127.0.0.1' || host === 'localhost');
  } catch {
    return false;
  }
}

function parseFormAction(html: string, baseUrl: string): string {
  const m = String(html || '').match(/<form[^>]+action=["']([^"']+)["']/i);
  if (!m) return '';
  try {
    const resolved = new URL(m[1], baseUrl).toString();
    return isAllowedVerifyActionUrl(resolved, baseUrl) ? resolved : '';
  } catch { return ''; }
}

function completeVerification(session: VerificationSession, now: string): VerificationSubmitResult {
  void closeVerificationBrowser(session.id);
  vault.delete('chaoxingAuthExpired');
  run("UPDATE verification_sessions SET status = 'verified', message = ?, updated_at = ? WHERE id = ?", '验证通过', now, session.id);
  let requeuedJobId: number | undefined;
  if (session.jobId) {
    const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', session.jobId);
    if (job && job.status === 'waiting_verification') {
      run("UPDATE automation_jobs SET status = 'queued', message = ?, progress = 0, finished_at = NULL WHERE id = ?", '验证码验证通过，继续执行', session.jobId);
      requeuedJobId = session.jobId;
      logActivity('automation', `安全验证通过，任务继续执行：${job.title}`, { jobId: session.jobId });
      notifyInApp('info', '安全验证通过', `${job.title}：任务将继续执行`, job.task_id, 'automation');
    }
  }
  return { ok: true, message: '验证通过，任务继续执行', requeuedJobId, status: 'verified' };
}

/** 通用验证（滑块/人脸/二维码等）完成后，由用户点击“我已完成验证”调用：探测会话，通过则续跑任务。 */
export async function confirmVerification(id: string): Promise<VerificationSubmitResult> {
  const session = getVerificationSession(id);
  if (!session) return { ok: false, message: '验证会话不存在' };
  if (session.status === 'verified') return { ok: true, message: '验证已完成', status: 'verified' };
  if (session.status !== 'pending') return { ok: false, message: '验证会话已失效，请重新处理任务' };
  if (session.expiresAt <= Date.now()) {
    expireStaleSessions();
    return { ok: false, message: '安全验证已超时，请重新处理任务' };
  }
  const probe = await probeSession();
  const now = nowIso();
  if (probe.ok) return completeVerification(session, now);
  if (probe.authExpired) {
    void closeVerificationBrowser(id);
    run("UPDATE verification_sessions SET status = 'expired', message = ?, updated_at = ? WHERE id = ?", probe.message || '登录已失效', now, id);
    if (session.jobId) {
      const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', session.jobId);
      if (job && job.status === 'waiting_verification') {
        run("UPDATE automation_jobs SET status = 'manual_required', message = ?, finished_at = ? WHERE id = ?", probe.message || '学习通登录已失效，请重新登录', now, session.jobId);
      }
    }
    return { ok: false, message: probe.message || '学习通登录已失效，请重新登录', status: 'expired' };
  }
  run('UPDATE verification_sessions SET attempts = attempts + 1, message = ?, updated_at = ? WHERE id = ?', '安全验证尚未完成，请继续完成验证', now, id);
  return { ok: false, message: probe.message || '安全验证尚未完成，请继续完成验证', status: 'pending' };
}

/** 提交用户输入的验证码；成功后把等待验证的自动化任务重新置为 queued。 */
export async function submitVerificationCode(id: string, code: string): Promise<VerificationSubmitResult> {
  const session = getVerificationSession(id);
  if (!session) return { ok: false, message: '验证会话不存在' };
  if (session.status !== 'pending') return { ok: false, message: session.status === 'verified' ? '验证已完成' : '验证会话已失效，请重新处理任务' };
  if (session.expiresAt <= Date.now()) {
    expireStaleSessions();
    return { ok: false, message: '验证码验证已超时，请重新处理任务' };
  }
  const value = String(code || '').trim();
  if (!/^[0-9a-zA-Z]{4,6}$/.test(value)) return { ok: false, message: '请输入图片中的验证码（4 位字母或数字）' };

  const cookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  if (!Object.keys(cookies).length) return { ok: false, message: '学习通登录已失效，请重新登录' };
  const client = createVerificationClient();

  let actionUrl = '';
  try {
    const page = await client.request(session.verifyUrl, { allowRedirect: true, allowVerification: true });
    actionUrl = parseFormAction(page.text, page.finalUrl || session.verifyUrl);
  } catch { /* fall back to unlockUrl */ }
  if (!actionUrl) actionUrl = session.unlockUrl;
  if (!actionUrl || !isAllowedVerifyActionUrl(actionUrl, session.verifyUrl)) {
    return { ok: false, message: '未能定位安全的验证码提交地址，请重新处理任务' };
  }

  let submitError = '';
  try {
    const actionOrigin = new URL(actionUrl).origin;
    await client.request(actionUrl, {
      method: 'POST',
      body: new URLSearchParams({ app: '1', ucode: value }),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: session.verifyUrl,
        Origin: actionOrigin,
        'X-Requested-With': 'XMLHttpRequest',
      },
      retry: false,
      allowRedirect: true,
      allowVerification: true,
    });
  } catch (error) {
    submitError = (error as Error).message;
  }

  const probe = await probeSession(client);
  const now = nowIso();
  if (probe.ok) return completeVerification(session, now);

  if (probe.authExpired) {
    void closeVerificationBrowser(id);
    run("UPDATE verification_sessions SET status = 'expired', message = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?", probe.message || '登录已失效', now, id);
    if (session.jobId) {
      const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', session.jobId);
      if (job && job.status === 'waiting_verification') {
        run("UPDATE automation_jobs SET status = 'manual_required', message = ?, finished_at = ? WHERE id = ?", probe.message || '学习通登录已失效，请重新登录', now, session.jobId);
      }
    }
    return { ok: false, message: probe.message || '学习通登录已失效，请重新登录', status: 'expired' };
  }

  const failMsg = submitError
    ? `验证码提交失败（${submitError}），请重试`
    : (probe.verification ? '验证码未通过，请重新输入' : (probe.message || '验证码未通过，请稍后重试'));
  run('UPDATE verification_sessions SET attempts = attempts + 1, message = ?, updated_at = ? WHERE id = ?', failMsg, now, id);
  return { ok: false, message: failMsg, status: 'pending' };
}

/**
 * 统一验证入口：
 * - 传入 code：按图片验证码提交并探测会话；
 * - 不传 code：用户已在验证页完成滑块/人脸/二次验证，直接探测会话。
 * 两种方式共用同一套 probeSession / completeVerification / 超时与续跑逻辑。
 */
export async function resolveVerification(id: string, input: { code?: string } = {}): Promise<VerificationSubmitResult> {
  const code = String(input.code || '').trim();
  return code ? submitVerificationCode(id, code) : confirmVerification(id);
}

export function cancelVerification(id: string): { ok: boolean; message: string } {
  const session = getVerificationSession(id);
  if (!session) return { ok: false, message: '验证会话不存在' };
  if (session.status !== 'pending') return { ok: false, message: '验证会话已结束' };
  const now = nowIso();
  void closeVerificationBrowser(id);
  run("UPDATE verification_sessions SET status = 'cancelled', message = ?, updated_at = ? WHERE id = ?", '用户取消验证码验证', now, id);
  if (session.jobId) {
    const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', session.jobId);
    if (job && job.status === 'waiting_verification') {
      run("UPDATE automation_jobs SET status = 'manual_required', message = ?, finished_at = ? WHERE id = ?", '已取消验证码验证，请稍后重新处理任务', now, session.jobId);
    }
  }
  return { ok: true, message: '已取消验证码验证' };
}

/** 当前未过期的待处理验证会话数，供 /api/runtime/status 判断忙碌状态。 */
export function getPendingVerificationCount(): number {
  expireStaleSessions();
  const row = get<{ c: number }>("SELECT COUNT(*) AS c FROM verification_sessions WHERE status = 'pending'");
  return Number(row?.c || 0);
}
