import { db } from './core/database.ts';
import { initializeDatabase } from './core/schema.ts';

initializeDatabase(db);


const stmtCache = new Map<string, ReturnType<typeof db.prepare>>();
const MAX_STMT_CACHE = 256;

function prepareCached(sql: string) {
  let stmt = stmtCache.get(sql);
  if (stmt) return stmt;
  stmt = db.prepare(sql);
  if (stmtCache.size >= MAX_STMT_CACHE) {
    const oldest = stmtCache.keys().next().value;
    if (oldest !== undefined) stmtCache.delete(oldest);
  }
  stmtCache.set(sql, stmt);
  return stmt;
}

function isSqliteBusy(error: unknown): boolean {
  return /database is locked|SQLITE_BUSY|database table is locked/i.test(String((error as any)?.message || error));
}

/** SQLite 忙碌时短暂重试：主路径已用 WAL+busy_timeout，这里兜底极端的锁竞争。 */
function withBusyRetry<T>(fn: () => T, attempts = 6): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return fn(); } catch (error) {
      lastError = error;
      if (!isSqliteBusy(error)) throw error;
      const end = Date.now() + 20 * (attempt + 1);
      while (Date.now() < end) { /* 同步忙等（仅数据库锁竞争时触发，几十毫秒级） */ }
    }
  }
  throw lastError;
}

export function getSetting<T>(key: string, fallback: T): T {
  const row = withBusyRetry(() => prepareCached('SELECT value FROM settings WHERE key = ?').get(key)) as { value: string } | undefined;
  if (!row) return fallback;
  try { return JSON.parse(row.value) as T; } catch { return fallback; }
}

export function setSetting(key: string, value: unknown): void {
  withBusyRetry(() => prepareCached(`
    INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), new Date().toISOString()));
}

export function all<T = any>(sql: string, ...params: any[]): T[] {
  return withBusyRetry(() => prepareCached(sql).all(...params)) as T[];
}

export function get<T = any>(sql: string, ...params: any[]): T | undefined {
  return withBusyRetry(() => prepareCached(sql).get(...params)) as T | undefined;
}

export function run(sql: string, ...params: any[]): { changes: number; lastInsertRowid: number | bigint } {
  return withBusyRetry(() => prepareCached(sql).run(...params));
}

/**
 * 一个任务有了更新、更成功的结果后，把同一任务旧的待人工/失败/待提交/取消记录归档，
 * 避免“已经解决的事情”继续挂在当前队列里。保留 keepJobId 对应的当前任务。
 */
export function resolveStaleAutomationJobs(taskId: string, keepJobId?: number, reason = '已由后续成功任务解决'): number {
  const now = new Date().toISOString();
  // 归档等待验证的旧任务时，同时取消对应的验证码弹窗，避免前端继续显示过期验证。
  const keepClause = keepJobId !== undefined ? ' AND job_id <> ?' : '';
  const cancelParams: any[] = [reason, now, taskId];
  if (keepJobId !== undefined) cancelParams.push(keepJobId);
  run(`UPDATE verification_sessions SET status = 'cancelled', message = ?, updated_at = ?
    WHERE status = 'pending' AND job_id IN (SELECT id FROM automation_jobs WHERE task_id = ? AND status = 'waiting_verification'${keepClause})`,
    ...cancelParams);
  const params: any[] = [reason, now, taskId];
  let sql = `UPDATE automation_jobs
    SET status = 'superseded', message = ?, finished_at = COALESCE(finished_at, ?)
    WHERE task_id = ? AND status IN ('manual_required', 'failed', 'awaiting_submit', 'cancelled', 'waiting_verification')`;
  if (keepJobId !== undefined) {
    sql += ' AND id <> ?';
    params.push(keepJobId);
  }
  return run(sql, ...params).changes;
}

export function resolveOlderManualJobs(taskId: string, keepJobId: number): number {
  const now = new Date().toISOString();
  return run(`UPDATE automation_jobs
    SET status = 'superseded', message = '同一任务已有更新的处理记录', finished_at = COALESCE(finished_at, ?)
    WHERE task_id = ? AND id <> ? AND status = 'manual_required'`,
    now, taskId, keepJobId).changes;
}

export function transaction<T>(fn: () => T): T {
  return withBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 已自动回滚 */ }
      throw error;
    }
  }, 4);
}

export function logActivity(type: string, message: string, meta: unknown = {}): void {
  run('INSERT INTO activity_log(type, message, created_at, meta) VALUES (?, ?, ?, ?)',
    type, message, new Date().toISOString(), JSON.stringify(meta));
}
