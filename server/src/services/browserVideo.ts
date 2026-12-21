import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BROWSER_FINGERPRINT_SCRIPT } from './browserFingerprint.ts';
import { VerificationRequiredError, verificationKind } from '../chaoxing/client.ts';
import {
  VIDEO_PAGE_STATE_EXPRESSION,
  VIDEO_PLAYBACK_SHIELD_SCRIPT,
  VIDEO_QUIZ_CONTINUE_EXPRESSION,
  buildVideoFrameReporterScript,
  buildVideoTopBusScript,
  buildVideoQuizApplyExpression,
  type VideoPageState,
  type VideoQuiz,
} from './videoPageRuntime.ts';

/**
 * 视频任务「浏览器真实播放」。
 *
 * 学习通视频进度上报接口对直接 HTTP 上报会返回 403（无权限），但页面自带的
 * videojs 播放器在真实播放时发出的上报（带完整 Referer/Cookie/参数）是正常的。
 * 这里用本机 Edge/Chrome 无头模式打开章节页，注入已绑定账号的 Cookie，找到目标
 * 视频 iframe，调用 video.play() 让播放器自己完成进度上报，直到响应 isPassed:true。
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface BrowserVideoOptions {
  cookies: Record<string, string>;
  course: { sourceId: string; classId: string; cpi: string };
  knowledgeId: string;
  objectId: string;
  /** 播放倍速（默认 1，真实播放）。 */
  speed?: number;
  maxWaitMs?: number;
  onProgress?: (percent: number, info: { currentTime: number; duration: number }) => void;
  onLog?: (line: string) => void;
  /** 页面出现视频弹题时回调；返回字母/真假答案；null 表示转人工，不盲选。 */
  onVideoQuiz?: (quiz: VideoQuiz) => Promise<string | null>;
  signal?: AbortSignal;
}

export interface BrowserVideoResult {
  passed: boolean;
  duration: number;
  playedTo: number;
  message: string;
  cancelled?: boolean;
  manual?: boolean;
  verification?: { verifyUrl: string; message: string; kind?: string };
}

/** 按环境变量与常见安装路径查找本机 Chromium 系浏览器（Edge / Chrome）。 */
export function findBrowserExecutable(): string | null {
  const candidates: string[] = [];
  for (const env of [process.env.STUDY_BROWSER_PATH, process.env.BROWSER_PATH, process.env.CHROME_PATH]) {
    if (env) candidates.push(env);
  }
  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
    );
    if (local) {
      candidates.push(
        path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
    );
  }
  for (const candidate of candidates) {
    try { if (candidate && fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return null;
}

export interface CdpClientOptions {
  onEvent: (msg: any) => void;
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  ready: Promise<void>;
  private onEventHandler: (msg: any) => void;

  constructor(url: string, opts: CdpClientOptions) {
    this.onEventHandler = opts.onEvent;
    this.ws = new WebSocket(url);
    this.ready = new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('浏览器调试连接失败')));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg: any;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP 调用失败'));
        else p.resolve(msg.result);
      } else {
        this.onEventHandler(msg);
      }
    });
    this.ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('浏览器连接已关闭'));
      this.pending.clear();
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
  }
}

function cardsUrl(course: BrowserVideoOptions['course'], knowledgeId: string, num: string): string {
  return 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?'
    + `clazzid=${encodeURIComponent(course.classId)}&courseid=${encodeURIComponent(course.sourceId)}`
    + `&knowledgeid=${encodeURIComponent(knowledgeId)}&ut=s&cpi=${encodeURIComponent(course.cpi)}`
    + `&v=2025-0424-1038-3&mooc2=1&num=${num}`;
}

interface VideoState {
  cur: number;
  dur: number;
  paused: boolean;
  ended: boolean;
  rate: number;
  err: string;
}

const VERIFY_URL_RE = /antispiderShowVerify|processVerify|verifyCode|captcha|\/verify\b/i;

function buildPageVerification(reason: string, fallbackUrl?: string): VerificationRequiredError {
  const extracted = /(https?:\/\/[^\s'"<>]+)/i.exec(reason)?.[1] || '';
  const verifyUrl = VERIFY_URL_RE.test(extracted) ? extracted
    : (fallbackUrl && VERIFY_URL_RE.test(fallbackUrl) ? fallbackUrl : 'https://mooc1.chaoxing.com/antispiderShowVerify.ac?app=1');
  const message = '学习通要求完成安全验证，请在弹窗中完成验证';
  return new VerificationRequiredError(message, { verifyUrl, kind: verificationKind(`${reason} ${verifyUrl}`, {}) });
}

export async function playVideoInBrowser(opts: BrowserVideoOptions): Promise<BrowserVideoResult> {
  if (opts.signal?.aborted) return { passed: false, duration: 0, playedTo: 0, message: '视频任务已取消', cancelled: true };
  const exe = findBrowserExecutable();
  if (!exe) throw new Error('未找到可用的浏览器（Edge/Chrome），无法真实播放视频；请安装浏览器或设置 STUDY_BROWSER_PATH');
  const speed = Math.max(0.5, Math.min(4, opts.speed && Number.isFinite(opts.speed) ? opts.speed : 1));
  const log = (line: string) => opts.onLog?.(line);
  log(`启动浏览器真实播放（${path.basename(exe)}，${speed}x）：${opts.objectId}`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'study-video-'));
  let child: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  let sessionId = '';

  try {
    child = spawn(exe, [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-allow-origins=*',
      '--mute-audio',
      '--window-size=1280,900',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });

    // 等待 DevTools 端口文件并连接。
    let wsUrl = '';
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    for (let i = 0; i < 150; i++) {
      if (opts.signal?.aborted) throw new Error('视频任务已取消');
      if (fs.existsSync(portFile)) {
        const [port] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (port) {
          try {
            const ver = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()) as { webSocketDebuggerUrl?: string };
            if (ver?.webSocketDebuggerUrl) { wsUrl = ver.webSocketDebuggerUrl; break; }
          } catch { /* retry */ }
        }
      }
      if (child.exitCode !== null) throw new Error(`浏览器启动失败（退出码 ${child.exitCode}）`);
      await sleep(200);
    }
    if (!wsUrl) throw new Error('浏览器启动超时，未能连接调试端口');

    const contexts = new Map<number, any>();
    const reqUrls = new Map<string, string>();
    const logRequestIds = new Set<string>();
    const passedFlag = { value: false };
    const lastReport = { body: '', status: 0 };
    const reportErrors: string[] = [];

    cdp = new CdpClient(wsUrl, {
      onEvent: (msg: any) => {
        if (!sessionId || msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.executionContextCreated') {
          contexts.set(msg.params.context.id, msg.params.context);
        } else if (msg.method === 'Runtime.executionContextDestroyed') {
          contexts.delete(msg.params.executionContextId);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          contexts.clear();
        } else if (msg.method === 'Network.requestWillBeSent') {
          reqUrls.set(msg.params.requestId, String(msg.params.request?.url || ''));
        } else if (msg.method === 'Network.responseReceived') {
          const url = reqUrls.get(msg.params.requestId) || String(msg.params.response?.url || '');
          if (url.includes('/multimedia/log/')) {
            lastReport.status = Number(msg.params.response?.status || 0);
            if (lastReport.status === 200) logRequestIds.add(msg.params.requestId);
            else reportErrors.push(`上报 HTTP ${lastReport.status}`);
          }
        } else if (msg.method === 'Network.loadingFinished' && logRequestIds.has(msg.params.requestId)) {
          const requestId = msg.params.requestId;
          logRequestIds.delete(requestId);
          void cdp!.send('Network.getResponseBody', { requestId }, sessionId).then((res: any) => {
            const body = String(res?.body || '');
            if (body) lastReport.body = body.slice(0, 200);
            try {
              const json = JSON.parse(body);
              if (json?.isPassed === true || json?.pass === true) passedFlag.value = true;
            } catch { /* ignore non-json body */ }
          }).catch(() => { /* response body unavailable */ });
        }
      },
    });
    await cdp.ready;
    const conn = cdp;

    const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
    const attached = await conn.send('Target.attachToTarget', { targetId, flatten: true });
    sessionId = String(attached.sessionId || '');
    if (!sessionId) throw new Error('无法附加到浏览器页面');

    await conn.send('Page.enable', {}, sessionId);
    await conn.send('Runtime.enable', {}, sessionId);
    await conn.send('Network.enable', {}, sessionId);
    // 每个新文档在页面脚本之前装好后台可见性保护和顶层 iframe 状态总线。
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_FINGERPRINT_SCRIPT }, sessionId);
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: VIDEO_PLAYBACK_SHIELD_SCRIPT }, sessionId);
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: buildVideoTopBusScript(opts.objectId) }, sessionId);
    await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: buildVideoFrameReporterScript(opts.objectId) }, sessionId);

    const cookieList = Object.entries(opts.cookies)
      .filter(([, value]) => value != null && value !== '')
      .map(([name, value]) => ({ name, value, domain: '.chaoxing.com', path: '/', secure: true }));
    await conn.send('Network.setCookies', { cookies: cookieList }, sessionId);

    const evaluate = async (expression: string, contextId?: number): Promise<any> => {
      const params: Record<string, unknown> = { expression, returnByValue: true };
      if (contextId !== undefined) params.contextId = contextId;
      const res = await conn.send('Runtime.evaluate', params, sessionId);
      if (res?.exceptionDetails) return null;
      return res?.result?.value;
    };

    const readVideoPageState = async (videoContextId: number): Promise<VideoPageState | null> => {
      const candidates: Array<number | undefined> = [videoContextId, undefined];
      let merged: VideoPageState | null = null;
      for (const contextId of candidates) {
        const raw = await evaluate(VIDEO_PAGE_STATE_EXPRESSION, contextId).catch(() => null);
        if (!raw) continue;
        let parsed: any = raw;
        try { parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { continue; }
        if (!parsed || typeof parsed !== 'object') continue;
        const state: VideoPageState = {
          quiz: parsed.quiz || null,
          annotation: Boolean(parsed.annotation),
          antispider: parsed.antispider || { blocked: false },
          contextId,
        };
        if (!merged) merged = state;
        else {
          if (!merged.quiz && state.quiz) { merged.quiz = state.quiz; merged.contextId = contextId; }
          merged.annotation = merged.annotation || state.annotation;
          if (!merged.antispider.blocked && state.antispider.blocked) merged.antispider = state.antispider;
        }
      }
      // 跨 iframe 的状态由注入 reporter 通过 postMessage 汇总到顶层总线；只采信当前页面初始化后的新事件。
      const busRaw = await evaluate(`JSON.stringify(window.__studyVideoBus || null)`, undefined).catch(() => null);
      if (busRaw) {
        try {
          const bus = JSON.parse(String(busRaw));
          const cutoff = Date.now() - 15 * 60 * 1000;
          for (const entry of Object.values<any>(bus?.frames || {})) {
            if (!entry || Number(entry.at || 0) < cutoff) continue;
            const state = entry.state || {};
            if (!merged) merged = { quiz: null, annotation: false, antispider: { blocked: false } };
            if (!merged.quiz && state.quiz) {
              merged.quiz = { ...state.quiz, source: 'frame' };
              merged.contextId = undefined;
            }
            merged.annotation = merged.annotation || Boolean(state.annotation);
            if (!merged.antispider.blocked && state.antispider?.blocked) merged.antispider = state.antispider;
          }
        } catch { /* ignore malformed bus */ }
      }
      return merged;
    };

    // 1) 依次打开章节卡片分页，找到 data.objectid 匹配的目标视频 iframe。
    let foundPage = false;
    let lastPageState: any = null;
    for (const num of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      if (opts.signal?.aborted) throw new Error('视频任务已取消');
      await conn.send('Page.navigate', { url: cardsUrl(opts.course, opts.knowledgeId, num) }, sessionId);
      await sleep(2500);
      for (let attempt = 0; attempt < 12; attempt++) {
        if (opts.signal?.aborted) throw new Error('视频任务已取消');
        const raw = await evaluate(`(() => {
          const iframes = [...document.querySelectorAll('iframe')];
          const target = iframes.find((f) => {
            try { const d = JSON.parse(f.getAttribute('data') || '{}'); return d.objectid === ${JSON.stringify(opts.objectId)}; } catch { return false; }
          });
          return JSON.stringify({
            found: Boolean(target), url: location.href, title: document.title,
            total: iframes.length, ready: document.readyState,
            bodyLen: document.body ? document.body.innerText.length : 0,
          });
        })()`, undefined).catch(() => null);
        if (raw) {
          try { lastPageState = JSON.parse(String(raw)); } catch { /* ignore */ }
        }
        if (lastPageState?.found) { foundPage = true; break; }
        if (lastPageState && /passport2\.chaoxing\.com/.test(String(lastPageState.url || ''))) {
          throw new Error('学习通登录已失效（页面被重定向到登录页），请重新扫码或登录');
        }
        if (lastPageState && VERIFY_URL_RE.test(String(lastPageState.url || ''))) {
          throw buildPageVerification(lastPageState.url);
        }
        await sleep(1000);
      }
      if (foundPage) break;
    }
    if (!foundPage) {
      throw new Error(`章节页中未找到该视频任务点（objectid=${opts.objectId}，页面状态 ${JSON.stringify(lastPageState)}）`);
    }

    // 2) 等待视频 iframe 的 JS 上下文出现，并确认它就是要播放的视频。
    let videoCtxId: number | null = null;
    for (let attempt = 0; attempt < 40 && videoCtxId === null; attempt++) {
      if (opts.signal?.aborted) throw new Error('视频任务已取消');
      for (const ctx of [...contexts.values()]) {
        try {
          const raw = await conn.send('Runtime.evaluate', {
            expression: `(() => {
              const v = document.querySelector('video');
              if (!v) return '';
              return JSON.stringify({
                oid: String(window.videoObjectId || ''),
                src: String(v.src || v.currentSrc || ''),
                dur: Number.isFinite(v.duration) ? v.duration : 0,
              });
            })()`,
            returnByValue: true,
            contextId: ctx.id,
          }, sessionId);
          const value = raw?.result?.value;
          if (!value) continue;
          const info = JSON.parse(String(value));
          if (info.oid === opts.objectId || String(info.src).includes(opts.objectId)) {
            videoCtxId = ctx.id;
            break;
          }
        } catch { /* context may have been destroyed */ }
      }
      if (videoCtxId === null) await sleep(750);
    }
    if (videoCtxId === null) throw new Error('未找到视频播放器页面（视频可能未加载或章节未开放）');

    // 3) 触发真实播放（静音以允许无手势自动播放）。
    const playInfoRaw = await evaluate(`(() => {
      const v = document.querySelector('video');
      if (!v) return JSON.stringify({ ok: false });
      v.muted = true;
      try { v.playbackRate = ${speed}; } catch (e) { /* ignore */ }
      let playError = '';
      try {
        const p = v.play();
        if (p && typeof p.catch === 'function') p.catch((e) => { window.__studyVideoPlayError = String(e && e.message || e); });
      } catch (e) { playError = String(e); }
      return JSON.stringify({
        ok: true,
        playError,
        rate: v.playbackRate,
        dur: Number.isFinite(v.duration) ? v.duration : 0,
      });
    })()`, videoCtxId);
    const playInfo = playInfoRaw ? JSON.parse(String(playInfoRaw)) : null;
    if (!playInfo?.ok) throw new Error('页面中未找到 video 元素');

    // 4) 监控播放直到上报响应 isPassed:true 或超时/结束。
    let duration = Number(playInfo.dur) || 0;
    let currentTime = 0;
    let maxCurrent = 0;
    let lastAdvanceAt = Date.now();
    const startAt = Date.now();
    let timedOut = false;
    let stalled = false;
    let lastPausedResumeAt = 0;
    let lastReportedPercent = -1;
    let endedAt = 0;
    let handlingQuiz = false;
    let lastAnnotationAt = 0;

    while (!passedFlag.value) {
      if (opts.signal?.aborted) throw new Error('视频任务已取消');
      const pageState = await readVideoPageState(videoCtxId).catch(() => null);
      if (pageState?.antispider?.blocked) {
        throw buildPageVerification(pageState.antispider.reason || '');
      }
      if (pageState?.annotation && Date.now() - lastAnnotationAt > 1500) {
        lastAnnotationAt = Date.now();
        await evaluate(VIDEO_QUIZ_CONTINUE_EXPRESSION, pageState.contextId ?? videoCtxId).catch(() => null);
      }
      if (pageState?.quiz && !handlingQuiz) {
        handlingQuiz = true;
        const quiz = pageState.quiz;
        log(`视频弹题出现：${quiz.stem.slice(0, 80)}（${quiz.options.length} 个选项）`);
        let answer: string | null = null;
        try { answer = opts.onVideoQuiz ? await opts.onVideoQuiz(quiz) : null; } catch { answer = null; }
        if (!answer) {
          return {
            passed: false, manual: true, duration, playedTo: currentTime,
            message: `视频中途弹题需要人工处理（未能自动作答）：${quiz.stem.slice(0, 100)}`,
          };
        }
        const applyRaw = await evaluate(buildVideoQuizApplyExpression(answer), pageState.contextId ?? videoCtxId).catch(() => null);
        let applied: any = null;
        try { applied = typeof applyRaw === 'string' ? JSON.parse(applyRaw) : applyRaw; } catch { /* ignore */ }
        log(`视频弹题回填：${applied?.ok ? `已提交 ${String(answer)}` : (applied?.message || '回填失败')}`);
        await sleep(1200);
        await evaluate(VIDEO_QUIZ_CONTINUE_EXPRESSION, pageState.contextId ?? videoCtxId).catch(() => null);
        await sleep(800);
        const after = await readVideoPageState(videoCtxId).catch(() => null);
        if (after?.quiz) {
          return {
            passed: false, manual: true, duration, playedTo: currentTime,
            message: `视频弹题未能确认通过，已转人工：${quiz.stem.slice(0, 100)}`,
          };
        }
        handlingQuiz = false;
        continue;
      }
      const raw = await evaluate(`(() => {
        const v = document.querySelector('video');
        if (!v) return '';
        return JSON.stringify({
          cur: Number(v.currentTime) || 0,
          dur: Number.isFinite(v.duration) ? v.duration : 0,
          paused: v.paused,
          ended: v.ended,
          rate: v.playbackRate,
          err: v.error ? (v.error.code + ':' + v.error.message) : '',
        });
      })()`, videoCtxId).catch(() => null);

      let st: VideoState | null = null;
      if (raw) { try { st = JSON.parse(String(raw)); } catch { /* ignore */ } }

      if (st) {
        if (st.dur > 0 && st.dur !== duration) duration = st.dur;
        currentTime = st.cur;
        if (st.cur > maxCurrent + 0.25) { maxCurrent = st.cur; lastAdvanceAt = Date.now(); }
        if (duration > 0) {
          const percent = Math.min(100, Math.floor((st.cur / duration) * 100));
          if (percent !== lastReportedPercent) {
            lastReportedPercent = percent;
            opts.onProgress?.(Math.min(100, (st.cur / duration) * 100), { currentTime: st.cur, duration });
          }
        }
        if (st.err) reportErrors.push(`video error ${st.err}`);

        if (!st.paused) {
          // 播放器/暂停状态正常，无需操作；若倍速被还原则补设一次。
          if (Math.abs(st.rate - speed) > 0.01 && speed !== 1) {
            await evaluate(`(() => { const v = document.querySelector('video'); if (v) { try { v.playbackRate = ${speed}; } catch {} } return 1; })()`, videoCtxId).catch(() => null);
          }
        } else if (!st.ended && Date.now() - lastPausedResumeAt > 5000) {
          lastPausedResumeAt = Date.now();
          await evaluate(`(() => { const v = document.querySelector('video'); if (v) { v.muted = true; try { v.play().catch(() => {}); } catch {} } return 1; })()`, videoCtxId).catch(() => null);
        }

        if (st.ended) {
          if (!endedAt) endedAt = Date.now();
          if (Date.now() - endedAt > 15000) break; // 已播完，再等上报结果
        }
      }

      const now = Date.now();
      // 观看时长需达到总时长 90%，按当前倍速留 5% 余量并加缓冲；时长未知时先给 3 分钟等待加载。
      const maxWaitMs = opts.maxWaitMs
        ?? (duration > 0 ? Math.max(120_000, Math.round(((duration * 1.06) / speed) * 1000) + 90_000) : 180_000);
      if (now - startAt > maxWaitMs) { timedOut = true; break; }
      if (now - lastAdvanceAt > 120_000 && maxCurrent > 0) { stalled = true; break; }
      await sleep(2000);
    }

    if (passedFlag.value) {
      return { passed: true, duration, playedTo: currentTime, message: '浏览器真实播放已通过（学习通上报返回 isPassed）' };
    }
    const played = Math.round(currentTime);
    const total = Math.round(duration);
    if (timedOut) return { passed: false, duration, playedTo: currentTime, message: `浏览器真实播放超时（已播放 ${played}/${total} 秒）${lastReport.body ? `：${lastReport.body}` : ''}` };
    if (stalled) return { passed: false, duration, playedTo: currentTime, message: `浏览器播放停滞（停在 ${played}/${total} 秒）${reportErrors.slice(-1)[0] || ''}` };
    return { passed: false, duration, playedTo: currentTime, message: `浏览器播放结束但学习通未确认通过（${played}/${total} 秒）${lastReport.body || reportErrors.slice(-1)[0] || ''}` };
  } finally {
    sessionId = '';
    try { await cdp?.send('Browser.close'); } catch { /* ignore */ }
    await sleep(300);
    try { child?.kill(); } catch { /* ignore */ }
    if (child && child.exitCode === null && process.platform === 'win32') {
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch { /* ignore */ }
    }
    await sleep(150);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
