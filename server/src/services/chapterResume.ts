import { all, get, run } from '../db.ts';
import { nowIso } from '../time.ts';
import type { ChapterPointResult } from './chapterProgress.ts';

export interface StoredPointState {
  point_key: string;
  status: string;
  message: string;
  attempts: number;
}

/** 读取某个章节任务已记录的任务点状态。 */
export function loadPointStates(taskId: string): Record<string, string> {
  const rows = all<StoredPointState>('SELECT point_key, status, message, attempts FROM chapter_points WHERE task_id = ?', taskId);
  return Object.fromEntries(rows.map((row) => [row.point_key, row.status]));
}

/** 写入单个任务点状态；attempts 累加，便于观察反复失败的点。 */
export function savePointState(taskId: string, result: ChapterPointResult): void {
  run(
    `INSERT INTO chapter_points(task_id, point_key, label, status, message, attempts, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(task_id, point_key) DO UPDATE SET
       label = excluded.label, status = excluded.status, message = excluded.message,
       attempts = chapter_points.attempts + 1, updated_at = excluded.updated_at`,
    taskId, result.key, result.label, result.outcome, (result.message || '').slice(0, 300),
    nowIso(),
  );
}

/** 任务重新同步为未完成时清空记录，避免沿用过期断点。 */
export function clearPointStates(taskId: string): void {
  run('DELETE FROM chapter_points WHERE task_id = ?', taskId);
}
