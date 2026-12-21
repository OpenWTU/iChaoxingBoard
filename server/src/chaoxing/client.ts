import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import {
  parseActiveList, parseChapterCards, parseCourseList, parseCoursePoints, parseExamList,
  parseWorkList, parseCurriculum, mergeTimetable, extractDeadlineFromHtml, cleanText,
  parseTaskResultFromHtml, parseCourseRankingContext, parseCourseRankingResult,
  type ParsedCourse, type ChapterJob, type ParsedMobileTask, type TimetableLesson, type CourseRanking,
} from './parsers.ts';
import { isRetryableMethod, parseRetryAfter, retryDelayMs } from './retry.ts';
import { noteRateLimit, ratePauseRemainingMs } from '../services/rateControl.ts';

const AES_KEY = 'u2oh6Vu^HWe4_AES';
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const MOBILE_API = 'https://mooc1-api.chaoxing.com';
const WEB_API = 'https://mooc1.chaoxing.com';
const LOGIN_PAGE_URL = 'https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fi.chaoxing.com';

export function encryptPassword(password: string): string {
  const key = Buffer.from(AES_KEY, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  let out = cipher.update(password, 'utf8', 'base64');
  out += cipher.final('base64');
  return out;
}

export class CookieJar {
  map = new Map<string, string>();

  constructor(init?: string | Record<string, string>) {
    if (typeof init === 'string') this.setFromString(init);
    else if (init) for (const [k, v] of Object.entries(init)) this.map.set(k, v);
  }

  setFromString(cookie: string): void {
    for (const pair of String(cookie || '').split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (name) this.map.set(name, value);
    }
  }

  addFromResponse(res: Response): boolean {
    const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    let changed = false;
    const now = Date.now();
    for (const item of raw) {
      const parts = item.split(';');
      const pair = parts[0];
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!name) continue;
      let expired = !value;
      for (const attr of parts.slice(1)) {
        const eq = attr.indexOf('=');
        if (eq <= 0) continue;
        const k = attr.slice(0, eq).trim().toLowerCase();
        const v = attr.slice(eq + 1).trim();
        if (k === 'max-age') {
          const sec = Number(v);
          if (Number.isFinite(sec) && sec <= 0) expired = true;
        } else if (k === 'expires') {
          const ts = Date.parse(v);
          if (Number.isFinite(ts) && ts <= now) expired = true;
        }
      }
      if (expired) {
        if (this.map.delete(name)) changed = true;
      } else if (this.map.get(name) !== value) {
        this.map.set(name, value);
        changed = true;
      }
    }
    return changed;
  }

  header(): string {
    return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  get(name: string): string | undefined { return this.map.get(name); }
  toJSON(): Record<string, string> { return Object.fromEntries(this.map.entries()); }
  clear(): void { this.map.clear(); }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

// ---- 全局限速：同一 Node 进程内所有学习通客户端共享请求节拍 ----
// 旧项目（chaoxing-fanya）用一个全局 Session + 0.5s 限速器，且只做按需请求，几乎不触发验证码。
// 这里让同步/自动化/会话校验等多个客户端排队发请求，避免并发扎堆触发风控。
const REQUEST_MIN_INTERVAL_MS = Math.max(300, Number(process.env.STUDY_REQUEST_MIN_INTERVAL_MS) || 700);
const REQUEST_JITTER_MAX_MS = Math.max(0, Number(process.env.STUDY_REQUEST_JITTER_MS ?? 250) || 0);
const VERIFY_COOLDOWN_MS = Math.max(0, Number(process.env.STUDY_VERIFY_COOLDOWN_MS) || 180_000);
let globalNextRequestAt = 0;
let verifyCooldownUntil = 0;

async function paceRequest(minIntervalMs: number): Promise<void> {
  // minIntervalMs <= 0：验证码提交等紧急请求与测试，不排队。
  if (minIntervalMs <= 0) return;
  // 触发限流/风控后暂停新的学习通请求，等冷却结束再继续，避免并发继续撞限流。
  const pause = ratePauseRemainingMs();
  if (pause > 0) await sleep(pause);
  const inCooldown = Date.now() < verifyCooldownUntil;
  const interval = Math.max(minIntervalMs, inCooldown ? 1800 : REQUEST_MIN_INTERVAL_MS);
  const now = Date.now();
  const wait = Math.max(0, globalNextRequestAt - now);
  const jitter = REQUEST_JITTER_MAX_MS > 0 ? Math.random() * REQUEST_JITTER_MAX_MS : 0;
  globalNextRequestAt = Math.max(now, globalNextRequestAt) + interval + jitter;
  if (wait > 0) await sleep(wait);
}

/** 遇到验证码后进入冷却：后续所有客户端请求放慢 3 分钟，避免验证后立刻再次触发风控。 */
function markVerifyCooldown(): void {
  if (VERIFY_COOLDOWN_MS > 0) verifyCooldownUntil = Date.now() + VERIFY_COOLDOWN_MS;
}

// ---- 只读 GET 响应缓存：按需获取、按接口设 TTL，减少重复请求 ----
// 只在 GET 且带 TTL 规则的只读接口上生效；任务完成/失败后清空，确认类请求可显式绕过。
interface CachedHttpResponse { expiresAt: number; status: number; finalUrl: string; text: string; headerPairs: Array<[string, string]>; }
const httpResponseCache = new Map<string, CachedHttpResponse>();
const HTTP_CACHE_MAX_ENTRIES = 400;

/** URL 里的时间戳/防缓存参数不参与缓存键，否则每次都命中不了。 */
function normalizedCacheUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const param of ['_', 't', '_t', '_dc', 'curTime', 'timestamp', '_r']) u.searchParams.delete(param);
    u.hash = '';
    // 参数排序保证同一接口不同参数顺序得到同一个键
    const sorted = [...u.searchParams.entries()].sort((a, b) => (a[0] + '=' + a[1]).localeCompare(b[0] + '=' + b[1]));
    u.search = '';
    for (const [k, v] of sorted) u.searchParams.append(k, v);
    return u.toString();
  } catch { return url; }
}

/** 接口 TTL 规则：仅纯读取类 GET；有副作用的任务点/进度/提交接口不在此列。 */
function cacheTtlMsFor(url: string): number {
  if (String(process.env.STUDY_HTTP_CACHE || '1') === '0') return 0;
  const lower = url.toLowerCase();
  // 登录、验证、状态变更类请求永不缓存
  if (/passport2?\.chaoxing\.com|antispider|processverify|fanyalogin|getauthstatus/.test(lower)) return 0;
  if (/multimedia\/log\/|ananas\/job\/|studentstudyajax|\/work\/submit|\/exam-ans\/.*submit|verification|\/login/.test(lower)) return 0;
  if (/\/getmylessons/.test(lower)) return 6 * 60 * 60_000;                     // 课表：term 内基本固定
  if (/\/visit\/stucoursemiddle/.test(lower)) return 15 * 60_000;               // 课程外壳/enc/openc
  if (/statistics-std/.test(lower)) return 30 * 60_000;                          // 排名统计
  if (/\/mycourse\/backclazzdata/.test(lower)) return 60_000;                    // 课程列表/会话校验
  if (/\/mooc2-ans\/mycourse\/studentcourse/.test(lower)) return 180_000;       // 章节任务点列表
  if (/\/knowledge\/cards/.test(lower)) return 180_000;                          // 章节卡片（任务点）
  if (/\/ananas\/status\//.test(lower)) return 15_000;                          // 视频状态/dtoken
  if (/\/work\/stu-work|\/exam-ans\/exam\/phone\/examcode/.test(lower)) return 120_000;
  if (/\/v2\/apis\/active\/student\/activelist/.test(lower)) return 300_000;    // 课堂活动
  if (/getnotifylist/.test(lower)) return 300_000;                               // 通知列表
  return 0;
}

function isTrustedCookieHost(targetUrl: string, initialUrl: string): boolean {
  try {
    const u = new URL(targetUrl);
    const host = u.hostname.toLowerCase();
    if (
      host === 'chaoxing.com' ||
      host.endsWith('.chaoxing.com') ||
      host === 'cldisk.com' ||
      host.endsWith('.cldisk.com') ||
      host === 'ananas.com' ||
      host.endsWith('.ananas.com')
    ) return true;
    const init = new URL(initialUrl);
    return (host === '127.0.0.1' || host === 'localhost') && u.origin === init.origin;
  } catch {
    return false;
  }
}

function buildCacheKey(method: string, url: string, accountKey: string): string {
  // 用账号标识分区；会话 Cookie 轮换不影响缓存命中，换账号后自然隔离。
  const accountHash = crypto.createHash('sha1').update(accountKey || 'anon').digest('hex').slice(0, 12);
  return `${method} ${normalizedCacheUrl(url)} ${accountHash}`;
}

function getCachedResponse(key: string): ChaoxingResponse | null {
  const hit = httpResponseCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { httpResponseCache.delete(key); return null; }
  httpResponseCache.delete(key);
  httpResponseCache.set(key, hit);
  return { status: hit.status, finalUrl: hit.finalUrl, text: hit.text, headers: new Headers(hit.headerPairs) };
}

function storeCachedResponse(key: string, ttlMs: number, res: ChaoxingResponse): void {
  if (ttlMs <= 0) return;
  if (res.status !== 200 || !res.text) return;
  if (/passport2\.chaoxing\.com|invalid_verify|antispiderShowVerify|processVerifyPng/.test(res.text)) return;
  if (httpResponseCache.size >= HTTP_CACHE_MAX_ENTRIES) {
    const oldest = httpResponseCache.keys().next().value;
    if (oldest !== undefined) httpResponseCache.delete(oldest);
  }
  httpResponseCache.set(key, {
    expiresAt: Date.now() + ttlMs, status: res.status, finalUrl: res.finalUrl, text: res.text,
    headerPairs: [...res.headers.entries()],
  });
}

/** 状态变化（任务完成/失败/验证通过）后清空 HTTP 缓存，保证下次读到最新进度。 */
export function clearHttpResponseCache(): void { httpResponseCache.clear(); }

/** 只失效与课程进度相关的缓存，保留课表/排名/通知等低频数据。 */
export function invalidateHttpResponseCache(patterns: RegExp[]): void {
  for (const key of [...httpResponseCache.keys()]) {
    if (patterns.some((p) => p.test(key))) httpResponseCache.delete(key);
  }
}

/** 仅用于诊断/测试：当前缓存条数。 */
export function httpResponseCacheSize(): number { return httpResponseCache.size; }

export class ChaoxingError extends Error {
  status?: number;
  code?: string;
  retryAfterMs?: number;
  constructor(message: string, opts: { status?: number; code?: string; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'ChaoxingError';
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export class AuthError extends ChaoxingError {
  constructor(message: string) { super(message, { code: 'auth_required' }); this.name = 'AuthError'; }
}

/** 学习通返回 202 invalid_verify 或验证页时抛出；由验证会话服务接管，不当作登录失效。 */
export type VerificationKind = 'captcha' | 'slider' | 'face' | 'qr' | 'login' | 'generic';

export class VerificationRequiredError extends ChaoxingError {
  verifyUrl: string;
  unlockUrl: string;
  imageUrl: string;
  kind: VerificationKind;
  constructor(message: string, opts: { verifyUrl: string; unlockUrl?: string; imageUrl?: string; status?: number; kind?: VerificationKind }) {
    super(message, { status: opts.status, code: 'verification_required' });
    this.name = 'VerificationRequiredError';
    this.verifyUrl = opts.verifyUrl;
    this.unlockUrl = opts.unlockUrl || '';
    this.imageUrl = opts.imageUrl || '';
    this.kind = opts.kind || 'generic';
  }
}

export function verificationKind(text: string, info: any): VerificationKind {
  const all = `${text} ${JSON.stringify(info || {})}`;
  // 风控验证码页优先：页面脚本里可能含 qr/face 等标识，不能因此误判成二维码或人脸。
  if (/antispiderShowVerify|processVerifyPng|processVerify\.ac|(?:name|id)=["']ucode["']|请输入验证码|请输入图片中的验证码|invalid_verify|操作异常/i.test(all)) return 'captcha';
  if (/人脸核验|人脸验证|人脸识别|face_?verify/i.test(all)) return 'face';
  if (/滑块验证|拖动滑块|slider_?verify/i.test(all)) return 'slider';
  if (/二维码验证|扫码验证|扫描二维码|请扫码|qr_?verify/i.test(all)) return 'qr';
  if (/验证码|captcha/i.test(all)) return 'captcha';
  if (/passport2\.chaoxing\.com|请登录|登录超时/i.test(all)) return 'login';
  return 'generic';
}

/** 从 202 JSON 或验证页 HTML 中解析验证码会话信息；不是验证响应时返回 null。 */
export function parseVerificationError(status: number, text: string, currentUrl: string): VerificationRequiredError | null {
  const body = String(text || '');
  const isHtml = /<html|<body|<form|<script/i.test(body);
  let info: any = null;
  if (body.trim().startsWith('{')) { try { info = JSON.parse(body); } catch { /* ignore */ } }
  const errorText = `${info?.error || ''} ${info?.error_description || ''}`;
  const urlHit = /antispiderShowVerify|processVerify|verify\.ac|captcha|slider|risk/i.test(currentUrl);

  // 风控页在不同接口上可能是 202 JSON、202 HTML 或 403 HTML（/multimedia/log 常见）。
  // 这些页面通常带【9010】操作异常、ucode 表单、processVerifyPng 等特征，不能只匹配“请输入验证码”。
  const phraseHit = /invalid_verify|请输入验证码|请输入图片中的验证码|操作异常|检测到异常|访问过于频繁|滑块验证|拖动滑块|请完成安全验证|人机验证|人脸核验|二次验证/.test(body);
  const formHit = /antispiderShowVerify|processVerifyPng|processVerify\.ac|name=["']ucode["']|id=["']ucode["']|id=["']ccc["']/.test(body);
  const htmlVerifyHit = isHtml && (phraseHit || formHit);
  const jsonHit = !!info && /verify|captcha|slider|risk|验证|人脸|滑块/i.test(errorText);
  // 注意：学习通的 403 HTML 不一定都是验证码页（如 /multimedia/log 越权会返回
  // “【9011】很抱歉，您没有权限访问这个页面！code=6”）。只有带验证特征或验证页地址时才按验证处理，
  // 其余 403 交给上层作为普通失败/兜底处理。
  const isVerify = jsonHit || (urlHit && (phraseHit || formHit || isHtml)) || ((status === 202 || status === 403) && htmlVerifyHit);
  if (!isVerify) return null;
  let base = 'https://mooc1-api.chaoxing.com';
  let parsedHost = '';
  try { const parsedUrl = new URL(currentUrl); base = parsedUrl.origin; parsedHost = parsedUrl.hostname; } catch { /* default */ }
  const fallbackVerifyUrl = `https://${parsedHost || 'mooc1.chaoxing.com'}/antispiderShowVerify.ac?app=1`;
  // 优先用响应里给出的验证页；否则使用当前站点绝对地址，避免把 /multimedia/log 自身当成验证页。
  const verifyUrl = String(info?.verify_path || info?.redirect_url || info?.url || (urlHit ? currentUrl : fallbackVerifyUrl));
  const unlockUrl = String(info?.unlock_form_path || `${base}/json/processVerify.ac`);
  const imageUrl = String(info?.verify_png_path || `${base}/processVerifyPng.ac`);
  const message = String(info?.error_description || info?.msg || '学习通要求完成安全验证，请在弹窗中完成验证');
  let kind = verificationKind(body, info);
  if (htmlVerifyHit && kind !== 'slider' && kind !== 'face') kind = 'captcha';
  return new VerificationRequiredError(message, { verifyUrl, unlockUrl, imageUrl, status, kind });
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  timeoutMs?: number;
  maxRedirects?: number;
  allowRedirect?: boolean;
  mobile?: boolean;
  /** true 强制允许重试；false 禁止重试；缺省仅 GET/HEAD 重试。 */
  retry?: boolean;
  /** 内部使用：允许返回验证码页面/响应而不抛出 VerificationRequiredError。 */
  allowVerification?: boolean;
  /** GET 缓存策略：default=按接口 TTL 读写缓存；bypass=完全绕过；refresh=绕过读取但成功后写入。 */
  cache?: 'default' | 'bypass' | 'refresh';
}

export interface ChaoxingResponse {
  status: number;
  finalUrl: string;
  text: string;
  headers: Headers;
}

function browserHeaders(url: string, opts: { mobile?: boolean; method?: string; headers?: Record<string, string> }): Record<string, string> {
  let target: URL;
  try { target = new URL(url); } catch { target = new URL('https://mooc1.chaoxing.com/'); }
  const mobile = Boolean(opts.mobile);
  const method = (opts.method || 'GET').toUpperCase();
  const explicit = opts.headers || {};
  const isApiHost = target.hostname === 'mooc1-api.chaoxing.com' || target.hostname === 'mobilelearn.chaoxing.com';
  // 学习通还有一批挂在 mooc1.chaoxing.com 下的 JSON/XHR 接口（视频进度、任务状态等）。
  // 它们必须使用 fetch/XHR 的 Sec-Fetch-Mode/Dest 与 Accept，不能用页面导航头，否则容易被风控拦截。
  const isXhrPath = target.hostname === 'mooc1.chaoxing.com' && /^\/(mooc-ans\/(multimedia|api|job|work|exam|mycourse\/studentstudyAjax)|ananas\/(status|job|api)|json\/|rest\/)/i.test(target.pathname);
  const isApi = isApiHost || isXhrPath;
  const isPassport = target.hostname === 'passport2.chaoxing.com';
  const isNavigation = !isApi && !isPassport && (method === 'GET' || method === 'HEAD');
  const referer = explicit.Referer || explicit.referer || '';
  const defaultReferer = isApi || target.hostname === 'mobilelearn.chaoxing.com'
    ? 'https://mooc1.chaoxing.com/'
    : `${target.origin}/`;
  const effectiveReferer = referer || defaultReferer;
  let refererUrl: URL | null = null;
  try { refererUrl = effectiveReferer ? new URL(effectiveReferer) : null; } catch { refererUrl = null; }
  const rootDomain = (host: string) => host.split('.').slice(-2).join('.');
  const fetchSite = refererUrl
    ? (refererUrl.hostname === target.hostname ? 'same-origin' : (rootDomain(refererUrl.hostname) === rootDomain(target.hostname) ? 'same-site' : 'cross-site'))
    : 'none';
  const defaultOrigin = isPassport ? target.origin : 'https://mooc1.chaoxing.com';
  const headers: Record<string, string> = {
    'User-Agent': mobile ? UA_MOBILE : UA_DESKTOP,
    Accept: isApi ? 'application/json, text/javascript, */*; q=0.01' : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Site': fetchSite,
    'Sec-Fetch-Mode': isNavigation ? 'navigate' : 'cors',
    'Sec-Fetch-Dest': isNavigation ? 'document' : 'empty',
    ...(isNavigation ? { 'Sec-Fetch-User': '?1' } : {}),
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': mobile ? '?1' : '?0',
    'sec-ch-ua-platform': mobile ? '"Android"' : '"Windows"',
    Referer: defaultReferer,
    ...(isXhrPath ? { 'X-Requested-With': 'XMLHttpRequest' } : {}),
    ...(method !== 'GET' && method !== 'HEAD' && !explicit.Origin ? { Origin: defaultOrigin } : {}),
    ...explicit,
  };
  return headers;
}

export class ChaoxingClient {
  jar: CookieJar;
  private lastRequestAt = 0;
  private minIntervalMs = 320;
  uid: string;
  displayName = '';
  /** Cookie 被学习通刷新时通知持有者持久化，避免扫码登录会话只停留在内存。 */
  onCookieChange?: (client: ChaoxingClient) => void;

  constructor(opts: { cookies?: string | Record<string, string>; jar?: CookieJar; minIntervalMs?: number; onCookieChange?: (client: ChaoxingClient) => void } = {}) {
    this.jar = opts.jar || new CookieJar(opts.cookies || '');
    this.uid = this.jar.get('_uid') || this.jar.get('UID') || '';
    this.minIntervalMs = opts.minIntervalMs ?? 700;
    this.onCookieChange = opts.onCookieChange;
  }

  private notifyCookieChange(changed: boolean): void {
    if (!changed) return;
    this.uid = this.jar.get('_uid') || this.jar.get('UID') || this.uid;
    try { this.onCookieChange?.(this); } catch { /* 持久化失败不阻塞请求 */ }
  }

  getCookieString(): string { return this.jar.header(); }
  isCookiePresent(): boolean { return this.jar.map.size > 0; }

  async request(url: string, opts: RequestOptions = {}): Promise<ChaoxingResponse> {
    const method = (opts.method || 'GET').toUpperCase();
    const cacheMode = opts.cache ?? 'default';
    // 只缓存真实客户端（minIntervalMs>0）的只读 GET；测试/验证流程（minIntervalMs=0）不缓存。
    const ttlMs = (cacheMode === 'default' || cacheMode === 'refresh') && method === 'GET' && this.minIntervalMs > 0 && !opts.body
      ? cacheTtlMsFor(url) : 0;
    const accountKey = this.jar.get('_uid') || this.jar.get('UID') || 'anon';
    const cacheKey = ttlMs > 0 ? buildCacheKey(method, url, accountKey) : '';
    if (cacheKey && cacheMode === 'default') {
      const cached = getCachedResponse(cacheKey);
      if (cached) return cached;
    }
    const maxAttempts = isRetryableMethod(opts.method, opts.retry) ? 3 : 1;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await this.requestOnce(url, opts);
        if (cacheKey) storeCachedResponse(cacheKey, ttlMs, response);
        return response;
      } catch (error) {
        lastError = error;
        if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
        const status = error instanceof ChaoxingError ? error.status : undefined;
        if (attempt >= maxAttempts || (status && status < 500 && status !== 429)) throw error;
        if (status === 429) this.minIntervalMs = Math.min(2000, Math.max(600, Math.round(this.minIntervalMs * 1.5)));
        await sleep(retryDelayMs(attempt, {
          status,
          retryAfterMs: error instanceof ChaoxingError ? error.retryAfterMs : undefined,
        }));
      }
    }
    throw lastError;
  }

  private async requestOnce(url: string, opts: RequestOptions): Promise<ChaoxingResponse> {
    let method = (opts.method || 'GET').toUpperCase();
    let currentUrl = url;
    let body = opts.body;
    const maxRedirects = opts.allowRedirect === false ? 0 : (opts.maxRedirects ?? 6);
    for (let redirect = 0; redirect <= maxRedirects; redirect++) {
      await paceRequest(this.minIntervalMs);
      this.lastRequestAt = Date.now();
      const headers: Record<string, string> = browserHeaders(currentUrl, { mobile: opts.mobile, method, headers: opts.headers });
      const cookie = this.jar.header();
      if (cookie && isTrustedCookieHost(currentUrl, url)) headers.Cookie = cookie;
      let res: Response;
      try {
        res = await fetch(currentUrl, {
          method,
          headers,
          body: method !== 'GET' && method !== 'HEAD' ? body : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
        });
      } catch (error) {
        throw new ChaoxingError(`请求学习通失败：${(error as Error).message}`, { code: 'network' });
      }
      // 只接收可信学习通域名的 Set-Cookie，避免跨域重定向目标污染全站 Cookie 罐。
      if (isTrustedCookieHost(currentUrl, url)) this.notifyCookieChange(this.jar.addFromResponse(res));
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        void res.body?.cancel();
        if (redirect === maxRedirects) {
          return { status: res.status, finalUrl: currentUrl, text: '', headers: res.headers };
        }
        const location = res.headers.get('location');
        if (!location) throw new ChaoxingError(`学习通返回了无 Location 的重定向（${res.status}）`, { status: res.status });
        currentUrl = new URL(location, currentUrl).toString();
        if ((res.status === 301 || res.status === 302) && method === 'POST') { method = 'GET'; body = undefined; }
        else if (res.status === 303) { method = 'GET'; body = undefined; }
        if (currentUrl.includes('passport2.chaoxing.com') && !url.includes('passport2')) {
          throw new AuthError('学习通登录已失效，请重新绑定账号');
        }
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        void res.body?.cancel();
        const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        noteRateLimit(res.status === 429 ? '学习通限流（429）' : '学习通暂时不可用（503）', { retryAfterMs });
        throw new ChaoxingError(res.status === 429 ? '学习通限流（429），稍后自动重试' : '学习通暂时不可用（503），稍后自动重试', {
          status: res.status, code: res.status === 429 ? 'rate_limited' : 'temporarily_unavailable', retryAfterMs,
        });
      }
      if (res.status >= 500) {
        void res.body?.cancel();
        throw new ChaoxingError(`学习通服务异常（HTTP ${res.status}）`, { status: res.status });
      }
      const text = await res.text();
      if (this.minIntervalMs > 320) this.minIntervalMs = Math.max(320, this.minIntervalMs - 20);
      if (!opts.allowVerification) {
        if (res.status === 403) {
          try {
            const plain = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
              .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const title = (text.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
            console.log(`[chaoxing-403] ${String(currentUrl).slice(0, 160)} title="${title.slice(0, 60)}" text="${plain.slice(0, 160)}"`);
          } catch { /* ignore logging error */ }
        }
        const verification = parseVerificationError(res.status, text, currentUrl);
        if (verification) {
          markVerifyCooldown();
          noteRateLimit(`触发验证码/风控（${verification.kind}）`);
          console.log(`[chaoxing-verify] status=${res.status} kind=${verification.kind} url=${String(currentUrl).slice(0, 200)} msg=${verification.message.slice(0, 80)}`);
          throw verification;
        }
      }
      return { status: res.status, finalUrl: currentUrl, text, headers: res.headers };
    }
    throw new ChaoxingError('重定向次数过多');
  }

  async login(username: string, password: string): Promise<void> {
    this.jar.clear();
    try { await this.request(LOGIN_PAGE_URL); } catch { /* 预取失败不阻塞登录 */ }
    const form = new URLSearchParams({
      uname: username,
      password: encryptPassword(password),
      fid: '-1',
      refer: 'https%3A%2F%2Fi.chaoxing.com',
      t: 'true',
      forbidotherlogin: '0',
      validate: '',
      doubleFactorLogin: '0',
      independentId: '0',
    });
    let res: ChaoxingResponse;
    try {
      res = await this.request('https://passport2.chaoxing.com/fanyalogin', {
        method: 'POST', body: form, retry: true,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
        allowRedirect: false, maxRedirects: 0,
      });
    } catch (error) {
      if (error instanceof AuthError) throw new AuthError('登录被重定向，可能需要验证码或二次验证，请改用 Cookie 方式');
      throw error;
    }
    let payload: any;
    try { payload = JSON.parse(res.text); }
    catch { throw new AuthError('登录接口返回非 JSON，可能触发了验证码或安全验证'); }
    const ok = payload?.status === true || payload?.status === 1 || payload?.status === 'true' || payload?.status === '1';
    if (!ok) {
      const msg = payload?.msg || payload?.msg2 || payload?.message || '账号或密码不正确';
      throw new AuthError(`学习通登录失败：${msg}`);
    }
    await this.establishSession();
  }

  /** 登录/扫码确认后补齐会话：访问主页、读取 _uid，必要时用课程接口探测。 */
  private async establishSession(): Promise<void> {
    try { await this.request('https://i.chaoxing.com/base', { mobile: false }); } catch { /* cookie 可能已足够 */ }
    this.uid = this.jar.get('_uid') || this.jar.get('UID') || '';
    if (!this.uid) {
      // 有些登录分支只在后续课程接口才种下 _uid
      const probe = await this.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { allowRedirect: false });
      this.uid = this.jar.get('_uid') || this.jar.get('UID') || '';
      if (!this.uid && probe.status !== 200) throw new AuthError('登录成功但未获取到会话 Cookie，请重试');
    }
  }

  /** 获取学习通扫码登录二维码（uuid / enc 与 PNG data URL），使用独立 Cookie 会话。 */
  async createQrCode(): Promise<{ uuid: string; enc: string; image: string }> {
    this.jar.clear();
    const page = await this.request(LOGIN_PAGE_URL);
    const html = page.text;
    const pick = (id: string): string => {
      const after = new RegExp(`id=["']${id}["'][^>]*value=["']([^"']+)["']`, 'i').exec(html)?.[1];
      const before = new RegExp(`value=["']([^"']+)["'][^>]*id=["']${id}["']`, 'i').exec(html)?.[1];
      return after || before || '';
    };
    const uuid = pick('uuid');
    const enc = pick('enc');
    if (!uuid || !enc) throw new ChaoxingError('未能从学习通登录页解析扫码参数');
    const qr = await this.fetchBinary(`https://passport2.chaoxing.com/createqr?uuid=${encodeURIComponent(uuid)}&fid=-1`);
    // 学习通返回的 Content-Type 是 image/jpeg，实际字节是 PNG，这里按文件头纠正
    const contentType = qr.buffer.subarray(0, 4).toString('hex').toLowerCase().startsWith('89504e47') ? 'image/png' : qr.contentType;
    return { uuid, enc, image: `data:${contentType};base64,${qr.buffer.toString('base64')}` };
  }

  /** 轮询扫码状态：status=true 即已确认登录；type 4=已扫码待确认、2=失效、6=取消、7=异常。 */
  async pollQrCodeStatus(uuid: string, enc: string): Promise<any> {
    const form = new URLSearchParams({ enc, uuid, doubleFactorLogin: '0', forbidotherlogin: '0' });
    const res = await this.request('https://passport2.chaoxing.com/getauthstatus/v2', {
      method: 'POST', body: form, retry: true,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: LOGIN_PAGE_URL,
      },
      allowRedirect: false,
    });
    try { return JSON.parse(res.text); }
    catch { throw new ChaoxingError('扫码状态接口返回异常', { status: res.status }); }
  }

  /** 扫码确认后建立会话并读取 uid。 */
  async completeQrLogin(): Promise<void> {
    await this.establishSession();
  }

  async validateSession(): Promise<boolean> {
    try {
      // 会话校验必须读实时状态，不能被课程列表缓存影响（否则已失效会话会被缓存掩盖）。
      const res = await this.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { allowRedirect: false, cache: 'bypass' });
      if (res.status === 401) return false;
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location') || '';
        if (/passport2\.chaoxing\.com/.test(location)) return false;
        throw new ChaoxingError(`会话校验被重定向（HTTP ${res.status}）`, { status: res.status });
      }
      if (res.status !== 200) throw new ChaoxingError(`会话校验接口异常（HTTP ${res.status}）`, { status: res.status });
      const text = String(res.text || '');
      // 200 登录页或明确的未登录提示才是会话失效；不能仅因课程列表为空/结构变化就判定失效。
      if (/passport2\.chaoxing\.com|请登录|登录超时|重新登录/.test(text)) return false;
      if (text.includes('channelList') || text.includes('"course"')) return true;
      return true;
    } catch (error) {
      if (error instanceof AuthError) return false;
      // 网络超时、429、5xx、非登录跳转等错误向上抛出，交给调用方重试/提示，不能伪装成 Cookie 失效。
      throw error;
    }
  }

  async fetchCourses(): Promise<ParsedCourse[]> {
    const res = await this.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { allowRedirect: false });
    if (res.status === 401) throw new AuthError('学习通登录已失效，请重新登录');
    // 403/非 passport 的 3xx/4xx 可能是反爬、网关或接口变更，不应把用户踢回登录页。
    if (res.status >= 300) throw new ChaoxingError(`课程列表接口异常（HTTP ${res.status}）`, { status: res.status });
    let json: any;
    try { json = JSON.parse(res.text); } catch { throw new ChaoxingError('课程列表接口返回格式异常'); }
    const courses = parseCourseList(json);
    if (courses.length === 0) {
      // 兜底：会话可能仍有效但 JSON 结构变化
      const retry = await this.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { cache: 'bypass' });
      const retryCourses = (() => { try { return parseCourseList(JSON.parse(retry.text)); } catch { return []; } })();
      if (retryCourses.length === 0) {
        const ok = await this.validateSession();
        if (!ok) throw new AuthError('学习通登录已失效，请重新登录');
      }
      return retryCourses;
    }
    return courses;
  }

  async openCourse(course: ParsedCourse): Promise<{ finalUrl: string; enc: string; openc: string; cpi: string }> {
    const url = `https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=${encodeURIComponent(course.courseId)}&clazzid=${encodeURIComponent(course.classId)}&vc=1&cpi=${encodeURIComponent(course.cpi || '0')}`;
    const res = await this.request(url);
    const enc = res.text.match(/enc\s*:\s*['"]([0-9a-f]{16,})['"]/i)?.[1] || res.text.match(/[?&]enc=([0-9a-f]{16,})/i)?.[1] || '';
    const openc = res.text.match(/openc\s*:\s*['"]([0-9a-f]{16,})['"]/i)?.[1] || res.text.match(/[?&]openc=([0-9a-f]{16,})/i)?.[1] || '';
    const cpi = res.text.match(/cpi\s*:\s*['"](\d+)['"]/i)?.[1] || res.text.match(/[?&]cpi=(\d+)/i)?.[1] || course.cpi;
    return { finalUrl: res.finalUrl, enc, openc, cpi };
  }

  async fetchCoursePoints(course: ParsedCourse, opts: { fresh?: boolean } = {}) {
    const url = `https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=${encodeURIComponent(course.courseId)}&clazzid=${encodeURIComponent(course.classId)}&cpi=${encodeURIComponent(course.cpi || '0')}&ut=s`;
    // 章节完成确认必须读实时数据；同步/展示可以使用短 TTL 缓存。
    const res = await this.request(url, opts.fresh ? { cache: 'bypass' } : {});
    if (res.text.includes('passport2.chaoxing.com')) throw new AuthError('学习通登录已失效，请重新登录');
    return parseCoursePoints(res.text);
  }

  async fetchChapterJobs(course: ParsedCourse, knowledgeId: string): Promise<{ jobs: ChapterJob[]; defaults: Record<string, any>; notOpen: boolean; emptyPage: boolean }> {
    const allJobs: ChapterJob[] = [];
    let defaults: Record<string, any> = {};
    for (const num of ['0', '1', '2', '3']) {
      const url = `https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?clazzid=${encodeURIComponent(course.classId)}&courseid=${encodeURIComponent(course.courseId)}&knowledgeid=${encodeURIComponent(knowledgeId)}&ut=s&cpi=${encodeURIComponent(course.cpi || '0')}&v=2025-0424-1038-3&mooc2=1&num=${num}`;
      const res = await this.request(url);
      const parsed = parseChapterCards(res.text);
      if (parsed.notOpen) return { ...parsed, jobs: [] };
      if (parsed.jobs.length === 0 && num === '0' && parsed.emptyPage) return { jobs: [], defaults: {}, notOpen: false, emptyPage: true };
      defaults = { ...defaults, ...parsed.defaults };
      const seen = new Set(allJobs.map((j) => `${j.type}:${j.jobid}`));
      for (const job of parsed.jobs) {
        const key = `${job.type}:${job.jobid}`;
        if (!seen.has(key)) { seen.add(key); allJobs.push(job); }
      }
    }
    return { jobs: allJobs, defaults, notOpen: false, emptyPage: false };
  }

  async fetchWorkAndExam(): Promise<ParsedMobileTask[]> {
    const worksRes = await this.request(`${MOBILE_API}/work/stu-work`);
    const examsRes = await this.request(`${MOBILE_API}/exam-ans/exam/phone/examcode`);
    return [...parseWorkList(worksRes.text), ...parseExamList(examsRes.text)];
  }

  async fetchDetailDeadline(detailUrl: string): Promise<{
    startAt: string | null; deadline: string | null; score: number | null; completedAt: string | null; title?: string; rawText?: string;
  }> {
    const res = await this.request(detailUrl);
    const dates = extractDeadlineFromHtml(res.text);
    const result = parseTaskResultFromHtml(res.text);
    return { ...dates, ...result, rawText: cleanText(res.text).slice(0, 2000) };
  }

  /** 读取学习通课程“进度统计”里的我的排名与详细指标。 */
  async fetchCourseRanking(course: ParsedCourse): Promise<CourseRanking | null> {
    const mainUrl = `https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=${encodeURIComponent(course.courseId)}&clazzid=${encodeURIComponent(course.classId)}&vc=1&cpi=${encodeURIComponent(course.cpi || '0')}`;
    const main = await this.request(mainUrl);
    const $ = cheerio.load(main.text);
    let statHref = '';
    $('a').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (!statHref && (/^统计$/.test(cleanText($(el).text())) || href.includes('statistics-std'))) statHref = href;
    });
    if (!statHref) statHref = $('[href*="statistics-std"]').first().attr('href') || '';
    if (!statHref) return null;
    let statUrl: string;
    try { statUrl = new URL(statHref.startsWith('//') ? `https:${statHref}` : statHref, main.finalUrl || 'https://mooc1.chaoxing.com').toString(); }
    catch { return null; }
    const stats = await this.request(statUrl, { headers: { Referer: main.finalUrl } });
    const ctx = parseCourseRankingContext(stats.text, statUrl);
    if (!ctx) return null;
    const dataUrl = new URL(ctx.action);
    for (const [key, value] of Object.entries(ctx.params)) dataUrl.searchParams.set(key, value);
    dataUrl.searchParams.set('rank', '0');
    dataUrl.searchParams.set('pageSize', '30');
    dataUrl.searchParams.set('pageNum', '1');
    const dataRes = await this.request(dataUrl.toString(), {
      headers: { Referer: statUrl, 'X-Requested-With': 'XMLHttpRequest' },
    });
    return parseCourseRankingResult(dataRes.text, ctx.totalStudents);
  }

  async fetchTimetable(): Promise<{ termStart: string | null; currentWeek: number; maxWeek: number; lessons: TimetableLesson[] }> {
    const base = 'https://kb.chaoxing.com/curriculum/getMyLessons';
    const seedRes = await this.request(base);
    let seed: any;
    try { seed = JSON.parse(seedRes.text); } catch { throw new ChaoxingError('课表接口返回格式异常'); }
    if (seed?.result !== 1 && String(seed?.result) !== '1') throw new ChaoxingError(`课表接口返回失败：${seed?.msg || '未知错误'}`);
    const cur = seed?.data?.curriculum || {};
    const maxWeek = Math.min(60, Number(cur.maxWeek) || 25);
    const currentWeek = Number(cur.currentWeek) || 1;
    const all: TimetableLesson[] = [];
    const seedParsed = parseCurriculum(seed, null);
    all.push(...seedParsed.lessons);
    for (let week = 1; week <= maxWeek; week++) {
      const url = `${base}?week=${week}&curTime=${Date.now()}`;
      const res = await this.request(url);
      try {
        const json = JSON.parse(res.text);
        if (json?.result === 1 || String(json?.result) === '1') all.push(...parseCurriculum(json, week).lessons);
      } catch { /* 单周失败不影响其他周 */ }
    }
    const termStartMs = Number(cur.firstWeekDate || cur.firstWeekDateReal || 0);
    return {
      termStart: termStartMs > 0 ? new Date(termStartMs).toISOString() : null,
      currentWeek, maxWeek,
      lessons: mergeTimetable(all),
    };
  }

  async fetchActivities(course: ParsedCourse): Promise<Array<{ id: string; title: string; type: string; status: number; startAt: number; endAt: number; raw: any }>> {
    const url = `https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist?fid=0&courseId=${encodeURIComponent(course.courseId)}&classId=${encodeURIComponent(course.classId)}&showNotStartedActive=0&_=${Date.now()}`;
    const res = await this.request(url, { mobile: true });
    try { return parseActiveList(JSON.parse(res.text)); } catch { return []; }
  }

  /** 返回当前用户近期可见的通知列表（页面结构变动时返回空，不影响其他同步）。 */
  async fetchNotices(course: ParsedCourse): Promise<Array<{ id: string; title: string; url: string; publishedAt: string | null }>> {
    const opened = await this.openCourse(course);
    const q = new URLSearchParams({
      courseId: course.courseId, classId: course.classId, ut: 's',
      enc: opened.enc || course.enc || '', cpi: opened.cpi || course.cpi || '', openc: opened.openc || '',
    });
    const res = await this.request(`${WEB_API}/mooc-ans/schoolCourseInfo/getNotifyList?${q.toString()}`, {
      headers: { Referer: opened.finalUrl, 'X-Requested-With': 'XMLHttpRequest' },
    });
    const out: Array<{ id: string; title: string; url: string; publishedAt: string | null }> = [];
    const seen = new Set<string>();
    const re = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]{2,160}?)<\/a>/gi;
    for (const m of res.text.matchAll(re)) {
      const title = cleanText(m[2]);
      const href = m[1];
      if (!title || title.length < 3 || /查看|更多|返回|登录/.test(title)) continue;
      if (!/notify|detail|info|view/i.test(href)) continue;
      const url = new URL(href, `${WEB_API}/`).toString();
      const key = `${title}:${url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: crypto.createHash('sha1').update(key).digest('hex').slice(0, 16), title, url, publishedAt: null });
    }
    return out.slice(0, 30);
  }

  /** 下载题目图片等二进制资源，沿用当前登录 Cookie，返回 data URL 可直接交给多模态模型。 */
  async fetchBinary(url: string, referer = 'https://mooc1.chaoxing.com/'): Promise<{ buffer: Buffer; contentType: string }> {
    let currentUrl = url;
    for (let redirect = 0; redirect <= 4; redirect++) {
      await paceRequest(this.minIntervalMs);
      this.lastRequestAt = Date.now();
      const headers: Record<string, string> = {
        'User-Agent': UA_DESKTOP,
        Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: referer,
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Dest': 'image',
        'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      };
      const cookie = this.jar.header();
      if (cookie && isTrustedCookieHost(currentUrl, url)) headers.Cookie = cookie;
      let res: Response;
      try {
        res = await fetch(currentUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(25_000) });
      } catch (error) {
        throw new ChaoxingError(`图片下载失败：${(error as Error).message}`, { code: 'network' });
      }
      if (isTrustedCookieHost(currentUrl, url)) this.notifyCookieChange(this.jar.addFromResponse(res));
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        void res.body?.cancel();
        const location = res.headers.get('location');
        if (!location) throw new ChaoxingError('图片重定向缺少地址', { status: res.status });
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      if (!res.ok) {
        void res.body?.cancel();
        throw new ChaoxingError(`图片下载失败（HTTP ${res.status}）`, { status: res.status });
      }
      const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const maxBytes = 8 * 1024 * 1024;
      const length = Number(res.headers.get('content-length') || 0);
      if (length > maxBytes) {
        void res.body?.cancel();
        throw new ChaoxingError('题目图片超过 8MB 限制');
      }
      let buffer: Buffer;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel();
            throw new ChaoxingError('题目图片超过 8MB 限制');
          }
          chunks.push(value);
        }
        buffer = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
      } else {
        buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.length > maxBytes) throw new ChaoxingError('题目图片超过 8MB 限制');
      }
      const sniffed = buffer.subarray(0, 12).toString('hex').toLowerCase();
      let effective = /^image\//i.test(contentType) ? contentType : '';
      if (!effective) {
        if (sniffed.startsWith('89504e47')) effective = 'image/png';
        else if (sniffed.startsWith('ffd8ff')) effective = 'image/jpeg';
        else if (sniffed.startsWith('47494638')) effective = 'image/gif';
        else if (sniffed.startsWith('52494646') && buffer.subarray(8, 12).toString('ascii') === 'WEBP') effective = 'image/webp';
        else if (sniffed.startsWith('424d')) effective = 'image/bmp';
      }
      if (!effective) throw new ChaoxingError('资源不是图片类型');
      return { buffer, contentType: effective };
    }
    throw new ChaoxingError('图片重定向次数过多');
  }
}

export { UA_DESKTOP, UA_MOBILE };
