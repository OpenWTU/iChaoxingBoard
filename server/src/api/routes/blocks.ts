import crypto from 'node:crypto';
import { Router } from 'express';
import { all, get, run } from '../../db.ts';
import { localDateKey, nowIso, startOfLocalDayIso } from '../../time.ts';

export const blocksRouter = Router();
const router = blocksRouter;

const ALLOWED_BLOCK_STATUS = new Set(['planned', 'done', 'cancelled']);

router.get('/blocks', (req, res) => {
  let from: string;
  if (req.query.from) {
    const parsedFrom = new Date(String(req.query.from));
    if (Number.isNaN(parsedFrom.getTime())) return res.status(400).json({ error: 'from 时间格式不正确' });
    from = parsedFrom.toISOString();
  } else {
    from = startOfLocalDayIso(localDateKey());
  }
  let to: string;
  if (req.query.to) {
    const parsedTo = new Date(String(req.query.to));
    if (Number.isNaN(parsedTo.getTime())) return res.status(400).json({ error: 'to 时间格式不正确' });
    to = parsedTo.toISOString();
  } else {
    to = new Date(new Date(from).getTime() + 15 * 86_400_000).toISOString();
  }
  const blocks = all<any>(`SELECT b.*, t.title AS task_title, t.course_name, t.kind AS task_kind
    FROM time_blocks b LEFT JOIN tasks t ON t.id = b.task_id
    WHERE b.start_at < ? AND b.end_at > ? AND b.status != 'cancelled' ORDER BY b.start_at`, to, from);
  res.json({ blocks });
});

router.post('/blocks', (req, res) => {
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

router.patch('/blocks/:id', (req, res) => {
  const block = get<any>('SELECT * FROM time_blocks WHERE id = ?', req.params.id);
  if (!block) return res.status(404).json({ error: '时间块不存在' });
  const body = req.body || {}; const fields: string[] = []; const params: any[] = [];
  if ('status' in body) {
    const st = String(body.status);
    if (!ALLOWED_BLOCK_STATUS.has(st)) return res.status(400).json({ error: 'status 仅支持 planned / done / cancelled' });
    fields.push('status = ?'); params.push(st);
  }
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

router.delete('/blocks/:id', (req, res) => {
  run('DELETE FROM time_blocks WHERE id = ?', req.params.id);
  res.json({ ok: true });
});
