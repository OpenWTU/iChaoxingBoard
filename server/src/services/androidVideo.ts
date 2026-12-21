import crypto from 'node:crypto';
import type { VideoQuiz } from './videoPageRuntime.ts';

/**
 * Android 端视频真实播放桥。
 *
 * 安卓壳没有桌面 Edge/Chrome，无法由 Node 直接启动浏览器。这里把播放任务挂到内存队列，
 * 由 Android 常驻服务 `NodeService` 轮询取走，在服务内的隐藏 WebView 中注入 Cookie 打开
 * 学习通章节页，触发页面自带播放器真实播放（播放器原生上报进度），再把进度/结果回传。
 * 全程无悬浮窗、无需额外权限。
 */

export interface AndroidVideoOptions {
  cookies: Record<string, string>;
  course: { sourceId: string; classId: string; cpi: string };
  knowledgeId: string;
  objectId: string;
  title?: string;
  /** 播放倍速（默认 1，真实播放）。 */
  speed?: number;
  onProgress?: (percent: number, info: { currentTime: number; duration: number }) => void;
  onLog?: (line: string) => void;
  /** 可选自动化 job id，用于取消任务时联动停止播放。 */
  jobId?: number;
  /** 可选超时毫秒数；默认取 STUDY_VIDEO_MAX_WAIT_MS 或 2 小时。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 页面出现视频弹题时回调；null 表示转人工，不盲选。 */
  onVideoQuiz?: (quiz: VideoQuiz) => Promise<string | null>;
}

export interface AndroidVerificationInfo {
  verifyUrl: string;
  message: string;
  kind?: string;
}

export interface AndroidVideoResult {
  passed: boolean;
  duration: number;
  playedTo: number;
  message: string;
  cancelled?: boolean;
  manual?: boolean;
  /** 隐藏 WebView 落到学习通风控/验证页时上报；由上层转成验证弹窗并续跑。 */
  verification?: AndroidVerificationInfo;
}

export interface AndroidVideoConfig {
  id: string;
  title: string;
  objectId: string;
  knowledgeId: string;
  speed: number;
  cookies: Record<string, string>;
  course: { sourceId: string; classId: string; cpi: string };
}

interface RequestState extends AndroidVideoConfig {
  createdAt: number;
  claimedAt: number | null;
  lastSeenAt: number;
  jobId?: number;
  onProgress?: AndroidVideoOptions['onProgress'];
  onLog?: AndroidVideoOptions['onLog'];
  onVideoQuiz?: AndroidVideoOptions['onVideoQuiz'];
  resolve: (result: AndroidVideoResult) => void;
  nudge: NodeJS.Timeout | null;
  timeout: NodeJS.Timeout | null;
  abortSignal?: AbortSignal;
  abortHandler?: (() => void) | null;
}

const requests = new Map<string, RequestState>();

/** 当前是否运行在 Android 壳的内嵌 Node 中。 */
export function isAndroidShell(): boolean {
  return process.platform === 'android' || process.env.STUDY_ANDROID_SHELL === '1';
}

/** 安卓端发起一个视频播放请求，等待应用内 WebView 接管并回传结果。 */
export function playVideoOnAndroid(opts: AndroidVideoOptions): Promise<AndroidVideoResult> {
  const id = crypto.randomUUID();
  const speed = Math.max(0.5, Math.min(4, opts.speed && Number.isFinite(opts.speed) ? opts.speed : 1));
  const log = (line: string) => opts.onLog?.(line);
  return new Promise<AndroidVideoResult>((resolve) => {
    const state: RequestState = {
      id,
      title: opts.title || '视频任务',
      objectId: opts.objectId,
      knowledgeId: opts.knowledgeId,
      speed,
      cookies: { ...opts.cookies },
      course: { ...opts.course },
      createdAt: Date.now(),
      claimedAt: null,
      lastSeenAt: Date.now(),
      jobId: opts.jobId,
      onProgress: opts.onProgress,
      onLog: opts.onLog,
      onVideoQuiz: opts.onVideoQuiz,
      resolve,
      nudge: null,
      timeout: null,
      abortSignal: opts.signal,
      abortHandler: null,
    };
    requests.set(id, state);
    log('已创建安卓播放请求，等待应用端接管挂课');
    let nudges = 0;
    state.nudge = setInterval(() => {
      if (!requests.has(id)) return;
      nudges++;
      if (!state.claimedAt) {
        log(nudges <= 3
          ? '等待安卓端接管播放（将在后台静默开始，无需悬浮窗）'
          : '仍在等待安卓端接管播放；请保持课序应用在前台或后台运行');
      } else if (nudges % 4 === 0) {
        log('安卓端正在后台播放视频，等待播放完成');
      }
    }, 15000);
    state.nudge.unref?.();
    const timeoutMs = Math.max(30_000, Number(opts.timeoutMs || process.env.STUDY_VIDEO_MAX_WAIT_MS) || 2 * 60 * 60 * 1000);
    state.timeout = setTimeout(() => {
      settleAndroidVideo(id, { passed: false, cancelled: false, message: `安卓端播放超时（等待 ${Math.round(timeoutMs / 1000)} 秒），已释放队列` });
    }, timeoutMs);
    state.timeout.unref?.();
    if (opts.signal) {
      if (opts.signal.aborted) {
        settleAndroidVideo(id, { passed: false, cancelled: true, message: '视频任务已取消' });
        return;
      }
      const onAbort = () => settleAndroidVideo(id, { passed: false, cancelled: true, message: '视频任务已取消' });
      state.abortHandler = onAbort;
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 安卓端轮询：返回最早一个尚未完成（未播放或正在播放）的请求摘要。 */
export function listPendingAndroidVideo(): { id: string; title: string; objectId: string; knowledgeId: string; createdAt: number; claimed: boolean } | null {
  let picked: RequestState | null = null;
  const leaseMs = Math.max(30_000, Number(process.env.STUDY_VIDEO_LEASE_MS) || 90_000);
  for (const state of requests.values()) {
    // 多槽位：已领取且仍在心跳租约内的请求不能再发给另一个 worker。
    if (state.claimedAt !== null && Date.now() - state.lastSeenAt < leaseMs) continue;
    if (!picked || state.createdAt < picked.createdAt) picked = state;
  }
  if (!picked) return null;
  return {
    id: picked.id,
    title: picked.title,
    objectId: picked.objectId,
    knowledgeId: picked.knowledgeId,
    createdAt: picked.createdAt,
    claimed: picked.claimedAt !== null,
  };
}

/** 安卓端取走完整播放配置（含 Cookie）。 */
export function getAndroidVideoConfig(id: string): AndroidVideoConfig | null {
  const state = requests.get(id);
  if (!state) return null;
  if (state.claimedAt === null || Date.now() - state.lastSeenAt >= Math.max(30_000, Number(process.env.STUDY_VIDEO_LEASE_MS) || 90_000)) {
    state.claimedAt = Date.now();
  }
  state.lastSeenAt = Date.now();
  return {
    id: state.id,
    title: state.title,
    objectId: state.objectId,
    knowledgeId: state.knowledgeId,
    speed: state.speed,
    cookies: { ...state.cookies },
    course: { ...state.course },
  };
}

/** 安卓端上报播放进度（也可附带一条日志，用于向任务日志反馈自动恢复过程）。 */
export function updateAndroidVideoProgress(id: string, body: { percent?: number; currentTime?: number; duration?: number; log?: string }): boolean {
  const state = requests.get(id);
  if (!state) return false;
  state.lastSeenAt = Date.now();
  const log = typeof body.log === 'string' ? body.log.trim() : '';
  if (log) state.onLog?.(log.slice(0, 180));
  const percent = Number(body.percent);
  const currentTime = Number(body.currentTime) || 0;
  const duration = Number(body.duration) || 0;
  if (Number.isFinite(percent)) {
    state.onProgress?.(Math.max(0, Math.min(100, percent)), { currentTime, duration });
  }
  return true;
}

/** Android 端页面弹题：交给 Node 的 AI 回调；异常或无答案返回 null，由原生侧转人工。 */
export async function resolveAndroidVideoQuiz(id: string, quiz: VideoQuiz): Promise<string | null> {
  const state = requests.get(id);
  if (!state) return null;
  state.lastSeenAt = Date.now();
  try {
    const answer = state.onVideoQuiz ? await state.onVideoQuiz(quiz) : null;
    if (!requests.has(id)) return null;
    return answer;
  } catch {
    return null;
  }
}

function parseVerificationInfo(raw: any): AndroidVerificationInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const verifyUrl = String(raw.verifyUrl || raw.url || '').trim();
  if (!/^https:\/\//i.test(verifyUrl)) return undefined;
  return {
    verifyUrl,
    message: String(raw.message || '学习通要求完成安全验证，请在弹窗中完成验证').slice(0, 200),
    kind: typeof raw.kind === 'string' ? raw.kind : undefined,
  };
}

function settleAndroidVideo(id: string, body: { passed?: boolean; message?: string; playedTo?: number; duration?: number; cancelled?: boolean; manual?: boolean; verification?: any }): boolean {
  const state = requests.get(id);
  if (!state) return false;
  requests.delete(id);
  if (state.nudge) clearInterval(state.nudge);
  if (state.timeout) clearTimeout(state.timeout);
  if (state.abortSignal && state.abortHandler) state.abortSignal.removeEventListener('abort', state.abortHandler);
  const result: AndroidVideoResult = {
    passed: Boolean(body.passed),
    duration: Math.max(0, Number(body.duration) || 0),
    playedTo: Math.max(0, Number(body.playedTo) || 0),
    message: String(body.message || (body.passed ? '应用内浏览器真实播放已通过' : '应用内浏览器播放未通过')).slice(0, 300),
    cancelled: Boolean(body.cancelled),
    manual: Boolean(body.manual),
    verification: parseVerificationInfo(body.verification),
  };
  state.resolve(result);
  return true;
}

/** 安卓端回报最终结果，解除 processVideo 的等待。 */
export function finishAndroidVideo(id: string, body: { passed?: boolean; message?: string; playedTo?: number; duration?: number; cancelled?: boolean; manual?: boolean; verification?: any }): boolean {
  return settleAndroidVideo(id, body);
}

/** 主动取消单个 Android 播放请求（通知栏停止、用户取消等）。 */
export function cancelAndroidVideo(id: string, message = '用户已取消后台播放'): boolean {
  return settleAndroidVideo(id, { passed: false, cancelled: true, message });
}

/** 自动化 job 取消时，停掉属于该 job 的所有 Android 播放请求。 */
export function cancelAndroidVideosForJob(jobId: number, message = '自动化任务已取消'): number {
  let count = 0;
  for (const [id, state] of [...requests.entries()]) {
    if (state.jobId === jobId && settleAndroidVideo(id, { passed: false, cancelled: true, message })) count++;
  }
  return count;
}

/** 清空所有挂起请求（测试/进程退出）。 */
export function cancelAllAndroidVideos(message = '后台服务停止'): void {
  for (const id of [...requests.keys()]) settleAndroidVideo(id, { passed: false, cancelled: true, message });
}

/** 是否有待处理或正在播放的 Android 视频请求；用于避免后台自动同步在播放期间误判会话失效。 */
export function hasActiveAndroidVideo(): boolean {
  return requests.size > 0;
}

/** 仅测试使用：清空挂起请求（不触发 resolve）。 */
export function resetAndroidVideoRequestsForTest(): void {
  for (const state of requests.values()) {
    if (state.nudge) clearInterval(state.nudge);
    if (state.timeout) clearTimeout(state.timeout);
    if (state.abortSignal && state.abortHandler) state.abortSignal.removeEventListener('abort', state.abortHandler);
  }
  requests.clear();
}

/** 当前正在排队或播放中的 Android 后台视频数量，供 /api/runtime/status 判断忙碌状态。 */
export function getPendingAndroidVideoCount(): number {
  return requests.size;
}
