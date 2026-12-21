import crypto from 'node:crypto';

/** 学习通视频进度上报的纯协议辅助，便于单元测试与排查。 */

export function isVideoPassed(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const value = payload.isPassed ?? payload.pass;
  if (value === true || value === 1) return true;
  return typeof value === 'string' && ['true', '1', 'yes', 'passed'].includes(value.toLowerCase());
}

/** 状态接口的 duration 通常是秒；个别接口返回毫秒，超过 100000 视为毫秒。 */
export function normalizeVideoDuration(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 100000 ? Math.round(n / 1000) : Math.round(n);
}

/** 章节卡片里的 playTime 通常是毫秒；也容忍已经是秒的旧数据。 */
export function normalizePlayTime(value: unknown, durationSeconds: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const seconds = n > durationSeconds * 1.5 || n > 100000 ? Math.floor(n / 1000) : Math.floor(n);
  return Math.max(0, Math.min(durationSeconds, seconds));
}

export interface VideoEncInput {
  clazzId: string;
  uid: string;
  jobid: string;
  objectId: string;
  playingTime: number;
  duration: number;
  clipTime?: string;
}

export function buildVideoEnc(input: VideoEncInput): string {
  const clip = input.clipTime || `0_${input.duration}`;
  const raw = `[${input.clazzId}][${input.uid}][${input.jobid}][${input.objectId}][${input.playingTime * 1000}][d_yHJ!$pdA~5][${input.duration * 1000}][${clip}]`;
  return crypto.createHash('md5').update(raw).digest('hex');
}

export interface VideoLogInput extends VideoEncInput {
  courseId: string;
  cpi: string;
  dtoken: string;
  otherInfo: string;
  dtype: 'Video' | 'Audio';
  /** 2026 flutter_chaoxing 0.4.2：rt 为平台要求的观看比例（如 0.9 / 1），优先透传服务端原值。 */
  rt?: string;
  isdrag?: string | number;
  now?: number;
}

export function buildVideoLogUrl(input: VideoLogInput): string {
  const duration = Math.round(input.duration);
  const clipTime = input.clipTime || `0_${duration}`;
  const params = new URLSearchParams({
    clazzId: input.clazzId,
    playingTime: String(Math.round(input.playingTime)),
    duration: String(duration),
    clipTime,
    objectId: input.objectId,
    otherInfo: input.otherInfo,
    courseId: input.courseId,
    jobid: input.jobid,
    userid: input.uid,
    isdrag: String(input.isdrag ?? '0'),
    view: 'pc',
    enc: buildVideoEnc({ ...input, clipTime }),
    dtype: input.dtype,
    rt: input.rt || '1',
    _t: String(input.now ?? Date.now()),
  });
  return `https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/${encodeURIComponent(input.cpi)}/${encodeURIComponent(input.dtoken)}?${params.toString()}`;
}
