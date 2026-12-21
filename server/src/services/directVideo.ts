import { VerificationRequiredError, type ChaoxingClient } from '../chaoxing/client.ts';
import type { ChapterJob } from '../chaoxing/parsers.ts';
import type { CourseRow } from '../types.ts';
import { buildVideoEnc, isVideoPassed, normalizePlayTime, normalizeVideoDuration } from './videoProgress.ts';
import { getVideoRateLimiter } from './videoScheduler.ts';
import { clearVideoCheckpoint, getVideoCheckpointMs, saveVideoCheckpointMs } from './videoCheckpoints.ts';

/**
 * 直接协议播放入口，参考 chaoxing-fanya 的 study_video/video_progress_log：
 * 不依赖页面播放器，直接按学习通视频状态接口拿 duration/dtoken，再按本地时间推进
 * playingTime 调用 /multimedia/log。桌面端和 Android 都可以用，适合做并发池。
 */

// /multimedia/log 是页面播放器发出的同源 GET XHR：带 Referer，但不带 Origin。
const VIDEO_HEADERS = {
  Referer: 'https://mooc1.chaoxing.com/ananas/modules/video/index.html',
};

export interface DirectVideoOptions {
  client: ChaoxingClient;
  course: CourseRow;
  job: ChapterJob;
  speed?: number;
  onProgress?: (percent: number, info: { currentTime: number; duration: number }) => void;
  onLog?: (line: string) => void;
  /** 测试可缩短间隔；默认 30–90 秒随机，与 fanya 一样避免上报过密。 */
  reportMinSeconds?: number;
  reportMaxSeconds?: number;
  tickMs?: number;
  /** 最大 403 重试次数。 */
  maxForbiddenRetries?: number;
  signal?: AbortSignal;
  /** 自动化任务 ID，用于视频检查点（与 objectId 组成键）。 */
  taskId?: string;
}

export interface DirectVideoResult {
  passed: boolean;
  duration: number;
  playedTo: number;
  message: string;
  forbidden?: boolean;
}

export interface VideoStatus {
  duration: number;
  dtoken: string;
  status: string;
  enableFastForward?: boolean;
}

function rawField(job: ChapterJob, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = (job.raw as any)?.[key] ?? (job.raw as any)?.property?.[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function otherInfoOf(job: ChapterJob): string {
  const raw = job.otherinfo || String(rawField(job, 'otherInfo', 'otherinfo') || '');
  // 章节卡片里的 otherInfo 可能在末尾附带 "&courseId=..."；真实页面请求的 otherInfo
  // 不含这部分（courseId 是单独的查询参数）。整段编码进 otherInfo 会导致学习通
  // 校验失败并返回 403（【9011】没有权限访问这个页面 code=6）。
  const cut = raw.indexOf('&');
  return (cut >= 0 ? raw.slice(0, cut) : raw).trim();
}

/** fanya 的 rt 规则：任务自带 rt 优先，否则从 otherinfo 的 -rt_1/-rt_d 推断。 */
export function resolveVideoRtCandidates(job: ChapterJob): Array<string | undefined> {
  const rawRt = rawField(job, 'rt');
  const explicit = rawRt !== undefined && rawRt !== null ? String(rawRt).trim() : '';
  const info = otherInfoOf(job);
  const match = info.match(/-rt_([1d])(?:[^a-z0-9]|$)/i);
  const inferred = match ? (match[1].toLowerCase() === 'd' ? '0.9' : '1') : undefined;
  if (explicit) return [explicit];
  if (inferred) return [inferred, inferred === '0.9' ? '1' : '0.9'];
  // 观察到的页面请求使用 0.9 与 1 两个取值；未知时两种都试。
  return ['0.9', '1'];
}

export function buildDirectLogUrl(input: {
  course: CourseRow; job: ChapterJob; uid: string; dtoken: string;
  playingTime: number; duration: number; rt?: string; dtype?: 'Video' | 'Audio';
  isdrag?: string | number;
  now?: number;
}): string {
  const { course, job, uid, dtoken, duration } = input;
  const params = new URLSearchParams({
    clazzId: String(course.class_id),
    playingTime: String(Math.round(input.playingTime)),
    duration: String(Math.round(duration)),
    clipTime: `0_${Math.round(duration)}`,
    objectId: String(job.objectid || ''),
    otherInfo: otherInfoOf(job),
    courseId: String(course.source_id),
    jobid: String(job.jobid),
    userid: String(uid),
    isdrag: String(input.isdrag ?? '0'),
    view: 'pc',
    enc: buildVideoEnc({
      clazzId: String(course.class_id), uid, jobid: String(job.jobid),
      objectId: String(job.objectid || ''), playingTime: Math.round(input.playingTime), duration: Math.round(duration),
    }),
    dtype: input.dtype || 'Video',
  });
  if (input.rt) params.set('rt', input.rt);
  const face = rawField(job, 'videoFaceCaptureEnc');
  const attDuration = rawField(job, 'attDuration');
  const attDurationEnc = rawField(job, 'attDurationEnc');
  if (face) params.set('videoFaceCaptureEnc', String(face));
  if (attDuration !== undefined && attDuration !== null && String(attDuration) !== '') params.set('attDuration', String(attDuration));
  if (attDurationEnc) params.set('attDurationEnc', String(attDurationEnc));
  params.set('_t', String(input.now ?? Date.now()));
  return `https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/${encodeURIComponent(course.cpi || '')}/${encodeURIComponent(dtoken)}?${params.toString()}`;
}

export async function fetchVideoStatus(client: ChaoxingClient, job: ChapterJob, fresh = false): Promise<VideoStatus> {
  const fid = client.jar.get('fid') || '';
  const res = await client.request(
    `https://mooc1.chaoxing.com/ananas/status/${encodeURIComponent(String(job.objectid || ''))}?k=${encodeURIComponent(fid)}&flag=normal`,
    { headers: VIDEO_HEADERS, cache: fresh ? 'refresh' : 'default' },
  );
  if (res.status >= 400) throw new Error(`视频状态接口不可用（HTTP ${res.status}）`);
  let info: any;
  try { info = JSON.parse(res.text); } catch { throw new Error('视频状态接口返回异常'); }
  if (String(info.status) !== 'success' && info.status !== true) throw new Error(`视频状态不可用：${info.status || '未知'}`);
  const duration = normalizeVideoDuration(info.duration);
  const dtoken = String(info.dtoken || info.token || '');
  if (!duration) throw new Error('视频状态未返回有效时长');
  if (!dtoken) throw new Error('视频状态未返回 dtoken');
  const fast = info.enableFastForward;
  const enableFastForward = fast === true || fast === 1 || ['1', 'true', 'yes'].includes(String(fast ?? '').toLowerCase());
  return { duration, dtoken, status: String(info.status), enableFastForward };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 只有任务/状态明确声明允许快进时才发单包 isdrag=4；默认保持连续播放。 */
export function allowsSinglePacket(job: ChapterJob, status?: Pick<VideoStatus, 'enableFastForward'>): boolean {
  const env = String(process.env.STUDY_VIDEO_SINGLE_PACKET ?? '').trim();
  if (env === '1' || env.toLowerCase() === 'true') return true;
  if (env === '0' || env.toLowerCase() === 'false') return false;
  if (status?.enableFastForward === true) return true;
  const raw = [
    rawField(job, 'enableFastForward'), rawField(job, 'enableFastSubmit'), rawField(job, 'fastForward'),
    rawField(job, 'property')?.toString?.(),
  ].filter((v) => v !== undefined && v !== null).map(String);
  return raw.some((v) => /^(1|true|yes)$/i.test(v.trim()));
}

/** 保守恢复：服务端有进度时才参考本地检查点（取较小值）；服务端为 0 说明平台没有认可任何进度，
 *  此时必须从 0 开始，不能用本地检查点“跳过”未记录的部分，否则学习通会按越权拖动返回 403。 */
export function resolveVideoStartTime(serverPlayTime: number, checkpointSeconds: number, duration: number): number {
  const server = Math.max(0, Number.isFinite(serverPlayTime) ? serverPlayTime : 0);
  const checkpoint = Math.max(0, Number.isFinite(checkpointSeconds) ? checkpointSeconds : 0);
  const chosen = server <= 0 ? 0 : (checkpoint > 0 ? Math.min(server, checkpoint) : server);
  return Math.min(Math.max(0, duration), Math.floor(chosen));
}

export async function playVideoDirect(opts: DirectVideoOptions): Promise<DirectVideoResult> {
  if (opts.signal?.aborted) throw new Error('视频任务已取消');
  const { client, course, job } = opts;
  if (!job.objectid) return { passed: false, duration: 0, playedTo: 0, message: '视频任务缺少 objectid' };
  const speed = Math.max(0.5, Math.min(4, Number(opts.speed) || 1));
  let status = await fetchVideoStatus(client, job);
  let { duration, dtoken } = status;
  const serverPlayTime = normalizePlayTime(rawField(job, 'playTime'), duration);
  const checkpointSeconds = opts.taskId ? getVideoCheckpointMs(opts.taskId, String(job.objectid)) / 1000 : 0;
  let playTime = resolveVideoStartTime(serverPlayTime, checkpointSeconds, duration);
  const canSinglePacket = allowsSinglePacket(job, status);
  if (checkpointSeconds > 0 || serverPlayTime > 0) {
    opts.onLog?.(`视频从 ${playTime} 秒恢复（服务端 ${serverPlayTime} 秒，本地检查点 ${Math.round(checkpointSeconds)} 秒）`);
  }
  if (canSinglePacket) opts.onLog?.(`平台声明允许快进，优先尝试单包上报（isdrag=4）`); else opts.onLog?.('平台未声明允许快进，起点上报 isdrag=3，后续连续上报 isdrag=0');
  let lastCheckpointSaveAt = 0;
  const rts = resolveVideoRtCandidates(job);
  let rtIndex = 0;
  let forbiddenRetries = 0;
  let fatalForbidden = false;
  const maxForbidden = opts.maxForbiddenRetries ?? 2;
  const minSeconds = Math.max(0, Number(opts.reportMinSeconds ?? process.env.STUDY_VIDEO_REPORT_MIN_SECONDS ?? 30));
  const maxSeconds = Math.max(minSeconds, Number(opts.reportMaxSeconds ?? process.env.STUDY_VIDEO_REPORT_MAX_SECONDS ?? 90));
  const tickMs = Math.max(100, Number(opts.tickMs ?? 1000));
  const started = Date.now();
  let lastLogAt = 0;

  const log = (line: string) => opts.onLog?.(line);
  const report = async (seconds: number, isdrag: string | number = '3') => {
    await getVideoRateLimiter().wait();
    const rt = rts[rtIndex % rts.length];
    const url = buildDirectLogUrl({
      course, job, uid: String(client.uid), dtoken, playingTime: seconds, duration, rt,
      dtype: job.type === 'audio' ? 'Audio' : 'Video', isdrag, now: Date.now(),
    });
    const res = await client.request(url, { headers: VIDEO_HEADERS });
    let json: any = null;
    try { json = JSON.parse(res.text); } catch { /* non-json */ }
    return {
      status: res.status,
      passed: isVideoPassed(json),
      message: String(json?.msg || json?.message || (json ? JSON.stringify(json) : res.text) || `HTTP ${res.status}`).slice(0, 180),
    };
  };

  const reportPassed = async (seconds: number, isdrag: string | number = '3'): Promise<boolean> => {
    let result = await report(seconds, isdrag);
    if (result.passed) return true;
    // 403 时在当前这一轮内完成重试（换 rt + 刷新 status/dtoken），重试次数用尽立即判定
    // direct 不可用并交给页面兜底，不再等下一条上报间隔继续空转。
    while (result.status === 403 && forbiddenRetries < maxForbidden) {
      forbiddenRetries++;
      // 先尝试另一个 rt；再刷新 status 获取新的 dtoken/duration/playTime（fanya 的 403 恢复）。
      if (rts.length > 1) rtIndex++;
      await sleep(1200 + Math.floor(Math.random() * 1200));
      try {
        const fresh = await fetchVideoStatus(client, job, true);
        duration = fresh.duration;
        dtoken = fresh.dtoken;
      } catch (error) {
        if (error instanceof VerificationRequiredError) throw error;
        log(`视频状态刷新失败：${(error as Error).message}`);
      }
      result = await report(seconds, isdrag);
      if (result.passed) return true;
      if (result.status === 403) log(`视频上报 403 重试仍未通过：${result.message}`);
    }
    if (result.status === 403) {
      fatalForbidden = true;
      log(`视频上报 403（已重试 ${forbiddenRetries} 次）：${result.message}`);
      return false;
    }
    if (result.status !== 200) {
      log(`视频上报失败（HTTP ${result.status}）：${result.message}`);
    }
    return false;
  };

  // 与真实页面一致：起点先发一条 isdrag=3 的上报（即使从 0 秒开始也要发），
  // 之后周期性的连续上报使用 isdrag=0；用 isdrag=3 上报非零进度会被学习通当成拖动而拒绝（403）。
  if (await reportPassed(Math.floor(playTime), '3')) {
    if (opts.taskId) clearVideoCheckpoint(opts.taskId, String(job.objectid));
    return { passed: true, duration, playedTo: duration, message: playTime > 0 ? '直接协议进度上报通过（续播）' : '直接协议进度上报通过' };
  }
  if (canSinglePacket && await reportPassed(duration, '4')) {
    if (opts.taskId) clearVideoCheckpoint(opts.taskId, String(job.objectid));
    return { passed: true, duration, playedTo: duration, message: '直接协议单包上报通过（平台允许快进）' };
  }
  if (fatalForbidden) {
    return { passed: false, forbidden: true, duration, playedTo: playTime, message: '直接协议上报持续 403，已停止 direct 模式并交由兜底播放' };
  }

  let lastProgress = -1;
  let nextReportAt = Date.now() + (minSeconds + Math.random() * (maxSeconds - minSeconds)) * 1000;
  while (playTime < duration) {
    if (opts.signal?.aborted) throw new Error('视频任务已取消');
    const now = Date.now();
    await sleep(tickMs);
    playTime = Math.min(duration, playTime + ((Date.now() - now) * speed) / 1000);
    if (playTime > lastProgress) {
      lastProgress = playTime;
      opts.onProgress?.(Math.min(100, (playTime / duration) * 100), { currentTime: playTime, duration });
      if (opts.taskId && Date.now() - lastCheckpointSaveAt > 2000) {
        lastCheckpointSaveAt = Date.now();
        saveVideoCheckpointMs(opts.taskId, String(job.objectid), playTime * 1000);
      }
    }
    if (Date.now() >= nextReportAt || playTime >= duration) {
      if (await reportPassed(Math.floor(playTime), '0')) {
        if (opts.taskId) clearVideoCheckpoint(opts.taskId, String(job.objectid));
        return { passed: true, duration, playedTo: duration, message: '直接协议进度上报通过' };
      }
      if (fatalForbidden) {
        return { passed: false, forbidden: true, duration, playedTo: playTime, message: '直接协议上报持续 403，已停止 direct 模式并交由兜底播放' };
      }
      lastLogAt = playTime;
      nextReportAt = Date.now() + (minSeconds + Math.random() * (maxSeconds - minSeconds)) * 1000;
    }
    const maxWait = Math.max(120_000, ((duration * 1.1) / speed) * 1000 + 90_000);
    if (Date.now() - started > maxWait) {
      return { passed: false, duration, playedTo: playTime, message: `直接协议播放超时（${Math.round(playTime)}/${duration} 秒）` };
    }
  }
  // 到末尾再确认一次；fanya 说明最后一轮经常需要重发。
  if (await reportPassed(duration, '0')) {
    if (opts.taskId) clearVideoCheckpoint(opts.taskId, String(job.objectid));
    return { passed: true, duration, playedTo: duration, message: '直接协议进度上报通过' };
  }
  return { passed: false, duration, playedTo: duration, message: `直接协议上报结束但学习通未确认通过（最后一次进度 ${Math.round(lastLogAt)}/${duration} 秒）` };
}

