import { Router } from 'express';
import { all } from '../../db.ts';
import { localDateKey } from '../../time.ts';
import type { TaskRow } from '../../types.ts';
import { decorateTask } from '../shared.ts';

export const calendarRouter = Router();
const router = calendarRouter;

router.get('/calendar', (req, res) => {
  const month = String(req.query.month || localDateKey().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'month 格式需为 YYYY-MM' });
  const [y, m] = month.split('-').map(Number);
  if (m < 1 || m > 12) return res.status(400).json({ error: 'month 月份需在 01–12 之间' });
  const start = new Date(`${month}-01T00:00:00+08:00`);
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
