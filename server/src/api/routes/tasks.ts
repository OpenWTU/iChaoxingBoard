import crypto from 'node:crypto';
import { Router } from 'express';
import { all, get, run, getSetting, resolveStaleAutomationJobs } from '../../db.ts';
import { buildAutoPlan } from '../../services/planner.ts';
import { nowIso } from '../../time.ts';
import type { TaskRow } from '../../types.ts';
import { decorateTask, listTasks, route } from '../shared.ts';
import { createTaskSchema, validateBody } from '../validate.ts';

export const tasksRouter = Router();
const router = tasksRouter;

router.get('/tasks', (req, res) => {
  res.json({ tasks: listTasks(req.query).map(decorateTask), total: listTasks({ ...req.query, limit: 2000 }).length });
});

router.get('/tasks/:id', (req, res) => {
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

router.get('/ai-traces/:id', (req, res) => {
  const trace = get<any>('SELECT * FROM ai_traces WHERE id = ?', req.params.id);
  if (!trace) return res.status(404).json({ error: 'AI 记录不存在' });
  res.json(trace);
});

router.post('/tasks', validateBody(createTaskSchema), (req, res) => {
  const title = String(req.body.title);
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

router.patch('/tasks/:id', (req, res) => {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const body = req.body || {};
  const fields: string[] = []; const params: any[] = [];
  let markBlocksDone = false;
  if ('deadline' in body) {
    const d = body.deadline ? new Date(body.deadline) : null;
    if (d && Number.isNaN(d.getTime())) return res.status(400).json({ error: '截止时间格式不正确' });
    fields.push('deadline = ?'); params.push(d ? d.toISOString() : null);
  }
  if ('title' in body && task.source === 'manual') {
    const t = String(body.title || '').trim(); if (!t) return res.status(400).json({ error: '标题不能为空' });
    fields.push('title = ?'); params.push(t);
  }
  if ('completed' in body) {
    const done = body.completed ? 1 : 0;
    fields.push('completed = ?', 'completed_at = ?', 'completion_source = ?', 'active = ?');
    params.push(done, done ? nowIso() : null, done ? 'manual' : 'source', task.kind === 'todo' ? 1 : (done ? 0 : 1));
    if (done) markBlocksDone = true;
  }
  if ('ignored' in body) { fields.push('ignored = ?'); params.push(body.ignored ? 1 : 0); }
  if ('pinned' in body) { fields.push('pinned = ?'); params.push(body.pinned ? 1 : 0); }
  if ('priority' in body) { fields.push('priority = ?'); params.push(Number(body.priority) || 0); }
  if ('estimated_minutes' in body) { fields.push('estimated_minutes = ?'); params.push(Math.max(5, Math.min(600, Number(body.estimated_minutes) || 30))); }
  if (fields.length === 0) return res.json({ task: decorateTask(task) });
  params.push(task.id);
  run(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`, ...params);
  if (markBlocksDone) run("UPDATE time_blocks SET status = 'done', updated_at = ? WHERE task_id = ? AND status = 'planned'", nowIso(), task.id);
  if ('completed' in body && body.completed) resolveStaleAutomationJobs(task.id, undefined, '任务已完成，历史提示自动关闭');
  if (('completed' in body || 'deadline' in body || 'estimated_minutes' in body) && getSetting<boolean>('autoPlanEnabled', true)) {
    buildAutoPlan({ trigger: '任务变更' });
  }
  res.json({ task: decorateTask(get<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!) });
});
