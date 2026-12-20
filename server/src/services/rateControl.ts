/**
 * 自适应并发控制：桌面端与 Android 端使用相同默认并发（自动化 4、视频 4）。
 * 遇到学习通限流（429/503）、验证码/风控等信号时自动降档并短暂暂停新请求；
 * 冷却结束后按周期逐步恢复到配置上限。所有状态都在单个 Node 进程内共享。
 */

const AUTOMATION_DEFAULT = 4;
const VIDEO_DEFAULT = 4;
const AUTOMATION_MAX = 6;
const VIDEO_MAX = 12;

let baseAutomation = 0;
let baseVideo = 0;
let automationLimit = 0;
let videoLimit = 0;
let lastEnvAutomation: string | null = null;
let lastEnvVideo: string | null = null;
let lastReduceAt = 0;
let lastRecoverAt = 0;
let pauseUntil = 0;

function envLimit(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(max, Math.max(1, Math.floor(n)));
  return fallback;
}

function pauseDurationMs(): number {
  const n = Number(process.env.STUDY_RATE_PAUSE_MS);
  return Math.max(1000, Number.isFinite(n) && n > 0 ? n : 20_000);
}

function recoverAfterMs(): number {
  const n = Number(process.env.STUDY_RATE_RECOVER_MS);
  return Math.max(500, Number.isFinite(n) && n > 0 ? n : 45_000);
}

/** 配置来自环境变量或默认值；环境变量变化（含测试）时重置自适应档位。 */
function syncConfig(): void {
  const envA = process.env.STUDY_AUTOMATION_CONCURRENCY ?? null;
  if (envA !== lastEnvAutomation || baseAutomation === 0) {
    lastEnvAutomation = envA;
    baseAutomation = envLimit('STUDY_AUTOMATION_CONCURRENCY', AUTOMATION_DEFAULT, AUTOMATION_MAX);
    automationLimit = baseAutomation;
  }
  const envV = process.env.STUDY_VIDEO_CONCURRENCY ?? null;
  if (envV !== lastEnvVideo || baseVideo === 0) {
    lastEnvVideo = envV;
    baseVideo = envLimit('STUDY_VIDEO_CONCURRENCY', VIDEO_DEFAULT, VIDEO_MAX);
    videoLimit = baseVideo;
  }
}

function recover(now: number): void {
  if (now < pauseUntil) return;
  if (!lastReduceAt) return;
  const interval = recoverAfterMs();
  const anchor = Math.max(lastReduceAt, lastRecoverAt);
  if (now - anchor < interval) return;
  lastRecoverAt = now;
  let changed = false;
  if (automationLimit < baseAutomation) { automationLimit += 1; changed = true; }
  if (videoLimit < baseVideo) { videoLimit += 1; changed = true; }
  if (changed) {
    console.info(`[rate-control] 冷却结束，并发恢复 automation ${automationLimit}/${baseAutomation}, video ${videoLimit}/${baseVideo}`);
  }
}

export function getAutomationConcurrency(): number {
  syncConfig();
  recover(Date.now());
  return Math.max(1, Math.min(baseAutomation, automationLimit));
}

export function getVideoConcurrency(): number {
  syncConfig();
  recover(Date.now());
  return Math.max(1, Math.min(baseVideo, videoLimit));
}

export function ratePauseRemainingMs(): number {
  return Math.max(0, pauseUntil - Date.now());
}

export function isRatePaused(): boolean {
  return Date.now() < pauseUntil;
}

/**
 * 收到限流/风控信号：并发减半（最低 1）并暂停新请求一段时间。
 * 8 秒内同一批并发请求的多次 429 只降档一次，避免瞬间降到 1。
 */
export function noteRateLimit(reason = '学习通限流', opts: { retryAfterMs?: number } = {}): void {
  syncConfig();
  const now = Date.now();
  const pause = Math.max(pauseDurationMs(), Math.min(60_000, opts.retryAfterMs ?? 0));
  pauseUntil = Math.max(pauseUntil, now + pause);
  if (now - lastReduceAt < 8_000) return;
  lastReduceAt = now;
  lastRecoverAt = now;
  const prevAuto = automationLimit;
  const prevVideo = videoLimit;
  automationLimit = Math.max(1, Math.ceil(automationLimit / 2));
  videoLimit = Math.max(1, Math.ceil(videoLimit / 2));
  if (automationLimit !== prevAuto || videoLimit !== prevVideo) {
    console.warn(`[rate-control] ${reason}：并发降档 automation ${prevAuto}->${automationLimit}/${baseAutomation}, video ${prevVideo}->${videoLimit}/${baseVideo}，暂停 ${Math.round(pause / 1000)}s`);
  }
}

/** 仅用于测试：清空自适应状态并重新读取环境变量。 */
export function resetRateControlForTests(): void {
  baseAutomation = 0;
  baseVideo = 0;
  automationLimit = 0;
  videoLimit = 0;
  lastEnvAutomation = null;
  lastEnvVideo = null;
  lastReduceAt = 0;
  lastRecoverAt = 0;
  pauseUntil = 0;
}
