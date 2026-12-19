/** 视频任务的轻量并发与全局限速工具。 */

export class VideoRateLimiter {
  private nextAt = 0;
  constructor(private readonly minIntervalMs: number, private readonly jitterMs = 0) {}

  async wait(): Promise<void> {
    const now = Date.now();
    const waitMs = Math.max(0, this.nextAt - now);
    // 与旧项目一致：固定间隔外再加一点随机抖动，避免多条并发上报严格同拍。
    const jitter = this.jitterMs > 0 ? Math.random() * this.jitterMs : 0;
    this.nextAt = Math.max(now, this.nextAt) + this.minIntervalMs + jitter;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

let sharedLimiter: VideoRateLimiter | null = null;
let sharedInterval = -1;

/** 全局限速：同一 Node 进程里所有视频上报共用，而不是每个 worker 各自限速。 */
export function getVideoRateLimiter(): VideoRateLimiter {
  const interval = Math.max(250, Number(process.env.STUDY_VIDEO_REPORT_INTERVAL_MS) || 2000);
  const jitter = interval >= 1000 ? 800 : 0;
  if (!sharedLimiter || sharedInterval !== interval) {
    sharedLimiter = new VideoRateLimiter(interval, jitter);
    sharedInterval = interval;
  }
  return sharedLimiter;
}

export function getVideoConcurrency(): number {
  const fromEnv = Number(process.env.STUDY_VIDEO_CONCURRENCY);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.min(12, Math.floor(fromEnv));
  return process.platform === 'android' || process.env.STUDY_ANDROID_SHELL === '1' ? 1 : 3;
}

/** 按最大并发跑完一组任务，保持结果顺序；单个 worker 抛错由调用方处理。 */
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const size = Math.max(1, Math.min(items.length || 1, Math.floor(limit) || 1));
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}


export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) { this.active++; return; }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
}

let sharedVideoSemaphore: Semaphore | null = null;
let sharedSemaphoreLimit = -1;

/** 全局视频并发信号量：所有 automation chapter worker 共享同一个上限。 */
export function getGlobalVideoSemaphore(): Semaphore {
  const limit = getVideoConcurrency();
  if (!sharedVideoSemaphore || sharedSemaphoreLimit !== limit) {
    sharedVideoSemaphore = new Semaphore(limit);
    sharedSemaphoreLimit = limit;
  }
  return sharedVideoSemaphore;
}

/** 跨章节视频并发入口：任务可以同时等待，但真正的播放/上报由全局信号量限流。 */
export async function mapVideoLimit<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  return Promise.all(items.map(async (item, index) => {
    const sem = getGlobalVideoSemaphore();
    await sem.acquire();
    try { return await worker(item, index); } finally { sem.release(); }
  }));
}

/** automation job 并发数；默认 2，可被 STUDY_AUTOMATION_CONCURRENCY 覆盖，最大 6。 */
export function getAutomationConcurrency(): number {
  const n = Number(process.env.STUDY_AUTOMATION_CONCURRENCY);
  if (Number.isFinite(n) && n > 0) return Math.min(6, Math.max(1, Math.floor(n)));
  return 2;
}
