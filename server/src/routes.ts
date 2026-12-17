import crypto from 'node:crypto';
import { Router } from 'express';
import { all, get, run, setSetting, getSetting, logActivity, resolveStaleAutomationJobs } from './db.ts';
import { bindChaoxingAccount, importCookie, getAccountStatus, createQrLogin, pollQrLogin, cancelQrLogin } from './services/session.ts';
import { syncAll, getSyncStatus } from './services/sync.ts';
import { buildAutoPlan, getAvailability, getPlannerSummary, defaultAvailability } from './services/planner.ts';
import { enqueueAllChapters, enqueueTask, submitHomeworkDirect } from './services/automation.ts';
import {
  notificationChannels, getNotificationSettings, saveNotificationSettings, notifyInApp, sendOutbound,
} from './services/notifier.ts';
import { vault } from './vault.ts';
import { addDays, endOfLocalDayIso, localDateKey, localDateTime, nowIso, startOfLocalDayIso } from './time.ts';
import { APP_NAME, APP_VERSION } from './config.ts';
import type { TaskRow, CourseRow } from './types.ts';

type Handler = (req: any, res: any, next: any) => unknown | Promise<unknown>;
function route(fn: Handler) {
  return (req: any, res: any, next: any) => Promise.resolve(fn(req, res, next)).catch(next);
}

function taskPriorityScore(task: TaskRow): number {
  const now = Date.now();
  if (task.deadline) {
    const diff = new Date(task.deadline).getTime() - now;
    if (diff < 0) return 1000 + Math.min(500, Math.abs(diff) / 3_600_000);
    if (diff <= 3 * 3_600_000) return 900;
    if (diff <= 12 * 3_600_000) return 820;
    if (diff <= 24 * 3_600_000) return 760;
    if (diff <= 72 * 3_600_000) return 640;
    return 500 - Math.min(300, diff / 86_400_000);
  }
  const weights: Record<string, number> = { exam: 130, homework: 110, activity: 90, live: 80, chapter: 60, discussion: 35, notice: 20, todo: 50 };
  return (weights[task.kind] || 40) + (task.pinned ? 80 : 0);
}

function decorateTask(task: TaskRow): any {
  const now = Date.now();
  const due = task.deadline ? new Date(task.deadline).getTime() : null;
  return {
    ...task,
    completed: Boolean(task.completed), active: Boolean(task.active), ignored: Boolean(task.ignored), pinned: Boolean(task.pinned),
    overdue: Boolean(due != null && due < now && !task.completed),
    dueSoon: Boolean(due != null && due >= now && due - now <= 24 * 3_600_000),
    dueWithin72h: Boolean(due != null && due >= now && due - now <= 72 * 3_600_000),
    priorityScore: taskPriorityScore(task),
  };
}

function listTasks(query: any): TaskRow[] {
  const clauses = ["source IN ('chaoxing','manual')"];
  const params: any[] = [];
  const status = String(query.status || 'active');
  if (status === 'active') clauses.push('active = 1 AND completed = 0 AND ignored = 0');
  else if (status === 'inbox') clauses.push('active = 1 AND completed = 0');
  else if (status === 'ignored') clauses.push('ignored = 1');
  else if (status === 'completed') clauses.push('completed = 1');
  if (query.kind) {
    const kinds = String(query.kind).split(',').filter(Boolean);
    if (kinds.length) { clauses.push(`kind IN (${kinds.map(() => '?').join(',')})`); params.push(...kinds); }
  }
  if (query.courseId) { clauses.push('course_id = ?'); params.push(query.courseId); }
  if (query.date) {
    clauses.push('((deadline >= ? AND deadline <= ?) OR (start_at >= ? AND start_at <= ?))');
    params.push(startOfLocalDayIso(String(query.date)), endOfLocalDayIso(String(query.date)), startOfLocalDayIso(String(query.date)), endOfLocalDayIso(String(query.date)));
  }
  if (query.q) {
    clauses.push('(title LIKE ? OR course_name LIKE ? OR description LIKE ?)');
    const q = `%${String(query.q)}%`;
    params.push(q, q, q);
  }
  const limit = Math.min(2000, Math.max(1, Number(query.limit) || 500));
  const rows = all<TaskRow>(`SELECT * FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY (deadline IS NULL) ASC, deadline ASC, priority DESC, id ASC LIMIT ${limit}`, ...params);
  return rows;
}

function parseJsonSetting<T>(key: string, fallback: T): T { return getSetting<T>(key, fallback); }

function dueOnDateKey(iso: string | null, dateKey: string): boolean {
  return Boolean(iso && localDateKey(new Date(iso)) === dateKey);
}

export const api = Router();

api.get('/health', (_req, res) => {
  res.json({ ok: true, name: APP_NAME, version: APP_VERSION, time: nowIso(), timezone: 'Asia/Shanghai' });
});

/* ------------------------------- account ------------------------------- */
api.get('/account', (_req, res) => {
  res.json({ ...getAccountStatus(), vault: vault.snapshotMasked() });
});

api.post('/account/login', route(async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username || !password) return res.status(400).json({ error: '请输入学习通账号和密码' });
  const client = await bindChaoxingAccount(username, password);
  res.json({ ok: true, username, uid: client.uid, message: '登录成功，已加密保存并开始同步' });
}));

api.post('/account/cookie', route(async (req, res) => {
  const cookie = String(req.body?.cookie || '').trim();
  if (!cookie) return res.status(400).json({ error: '请粘贴 Cookie' });
  const client = await importCookie(cookie);
  res.json({ ok: true, uid: client.uid, message: 'Cookie 可用，已安全保存' });
}));

api.post('/account/qrcode', route(async (_req, res) => {
  res.json(await createQrLogin());
}));

api.get('/account/qrcode/:id', route(async (req, res) => {
  res.json(await pollQrLogin(String(req.params.id)));
}));

api.delete('/account/qrcode/:id', (req, res) => {
  cancelQrLogin(String(req.params.id));
  res.json({ ok: true });
});

api.post('/account/logout', (_req, res) => {
  vault.delete('chaoxingCookies');
  vault.delete('chaoxingAccount');
  logActivity('account', '已退出学习通绑定');
  res.json({ ok: true });
});

/* -------------------------------- sync -------------------------------- */
api.post('/sync', route(async (req, res) => {
  if (req.query.wait === '1') {
    const summary = await syncAll('manual');
    return res.json(summary);
  }
  void syncAll('manual').catch((e) => console.error('[sync]', e));
  res.status(202).json({ started: true });
}));

api.get('/sync/status', (_req, res) => {
  const status = getSyncStatus();
  const runs = all('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 12').map((r: any) => ({
    ...r, stats: (() => { try { return JSON.parse(r.stats || '{}'); } catch { return {}; } })(),
  }));
  res.json({ ...status, runs });
});

/* ------------------------------ dashboard ------------------------------ */
api.get('/dashboard', (_req, res) => {
  const now = new Date();
  const today = localDateKey(now);
  const dayStart = startOfLocalDayIso(today);
  const dayEnd = endOfLocalDayIso(today);
  const nowMs = now.getTime();
  const active = all<TaskRow>(`SELECT * FROM tasks WHERE active = 1 AND completed = 0 AND ignored = 0`).map(decorateTask);
  const overdue = active.filter((t) => t.overdue);
  const dueToday = active.filter((t) => !t.overdue && dueOnDateKey(t.deadline, today));
  const due72 = active.filter((t) => t.dueWithin72h);
  const blocks = all<any>(`SELECT * FROM time_blocks WHERE start_at <= ? AND end_at >= ? AND status != 'cancelled' ORDER BY start_at`, dayEnd, dayStart);
  const taskMap = new Map(active.map((t) => [t.id, t]));
  const todayBlocks = blocks.map((b) => ({ ...b, task: b.task_id ? taskMap.get(b.task_id) || null : null }));
  const meta = parseJsonSetting<any>('timetableMeta', null);
  const jsDow = now.getUTCDay();
  const cxDow = jsDow === 0 ? 7 : jsDow;
  const lessons = all<any>('SELECT * FROM timetable WHERE day_of_week = ? ORDER BY start_time', cxDow).filter((l) => {
    try { const weeks = JSON.parse(l.weeks || '[]'); return !meta?.currentWeek || !weeks.length || weeks.includes(Number(meta.currentWeek)); } catch { return true; }
  });
  const byKind: Record<string, number> = {};
  for (const t of active) byKind[t.kind] = (byKind[t.kind] || 0) + 1;
  const completedToday = all<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE completed = 1 AND completed_at >= ? AND completed_at <= ?", dayStart, dayEnd)[0]?.n || 0;
  const courses = all<{ n: number }>("SELECT COUNT(*) AS n FROM courses WHERE hidden = 0 AND source_id != ''")[0]?.n || 0;
  const focus = [...active].sort((a, b) => b.priorityScore - a.priorityScore).slice(0, 5);
  const upcoming = active.filter((t) => t.deadline && new Date(t.deadline).getTime() >= nowMs)
    .sort((a, b) => new Date(a.deadline!).getTime() - new Date(b.deadline!).getTime()).slice(0, 8);
  const unread = get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL')?.n || 0;
  const recentCompleted = all<TaskRow>('SELECT * FROM tasks WHERE completed = 1 ORDER BY completed_at DESC LIMIT 4').map(decorateTask);
  res.json({
    date: today, now: now.toISOString(), localNow: localDateTime(now), stats: {
      active: active.length, overdue: overdue.length, dueToday: dueToday.length, due72h: due72.length,
      completedToday, courses, focusCount: focus.length, unread, todayBlocks: todayBlocks.length, todayClasses: lessons.length,
      byKind,
    },
    focus, upcoming, todayBlocks, todayClasses: lessons, recentCompleted,
    nextDeadline: upcoming[0] || null,
    timetableMeta: meta,
  });
});

/* -------------------------------- tasks -------------------------------- */
api.get('/tasks', (req, res) => {
  res.json({ tasks: listTasks(req.query).map(decorateTask), total: listTasks({ ...req.query, limit: 2000 }).length });
});

api.get('/tasks/:id', (req, res) => {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const blocks = all<any>('SELECT * FROM time_blocks WHERE task_id = ? ORDER BY start_at', task.id);
  const jobs = all<any>('SELECT * FROM automation_jobs WHERE task_id = ? ORDER BY id DESC LIMIT 6', task.id);
  const aiTraces = all<any>(`SELECT id, job_id, mode, question_index, question_id, question_type,
      substr(question_title, 1, 260) AS question_title, substr(draft_answer, 1, 120) AS draft_answer,
      substr(answer, 1, 320) AS answer, model, error, created_at, duration_ms
    FROM ai_traces WHERE task_id = ? ORDER BY id DESC LIMIT 200`, task.id);
  res.json({ task: decorateTask(task), blocks, jobs, aiTraces });
});

api.get('/ai-traces/:id', (req, res) => {
  const trace = get<any>('SELECT * FROM ai_traces WHERE id = ?', req.params.id);
  if (!trace) return res.status(404).json({ error: 'AI 记录不存在' });
  res.json(trace);
});

api.post('/tasks', (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) return res.status(400).json({ error: '任务标题不能为空' });
  const id = `local:${crypto.randomUUID()}`;
  const now = nowIso();
  const deadline = req.body?.deadline ? new Date(req.body.deadline).toISOString() : null;
  run(`INSERT INTO tasks(id, source, source_id, kind, subtype, course_id, course_name, title, description, status, deadline, start_at, completed, active, ignored, pinned, priority, estimated_minutes, url, detail_url, raw, first_seen_at, last_seen_at, synced_at)
       VALUES (?, 'manual', ?, 'todo', 'manual', ?, ?, ?, ?, '待办', ?, NULL, 0, 1, 0, ?, ?, ?, '', '', '{}', ?, ?, ?)`,
    id, id, req.body?.courseId || null, req.body?.courseName || '手动待办', title, req.body?.description || '',
    deadline, req.body?.pinned ? 1 : 0, Number(req.body?.priority || 0), Math.max(10, Math.min(600, Number(req.body?.estimated_minutes || 30))), now, now, now);
  if (getSetting<boolean>('autoPlanEnabled', true)) buildAutoPlan({ trigger: '新增待办' });
  res.status(201).json({ task: decorateTask(get<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)!) });
});

api.patch('/tasks/:id', (req, res) => {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const body = req.body || {};
  const fields: string[] = []; const params: any[] = [];
  if ('completed' in body) {
    const done = body.completed ? 1 : 0;
    fields.push('completed = ?', 'completed_at = ?', 'completion_source = ?', 'active = ?');
    params.push(done, done ? nowIso() : null, done ? 'manual' : 'source', task.kind === 'todo' ? 1 : (done ? 0 : 1));
    if (done) run("UPDATE time_blocks SET status = 'done', updated_at = ? WHERE task_id = ? AND status = 'planned'", nowIso(), task.id);
  }
  if ('ignored' in body) { fields.push('ignored = ?'); params.push(body.ignored ? 1 : 0); }
  if ('pinned' in body) { fields.push('pinned = ?'); params.push(body.pinned ? 1 : 0); }
  if ('priority' in body) { fields.push('priority = ?'); params.push(Number(body.priority) || 0); }
  if ('estimated_minutes' in body) { fields.push('estimated_minutes = ?'); params.push(Math.max(5, Math.min(600, Number(body.estimated_minutes) || 30))); }
  if ('deadline' in body) {
    const d = body.deadline ? new Date(body.deadline) : null;
    if (d && Number.isNaN(d.getTime())) return res.status(400).json({ error: '截止时间格式不正确' });
    fields.push('deadline = ?'); params.push(d ? d.toISOString() : null);
  }
  if ('title' in body && task.source === 'manual') {
    const t = String(body.title || '').trim(); if (!t) return res.status(400).json({ error: '标题不能为空' });
    fields.push('title = ?'); params.push(t);
  }
  if (fields.length === 0) return res.json({ task: decorateTask(task) });
  params.push(task.id);
  run(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`, ...params);
  if ('completed' in body && body.completed) resolveStaleAutomationJobs(task.id, undefined, '任务已完成，历史提示自动关闭');
  if (('completed' in body || 'deadline' in body || 'estimated_minutes' in body) && getSetting<boolean>('autoPlanEnabled', true)) {
    buildAutoPlan({ trigger: '任务变更' });
  }
  res.json({ task: decorateTask(get<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!) });
});

/* ------------------------------- courses ------------------------------- */
api.get('/courses', (_req, res) => {
  const courses = all<any>(`
    SELECT c.*,
      (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id AND t.active = 1 AND t.completed = 0 AND t.ignored = 0) AS pending_count,
      (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id AND t.completed = 1) AS completed_count,
      (SELECT MIN(t.deadline) FROM tasks t WHERE t.course_id = c.id AND t.active = 1 AND t.completed = 0 AND t.ignored = 0 AND t.deadline IS NOT NULL) AS next_deadline
    FROM courses c WHERE c.hidden = 0 ORDER BY pending_count DESC, c.name ASC
  `);
  res.json({ courses });
});

api.get('/courses/:id', (req, res) => {
  const course = get<CourseRow>('SELECT * FROM courses WHERE id = ?', req.params.id);
  if (!course) return res.status(404).json({ error: '课程不存在' });
  const tasks = all<TaskRow>('SELECT * FROM tasks WHERE course_id = ? ORDER BY active DESC, (deadline IS NULL), deadline ASC', course.id).map(decorateTask);
  const timetable = all<any>('SELECT * FROM timetable WHERE course_name = ? ORDER BY day_of_week, start_time', course.name);
  res.json({ course, tasks, timetable });
});

api.patch('/courses/:id', (req, res) => {
  const course = get<CourseRow>('SELECT * FROM courses WHERE id = ?', req.params.id);
  if (!course) return res.status(404).json({ error: '课程不存在' });
  const enabled = Boolean(req.body?.autoPlanEnabled);
  run('UPDATE courses SET auto_plan_enabled = ? WHERE id = ?', enabled ? 1 : 0, course.id);
  const result = getSetting<boolean>('autoPlanEnabled', true)
    ? buildAutoPlan({ trigger: enabled ? '开启课程自动排程' : '关闭课程自动排程' })
    : null;
  logActivity('planner', `${enabled ? '开启' : '关闭'}《${course.name}》的自动排程`);
  res.json({ course: get<CourseRow>('SELECT * FROM courses WHERE id = ?', course.id), result });
});

/* ------------------------------ timetable ------------------------------ */
api.get('/timetable', (_req, res) => {
  const lessons = all<any>('SELECT * FROM timetable ORDER BY day_of_week, start_time').map((l) => ({
    ...l, weeks: (() => { try { return JSON.parse(l.weeks || '[]'); } catch { return []; } })(),
  }));
  res.json({ lessons, meta: getSetting('timetableMeta', null) });
});

/* -------------------------------- calendar ------------------------------ */
api.get('/calendar', (req, res) => {
  const month = String(req.query.month || localDateKey().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month 格式需为 YYYY-MM' });
  const start = new Date(`${month}-01T00:00:00+08:00`);
  const [y, m] = month.split('-').map(Number);
  const nextMonth = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  const end = new Date(`${nextMonth}-01T00:00:00+08:00`);
  const tasks = all<TaskRow>(`
    SELECT * FROM tasks WHERE (active = 1 OR completed = 1) AND (
      (deadline IS NOT NULL AND deadline >= ? AND deadline < ?) OR
      (start_at IS NOT NULL AND start_at >= ? AND start_at < ?)
    ) ORDER BY COALESCE(start_at, deadline) ASC
  `, start.toISOString(), end.toISOString(), start.toISOString(), end.toISOString()).map(decorateTask);
  const blocks = all<any>('SELECT * FROM time_blocks WHERE start_at >= ? AND start_at < ? AND status != \'cancelled\' ORDER BY start_at', start.toISOString(), end.toISOString());
  res.json({ month, start: start.toISOString(), end: end.toISOString(), tasks, blocks });
});

/* --------------------------------- blocks ------------------------------- */
api.get('/blocks', (req, res) => {
  const from = req.query.from ? new Date(String(req.query.from)).toISOString() : startOfLocalDayIso(localDateKey());
  const to = req.query.to ? new Date(String(req.query.to)).toISOString() : new Date(new Date(from).getTime() + 15 * 86_400_000).toISOString();
  const blocks = all<any>(`SELECT b.*, t.title AS task_title, t.course_name, t.kind AS task_kind
    FROM time_blocks b LEFT JOIN tasks t ON t.id = b.task_id
    WHERE b.start_at < ? AND b.end_at > ? AND b.status != 'cancelled' ORDER BY b.start_at`, to, from);
  res.json({ blocks });
});

api.post('/blocks', (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) return res.status(400).json({ error: '标题不能为空' });
  const start = new Date(req.body?.start_at); const end = new Date(req.body?.end_at);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return res.status(400).json({ error: '时间范围不正确' });
  const id = `blk:${crypto.randomUUID()}`; const now = nowIso();
  run(`INSERT INTO time_blocks(id, task_id, title, kind, start_at, end_at, minutes, status, locked, source, explanation, created_at, updated_at)
       VALUES (?, ?, ?, 'manual', ?, ?, ?, 'planned', 1, 'manual', '手动安排', ?, ?)`,
    id, req.body?.taskId || null, title, start.toISOString(), end.toISOString(), Math.round((end.getTime() - start.getTime()) / 60000), now, now);
  res.status(201).json({ block: get<any>('SELECT * FROM time_blocks WHERE id = ?', id) });
});

api.patch('/blocks/:id', (req, res) => {
  const block = get<any>('SELECT * FROM time_blocks WHERE id = ?', req.params.id);
  if (!block) return res.status(404).json({ error: '时间块不存在' });
  const body = req.body || {}; const fields: string[] = []; const params: any[] = [];
  if ('status' in body) { fields.push('status = ?'); params.push(String(body.status)); }
  if ('locked' in body) { fields.push('locked = ?'); params.push(body.locked ? 1 : 0); }
  if ('start_at' in body || 'end_at' in body) {
    const start = new Date(body.start_at || block.start_at); const end = new Date(body.end_at || block.end_at);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return res.status(400).json({ error: '时间范围不正确' });
    fields.push('start_at = ?', 'end_at = ?', 'minutes = ?', 'status = ?', 'source = ?');
    params.push(start.toISOString(), end.toISOString(), Math.round((end.getTime() - start.getTime()) / 60000), 'planned', 'manual');
  }
  if (!fields.length) return res.json({ block });
  fields.push('updated_at = ?'); params.push(nowIso(), block.id);
  run(`UPDATE time_blocks SET ${fields.join(', ')} WHERE id = ?`, ...params);
  res.json({ block: get<any>('SELECT * FROM time_blocks WHERE id = ?', block.id) });
});

api.delete('/blocks/:id', (req, res) => {
  run('DELETE FROM time_blocks WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

/* -------------------------------- planner ------------------------------- */
api.get('/planner', (_req, res) => {
  const avail = getAvailability();
  const meta = getSetting<any>('plannerMeta', {});
  const from = nowIso();
  const to = new Date(Date.now() + avail.horizonDays * 86_400_000).toISOString();
  const blocks = all<any>(`SELECT b.*, t.title AS task_title, t.course_name, t.kind AS task_kind
    FROM time_blocks b LEFT JOIN tasks t ON t.id = b.task_id
    WHERE b.start_at < ? AND b.end_at > ? AND b.status != 'cancelled' ORDER BY b.start_at`, to, from);
  const unscheduled = all<TaskRow>(`SELECT t.* FROM tasks t
    JOIN courses c ON c.id = t.course_id AND c.hidden = 0 AND c.auto_plan_enabled = 1
    WHERE t.active = 1 AND t.completed = 0 AND t.ignored = 0 AND t.id NOT IN
    (SELECT DISTINCT task_id FROM time_blocks WHERE task_id IS NOT NULL AND status != 'cancelled')
    ORDER BY (t.deadline IS NULL), t.deadline ASC`).map(decorateTask);
  const enabledCourses = get<{ n: number }>('SELECT COUNT(*) AS n FROM courses WHERE hidden = 0 AND auto_plan_enabled = 1')?.n || 0;
  const totalCourses = get<{ n: number }>('SELECT COUNT(*) AS n FROM courses WHERE hidden = 0')?.n || 0;
  res.json({ settings: avail, meta, blocks, unscheduled, autoPlanEnabled: getSetting('autoPlanEnabled', true), enabledCourses, totalCourses });
});

api.put('/planner/settings', (req, res) => {
  const current = getAvailability(); const body = req.body || {};
  const next: any = { ...current };
  for (const key of ['horizonDays', 'maxDailyStudyMinutes', 'blockMinutes', 'shortBlockMinutes', 'breakMinutes', 'autoPlanEnabled'] as const) {
    if (key in body) next[key] = typeof current[key] === 'boolean' ? Boolean(body[key]) : Number(body[key]);
  }
  if (Number.isFinite(next.horizonDays)) next.horizonDays = Math.max(1, Math.min(45, next.horizonDays));
  if (Number.isFinite(next.maxDailyStudyMinutes)) next.maxDailyStudyMinutes = Math.max(30, Math.min(720, next.maxDailyStudyMinutes));
  if (Number.isFinite(next.blockMinutes)) next.blockMinutes = Math.max(20, Math.min(120, next.blockMinutes));
  if (Number.isFinite(next.breakMinutes)) next.breakMinutes = Math.max(0, Math.min(30, next.breakMinutes));
  if (body.days && typeof body.days === 'object') {
    next.days = { ...current.days };
    for (const [dow, slots] of Object.entries(body.days)) {
      if (!/^[0-6]$/.test(dow) || !Array.isArray(slots)) continue;
      next.days[dow] = slots.map((s: any) => ({ start: String(s.start || '00:00').slice(0, 5), end: String(s.end || '00:00').slice(0, 5) }))
        .filter((s: any) => /^\d{2}:\d{2}$/.test(s.start) && /^\d{2}:\d{2}$/.test(s.end) && s.end > s.start);
    }
  }
  setSetting('availability', next);
  if ('autoPlanEnabled' in body) setSetting('autoPlanEnabled', Boolean(body.autoPlanEnabled));
  const result = getSetting<boolean>('autoPlanEnabled', true) ? buildAutoPlan({ trigger: '更新可用时间' }) : null;
  res.json({ settings: next, result });
});

api.post('/planner/run', (_req, res) => {
  res.json(buildAutoPlan({ trigger: '手动重排' }));
});

/* ------------------------------- automation ----------------------------- */
api.get('/automation/jobs', (_req, res) => {
  const jobs = all<any>(`SELECT j.*, t.course_name, t.kind AS task_kind, t.url AS task_url
    FROM automation_jobs j LEFT JOIN tasks t ON t.id = j.task_id
    WHERE j.status IN ('running','queued','failed','manual_required','awaiting_submit')
       OR j.id IN (SELECT id FROM automation_jobs ORDER BY id DESC LIMIT 100)
    ORDER BY j.id DESC`);
  res.json({ jobs });
});

api.post('/automation/enqueue', (req, res) => {
  if (req.body?.allChapters) {
    const courseId = req.body?.courseId ? String(req.body.courseId) : undefined;
    const count = enqueueAllChapters(courseId);
    return res.status(202).json({ queued: count });
  }
  const taskId = String(req.body?.taskId || '');
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  if (task.completed) return res.status(409).json({ error: '任务已完成，无需再次处理' });
  const action = String(req.body?.action || '');
  if (action === 'check' && task.kind !== 'homework') return res.status(400).json({ error: '只有作业支持检查草稿' });
  if (action === 'submit' && task.kind !== 'homework') return res.status(400).json({ error: '只有作业支持从草稿提交' });
  const kind = action === 'check' ? 'homework_check' : action === 'submit' ? 'homework_submit' : task.kind;
  const id = enqueueTask(task.id, kind, task.title);
  res.status(202).json({ jobId: id });
});

api.post('/automation/homework/:taskId/submit', async (req, res) => {
  try {
    const result = await submitHomeworkDirect(String(req.params.taskId));
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

api.post('/automation/jobs/:id/cancel', (req, res) => {
  const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (job.status === 'queued') {
    run("UPDATE automation_jobs SET status = 'cancelled', finished_at = ? WHERE id = ?", nowIso(), job.id);
    return res.json({ ok: true });
  }
  res.status(409).json({ error: '正在执行的任务无法中途取消，请等待当前步骤结束' });
});

/* ------------------------------ notifications -------------------------- */
api.get('/notifications', (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const notifications = all<any>('SELECT * FROM notifications ORDER BY id DESC LIMIT ?', limit);
  const unread = get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL')?.n || 0;
  res.json({ notifications, unread });
});

api.post('/notifications/read', (req, res) => {
  if (req.body?.all) run('UPDATE notifications SET read_at = ? WHERE read_at IS NULL', nowIso());
  else if (Array.isArray(req.body?.ids)) for (const id of req.body.ids) run('UPDATE notifications SET read_at = ? WHERE id = ?', nowIso(), id);
  else if (req.body?.id) run('UPDATE notifications SET read_at = ? WHERE id = ?', nowIso(), req.body.id);
  res.json({ ok: true });
});

api.delete('/notifications/:id', (req, res) => { run('DELETE FROM notifications WHERE id = ?', req.params.id); res.json({ ok: true }); });

/* -------------------------------- settings ----------------------------- */
api.get('/settings', (_req, res) => {
  const ai = vault.get<any>('ai', {});
  const ns = getNotificationSettings();
  res.json({
    ai: { enabled: Boolean(ai.enabled), endpoint: ai.endpoint || '', model: ai.model || '', autoSubmit: Boolean(ai.autoSubmit), hasApiKey: Boolean(ai.apiKey) },
    notifications: {
      desktop: ns.desktop, hasServerChanKey: Boolean(ns.serverChanKey), hasWecomWebhook: Boolean(ns.wecomWebhook),
      hasQmsgKey: Boolean(ns.qmsgKey), qmsgType: ns.qmsgType, hasWebhook: Boolean(ns.webhook),
      email: { enabled: ns.email.enabled, host: ns.email.host, port: ns.email.port, secure: ns.email.secure, user: ns.email.user, to: ns.email.to, hasPass: Boolean(ns.email.pass) },
      quietStart: ns.quietStart, quietEnd: ns.quietEnd,
    },
    channels: notificationChannels(),
    general: {
      autoSyncEnabled: getSetting('autoSyncEnabled', true),
      autoPlanEnabled: getSetting('autoPlanEnabled', true),
      syncNotices: getSetting('syncNotices', true),
      syncIntervalMinutes: getSetting('syncIntervalMinutes', 30),
      reminderOffsets: getSetting('reminderOffsets', [4320, 1440, 180, 60]),
    },
    account: getAccountStatus(),
  });
});

api.patch('/settings/ai', (req, res) => {
  const current = vault.get<any>('ai', {});
  const body = req.body || {};
  const next = { ...current };
  if ('enabled' in body) next.enabled = Boolean(body.enabled);
  if ('endpoint' in body) next.endpoint = String(body.endpoint || '').trim();
  if ('model' in body) next.model = String(body.model || '').trim();
  if ('autoSubmit' in body) next.autoSubmit = Boolean(body.autoSubmit);
  if ('apiKey' in body && String(body.apiKey || '').trim()) next.apiKey = String(body.apiKey).trim();
  if (body.clearApiKey) delete next.apiKey;
  vault.set('ai', next);
  res.json({ ok: true, ai: { enabled: Boolean(next.enabled), endpoint: next.endpoint || '', model: next.model || '', autoSubmit: Boolean(next.autoSubmit), hasApiKey: Boolean(next.apiKey) } });
});

api.patch('/settings/notifications', (req, res) => {
  const body = req.body || {};
  const current = getNotificationSettings();
  const next: any = { ...current };
  for (const k of ['desktop', 'qmsgType', 'quietStart', 'quietEnd'] as const) if (k in body) next[k] = body[k];
  if ('serverChanKey' in body && String(body.serverChanKey || '').trim()) next.serverChanKey = String(body.serverChanKey).trim();
  if ('wecomWebhook' in body && String(body.wecomWebhook || '').trim()) next.wecomWebhook = String(body.wecomWebhook).trim();
  if ('qmsgKey' in body && String(body.qmsgKey || '').trim()) next.qmsgKey = String(body.qmsgKey).trim();
  if ('webhook' in body && String(body.webhook || '').trim()) next.webhook = String(body.webhook).trim();
  if (body.email && typeof body.email === 'object') {
    const emailPatch: any = { ...body.email };
    const pass = typeof emailPatch.pass === 'string' ? emailPatch.pass.trim() : '';
    delete emailPatch.pass;
    delete emailPatch.hasPass;
    next.email = { ...current.email, ...emailPatch, ...(pass ? { pass } : {}) };
  }
  const saved = saveNotificationSettings(next);
  res.json({ ok: true, channels: notificationChannels(), settings: { desktop: saved.desktop, quietStart: saved.quietStart, quietEnd: saved.quietEnd } });
});

api.patch('/settings/general', (req, res) => {
  const body = req.body || {};
  for (const k of ['autoSyncEnabled', 'autoPlanEnabled', 'syncNotices']) if (k in body) setSetting(k, Boolean(body[k]));
  if ('syncIntervalMinutes' in body) setSetting('syncIntervalMinutes', Math.max(10, Math.min(240, Number(body.syncIntervalMinutes) || 30)));
  if (Array.isArray(body.reminderOffsets)) setSetting('reminderOffsets', body.reminderOffsets.map(Number).filter((n: number) => Number.isFinite(n) && n > 0));
  res.json({ ok: true });
});

api.post('/notifications/test', route(async (_req, res) => {
  const results = await sendOutbound('这是一条测试提醒', '课序已连接到你的提醒通道。', { urgent: true });
  notifyInApp('info', '测试通知已发送', '如果浏览器通知已授权，这里也会弹出一条。', null, 'system');
  res.json({ ok: true, results });
}));

api.get('/activity', (_req, res) => {
  res.json({ items: all('SELECT * FROM activity_log ORDER BY id DESC LIMIT 30') });
});
