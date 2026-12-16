import { createRequire } from 'node:module';
import { DB_PATH } from './config.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => any };

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS courses (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'chaoxing',
      source_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      name TEXT NOT NULL,
      teacher TEXT DEFAULT '',
      cpi TEXT DEFAULT '',
      enc TEXT DEFAULT '',
      cover_url TEXT DEFAULT '',
      color TEXT DEFAULT '#1B4DFF',
      task_total INTEGER NOT NULL DEFAULT 0,
      task_done INTEGER NOT NULL DEFAULT 0,
      progress REAL NOT NULL DEFAULT 0,
      auto_plan_enabled INTEGER NOT NULL DEFAULT 0,
      course_rank INTEGER,
      rank_total INTEGER,
      rank_task_done INTEGER,
      rank_task_total INTEGER,
      rank_discussions INTEGER,
      rank_visits INTEGER,
      rank_study_days INTEGER,
      rank_updated_at TEXT,
      hidden INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT,
      raw TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(source, source_id, class_id)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'chaoxing',
      source_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      subtype TEXT DEFAULT '',
      course_id TEXT,
      course_name TEXT DEFAULT '',
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      status TEXT DEFAULT '',
      score REAL,
      deadline TEXT,
      start_at TEXT,
      completed INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT,
      completion_source TEXT DEFAULT 'source',
      active INTEGER NOT NULL DEFAULT 1,
      ignored INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 0,
      estimated_minutes INTEGER NOT NULL DEFAULT 45,
      url TEXT DEFAULT '',
      detail_url TEXT DEFAULT '',
      parent_id TEXT,
      raw TEXT DEFAULT '',
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      synced_at TEXT NOT NULL,
      UNIQUE(source, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_deadline ON tasks(deadline);
    CREATE INDEX IF NOT EXISTS idx_tasks_kind ON tasks(kind);
    CREATE INDEX IF NOT EXISTS idx_tasks_course ON tasks(course_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_active ON tasks(active, completed, ignored);

    CREATE TABLE IF NOT EXISTS timetable (
      id TEXT PRIMARY KEY,
      course_name TEXT NOT NULL,
      teacher TEXT DEFAULT '',
      room TEXT DEFAULT '',
      day_of_week INTEGER NOT NULL,
      start_period INTEGER NOT NULL,
      end_period INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      weeks TEXT DEFAULT '[]',
      campus TEXT DEFAULT '',
      raw TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_timetable_day ON timetable(day_of_week);

    CREATE TABLE IF NOT EXISTS time_blocks (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'study',
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      locked INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'auto',
      explanation TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_blocks_start ON time_blocks(start_at);
    CREATE INDEX IF NOT EXISTS idx_blocks_task ON time_blocks(task_id);

    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL DEFAULT 'full',
      status TEXT NOT NULL DEFAULT 'running',
      started_at TEXT NOT NULL,
      finished_at TEXT,
      stats TEXT DEFAULT '{}',
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS automation_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      progress INTEGER NOT NULL DEFAULT 0,
      message TEXT DEFAULT '',
      log TEXT DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL DEFAULT 'info',
      title TEXT NOT NULL,
      body TEXT DEFAULT '',
      task_id TEXT,
      created_at TEXT NOT NULL,
      read_at TEXT,
      meta TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS reminder_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      task_id TEXT,
      channel TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      sent_at TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      meta TEXT DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS ai_traces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER,
      task_id TEXT,
      task_title TEXT,
      mode TEXT NOT NULL DEFAULT 'answer',
      question_index INTEGER,
      question_id TEXT,
      question_type TEXT,
      question_title TEXT,
      options_json TEXT DEFAULT '[]',
      images_json TEXT DEFAULT '[]',
      draft_answer TEXT,
      answer TEXT,
      raw_answer TEXT,
      model TEXT,
      reasoning TEXT DEFAULT '',
      content TEXT DEFAULT '',
      request_json TEXT DEFAULT '',
      response_json TEXT DEFAULT '',
      usage_json TEXT DEFAULT '{}',
      finish_reason TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ai_traces_task ON ai_traces(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_ai_traces_job ON ai_traces(job_id, id);

    CREATE TABLE IF NOT EXISTS ai_transcriptions (
      task_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      image_fingerprint TEXT NOT NULL,
      transcription TEXT NOT NULL,
      model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, question_id, image_fingerprint)
    );
  `);

  // 旧版本数据库升级
  const addMissingColumns = (table: string, columns: Array<[string, string]>) => {
    const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name));
    for (const [name, ddl] of columns) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
  };
  addMissingColumns('courses', [
    ['auto_plan_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['course_rank', 'INTEGER'],
    ['rank_total', 'INTEGER'],
    ['rank_task_done', 'INTEGER'],
    ['rank_task_total', 'INTEGER'],
    ['rank_discussions', 'INTEGER'],
    ['rank_visits', 'INTEGER'],
    ['rank_study_days', 'INTEGER'],
    ['rank_updated_at', 'TEXT'],
  ]);
  addMissingColumns('tasks', [['score', 'REAL']]);

  // 任务已经完成时，旧的人工/失败/取消提示不应继续挂在“当前队列”里。
  db.prepare(`
    UPDATE automation_jobs
    SET status = 'superseded', message = '任务已完成，历史提示自动关闭',
        finished_at = COALESCE(finished_at, ?)
    WHERE status IN ('manual_required', 'failed', 'awaiting_submit', 'cancelled')
      AND task_id IN (SELECT id FROM tasks WHERE completed = 1)
  `).run(new Date().toISOString());

  // 同一任务只保留最新一条“需要人工”，旧提示归档，避免重复挂起。
  db.prepare(`
    UPDATE automation_jobs
    SET status = 'superseded', message = '同一任务已有更新的处理记录',
        finished_at = COALESCE(finished_at, ?)
    WHERE status = 'manual_required' AND task_id IS NOT NULL
      AND id NOT IN (
        SELECT MAX(id) FROM automation_jobs
        WHERE status = 'manual_required' AND task_id IS NOT NULL
        GROUP BY task_id
      )
  `).run(new Date().toISOString());
}

initDb();

export function getSetting<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try { return JSON.parse(row.value) as T; } catch { return fallback; }
}

export function setSetting(key: string, value: unknown): void {
  db.prepare(`
    INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), new Date().toISOString());
}

export function all<T = any>(sql: string, ...params: any[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function get<T = any>(sql: string, ...params: any[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: any[]): { changes: number; lastInsertRowid: number | bigint } {
  return db.prepare(sql).run(...params);
}

/**
 * 一个任务有了更新、更成功的结果后，把同一任务旧的待人工/失败/待提交/取消记录归档，
 * 避免“已经解决的事情”继续挂在当前队列里。保留 keepJobId 对应的当前任务。
 */
export function resolveStaleAutomationJobs(taskId: string, keepJobId?: number, reason = '已由后续成功任务解决'): number {
  const now = new Date().toISOString();
  const params: any[] = [reason, now, taskId];
  let sql = `UPDATE automation_jobs
    SET status = 'superseded', message = ?, finished_at = COALESCE(finished_at, ?)
    WHERE task_id = ? AND status IN ('manual_required', 'failed', 'awaiting_submit', 'cancelled')`;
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
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function logActivity(type: string, message: string, meta: unknown = {}): void {
  run('INSERT INTO activity_log(type, message, created_at, meta) VALUES (?, ?, ?, ?)',
    type, message, new Date().toISOString(), JSON.stringify(meta));
}
