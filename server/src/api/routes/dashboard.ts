import { Router } from 'express';
import { all, get } from '../../db.ts';
import { endOfLocalDayIso, localDateKey, localDateTime, startOfLocalDayIso, weekdayOfDateKey } from '../../time.ts';
import type { TaskRow } from '../../types.ts';
import { decorateTask, dueOnDateKey, parseJsonSetting } from '../shared.ts';

export const dashboardRouter = Router();
const router = dashboardRouter;

router.get('/dashboard', (_req, res) => {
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
  const jsDow = weekdayOfDateKey(today);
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
