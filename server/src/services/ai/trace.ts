import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { get, run } from '../../db.ts';
import { DATA_DIR } from '../../config.ts';

export interface AiTraceContext {
  jobId?: number;
  taskId?: string | null;
  taskTitle?: string;
  modelOverride?: string;
}

export interface AiTraceRow {
  job_id: number | null;
  task_id: string | null;
  task_title: string;
  mode: string;
  question_index: number | null;
  question_id: string | null;
  question_type: string;
  question_title: string;
  options_json: string;
  images_json: string;
  draft_answer: string | null;
  answer: string | null;
  raw_answer: string | null;
  model: string;
  reasoning: string;
  content: string;
  request_json: string;
  response_json: string;
  usage_json: string;
  finish_reason: string | null;
  error: string | null;
  created_at: string;
  duration_ms: number;
}

/** 解析追踪上下文；调用方没有显式提供 taskId 时，从自动化任务记录补齐。 */
export function resolveAiTraceContext(traceCtx?: AiTraceContext): { jobId: number | null; taskId: string | null; taskTitle: string } {
  let taskId = traceCtx?.taskId ?? null;
  let taskTitle = traceCtx?.taskTitle ?? '';
  if (!taskId && traceCtx?.jobId) {
    const traceJob = get<{ task_id: string | null; title: string }>(
      'SELECT task_id, title FROM automation_jobs WHERE id = ?',
      traceCtx.jobId,
    );
    if (traceJob) {
      taskId = traceJob.task_id;
      taskTitle = taskTitle || traceJob.title;
    }
  }
  return { jobId: traceCtx?.jobId ?? null, taskId, taskTitle };
}

/** 将多模态请求中的 data URL 图片落盘，返回相对 DATA_DIR 的路径，便于追溯。 */
export function saveAiTraceImage(dataUrl: string): string {
  const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return '';
  const rawType = match[1].toLowerCase();
  const ext = rawType === 'jpeg' ? 'jpg' : rawType === 'svg+xml' ? 'svg' : rawType;
  const buffer = Buffer.from(match[2], 'base64');
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const dir = path.join(DATA_DIR, 'ai-traces', 'media');
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${sha}.${ext}`;
  const absolute = path.join(dir, filename);
  if (!fs.existsSync(absolute)) fs.writeFileSync(absolute, buffer);
  return `ai-traces/media/${filename}`;
}

export function insertAiTrace(row: AiTraceRow): void {
  try {
    run(`INSERT INTO ai_traces(job_id, task_id, task_title, mode, question_index, question_id, question_type, question_title,
        options_json, images_json, draft_answer, answer, raw_answer, model, reasoning, content, request_json, response_json,
        usage_json, finish_reason, error, created_at, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.job_id, row.task_id, row.task_title, row.mode, row.question_index, row.question_id, row.question_type, row.question_title,
      row.options_json, row.images_json, row.draft_answer, row.answer, row.raw_answer, row.model, row.reasoning, row.content,
      row.request_json, row.response_json, row.usage_json, row.finish_reason, row.error, row.created_at, row.duration_ms);
  } catch (error) {
    console.error('[ai-trace] 写入失败', (error as Error).message);
  }
}
