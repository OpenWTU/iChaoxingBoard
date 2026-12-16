import crypto from 'node:crypto';
import { all, get, run, setSetting, getSetting, transaction } from '../db.ts';
import {
  addDays, isoForLocal, localDateKey, nowIso, startOfLocalDayIso,
} from '../time.ts';
import type { TaskRow } from '../types.ts';

export interface TimeSlot { start: string; end: string }
export interface AvailabilitySettings {
  days: Record<string, TimeSlot[]>;
  horizonDays: number;
  maxDailyStudyMinutes: number;
  blockMinutes: number;
  shortBlockMinutes: number;
  breakMinutes: number;
  autoPlanEnabled: boolean;
}

function minutes(hhmm: string): number {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function hhmmFromMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function defaultAvailability(): AvailabilitySettings {
  const weekday: TimeSlot[] = [{ start: '18:30', end: '22:00' }];
  const weekend: TimeSlot[] = [
    { start: '09:00', end: '12:00' },
    { start: '14:00', end: '18:00' },
    { start: '19:30', end: '22:00' },
  ];
  return {
    days: { '0': weekend, '1': weekday, '2': weekday, '3': weekday, '4': weekday, '5': weekday, '6': weekend },
    horizonDays: 14,
    maxDailyStudyMinutes: 240,
    blockMinutes: 45,
    shortBlockMinutes: 25,
    breakMinutes: 10,
    autoPlanEnabled: true,
  };
}

export function getAvailability(): AvailabilitySettings {
  const stored = getSetting<Partial<AvailabilitySettings>>('availability', {});
  const base = defaultAvailability();
  return {
    ...base, ...stored,
    days: { ...base.days, ...(stored.days || {}) },
  };
}

interface BusyInterval { start: number; end: number; label: string }
interface FreeInterval { dateKey: string; start: number; end: number }

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function subtractBusy(start: number, end: number, busy: BusyInterval[]): Array<{ start: number; end: number }> {
  let parts = [{ start, end }];
  for (const b of busy) {
    const next: Array<{ start: number; end: number }> = [];
    for (const p of parts) {
      if (!overlaps(p.start, p.end, b.start, b.end)) { next.push(p); continue; }
      if (b.start > p.start) next.push({ start: p.start, end: Math.min(p.end, b.start) });
      if (b.end < p.end) next.push({ start: Math.max(p.start, b.end), end: p.end });
    }
    parts = next;
  }
  return parts.filter((p) => p.end - p.start >= 10);
}

function addLocalDaysToDateKey(dateKey: string, days: number): string {
  return addDays(dateKey, days);
}

/** Convert timetable weeks and a date to a week number based on synced term metadata. */
function weekNumberForDate(dateKey: string): number | null {
  const meta = getSetting<{ termStart?: string | null; currentWeek?: number } | null>('timetableMeta', null);
  if (!meta?.termStart || !meta.currentWeek) return null;
  const startKey = localDateKey(new Date(meta.termStart));
  const diff = Math.floor((new Date(`${dateKey}T12:00:00+08:00`).getTime() - new Date(`${startKey}T12:00:00+08:00`).getTime()) / 86_400_000);
  return Math.floor(diff / 7) + 1;
}

function getBusyIntervalsForDate(dateKey: string, now: Date): BusyInterval[] {
  const dayStart = new Date(startOfLocalDayIso(dateKey)).getTime();
  const dayEnd = dayStart + 86_400_000;
  const busy: BusyInterval[] = [];
  // 已锁定或手动的安排
  const blocks = all<{ start_at: string; end_at: string; title: string }>(
    "SELECT start_at, end_at, title FROM time_blocks WHERE locked = 1 OR source = 'manual'",
  );
  for (const b of blocks) {
    const s = new Date(b.start_at).getTime();
    const e = new Date(b.end_at).getTime();
    if (e > dayStart && s < dayEnd) {
      busy.push({
        start: Math.max(0, Math.floor((s - dayStart) / 60_000)),
        end: Math.min(1440, Math.ceil((e - dayStart) / 60_000)),
        label: b.title,
      });
    }
  }
  // 学习通课表（只避开当前周有课的时段，避免把学习计划排到课堂上）
  const jsDow = new Date(`${dateKey}T12:00:00+08:00`).getUTCDay();
  const cxDow = jsDow === 0 ? 7 : jsDow;
  const week = weekNumberForDate(dateKey);
  const lessons = all<{ start_time: string; end_time: string; weeks: string; day_of_week: number; course_name: string }>(
    'SELECT start_time, end_time, weeks, day_of_week, course_name FROM timetable WHERE day_of_week = ?', cxDow,
  );
  for (const l of lessons) {
    let weeks: number[] = [];
    try { weeks = JSON.parse(l.weeks || '[]'); } catch { /* ignore */ }
    if (week == null || !weeks.includes(week)) continue;
    const s = minutes(l.start_time);
    const e = minutes(l.end_time);
    if (e > s) busy.push({ start: s, end: e, label: l.course_name });
  }
  // 当前时刻之后才有空闲
  if (localDateKey(now) === dateKey) {
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    const [h, m] = local.split(':').map(Number);
    busy.push({ start: 0, end: h * 60 + m, label: '已过去的时间' });
  }
  return busy;
}

export function buildFreeSlots(avail: AvailabilitySettings, now = new Date()): FreeInterval[] {
  const slots: FreeInterval[] = [];
  const today = localDateKey(now);
  for (let i = 0; i < Math.max(1, Math.min(60, avail.horizonDays)); i++) {
    const dateKey = addLocalDaysToDateKey(today, i);
    const dow = String(new Date(`${dateKey}T12:00:00+08:00`).getUTCDay());
    const windows = avail.days[dow] || [];
    const busy = getBusyIntervalsForDate(dateKey, now);
    let usedToday = 0;
    for (const w of windows) {
      const s = minutes(w.start);
      const e = minutes(w.end);
      if (e <= s) continue;
      const remainingCapacity = Math.max(0, avail.maxDailyStudyMinutes - usedToday);
      if (remainingCapacity <= 0) break;
      for (const part of subtractBusy(s, e, busy)) {
        const capEnd = Math.min(part.end, part.start + Math.min(remainingCapacity, avail.maxDailyStudyMinutes));
        const start = Math.max(part.start, s);
        if (capEnd - start >= 10) slots.push({ dateKey, start, end: capEnd });
        usedToday += Math.max(0, capEnd - start);
        if (usedToday >= avail.maxDailyStudyMinutes) break;
      }
    }
  }
  return slots;
}

interface ScheduledPiece {
  taskId: string; title: string; startAt: string; endAt: string; minutes: number;
}

function taskScore(task: TaskRow, now: number): number {
  if (task.deadline) {
    const due = new Date(task.deadline).getTime();
    const hours = (due - now) / 3_600_000;
    if (hours < 0) return 1000 + Math.abs(hours);
    if (hours <= 3) return 900 - hours;
    if (hours <= 12) return 800 - hours * 2;
    if (hours <= 24) return 700 - hours;
    return 600 - Math.min(400, hours / 2);
  }
  const kindWeight: Record<string, number> = { exam: 120, homework: 100, activity: 80, chapter: 55, live: 70, discussion: 30, notice: 20 };
  return (kindWeight[task.kind] || 40) + (task.pinned ? 100 : 0) + Math.min(30, task.priority);
}

export function taskPriorityLabel(task: TaskRow): string {
  const score = taskScore(task, Date.now());
  if (task.deadline) {
    const diff = new Date(task.deadline).getTime() - Date.now();
    const h = Math.round(diff / 3_600_000);
    if (diff < 0) return '已逾期';
    if (h < 24) return `${Math.max(1, h)} 小时内截止`;
    return `${Math.ceil(h / 24)} 天后截止`;
  }
  return task.kind === 'chapter' ? '课程任务点' : '灵活安排';
}

export interface PlannerResult {
  plannedBlocks: number;
  plannedMinutes: number;
  scheduledTasks: number;
  unscheduledTasks: number;
  horizonDays: number;
  freeMinutes: number;
  blocks: ScheduledPiece[];
}

export function buildAutoPlan(opts: { now?: Date; persist?: boolean; trigger?: string } = {}): PlannerResult {
  const now = opts.now || new Date();
  const avail = getAvailability();
  const freeSlots = buildFreeSlots(avail, now).map((s) => ({ ...s }));
  const freeMinutes = freeSlots.reduce((sum, s) => sum + (s.end - s.start), 0);
  const tasks = all<TaskRow>(`
    SELECT t.* FROM tasks t
    JOIN courses c ON c.id = t.course_id AND c.hidden = 0 AND c.auto_plan_enabled = 1
    WHERE t.active = 1 AND t.completed = 0 AND t.ignored = 0
    ORDER BY CASE WHEN t.deadline IS NULL THEN 1 ELSE 0 END, t.deadline ASC, t.id ASC
  `).sort((a, b) => taskScore(b, now.getTime()) - taskScore(a, now.getTime()));

  const planned: ScheduledPiece[] = [];
  const unscheduled: string[] = [];
  let scheduledTasks = 0;
  const nowIsoValue = now.toISOString();
  const horizonEnd = new Date(`${addDays(localDateKey(now), avail.horizonDays)}T00:00:00+08:00`).getTime();

  // 已有锁定/手动安排的分钟数不重复占用
  const lockedByTask = new Map<string, number>();
  for (const b of all<{ task_id: string | null; minutes: number }>("SELECT task_id, minutes FROM time_blocks WHERE task_id IS NOT NULL AND (locked = 1 OR source = 'manual') AND status != 'cancelled'")) {
    if (b.task_id) lockedByTask.set(b.task_id, (lockedByTask.get(b.task_id) || 0) + Number(b.minutes || 0));
  }

  const maxBlock = Math.max(25, Math.min(90, Number(avail.blockMinutes) || 45));
  const breakMin = Math.max(0, Math.min(30, Number(avail.breakMinutes) || 10));

  for (const task of tasks) {
    if (task.deadline && new Date(task.deadline).getTime() < now.getTime()) {
      unscheduled.push(task.id);
      continue;
    }
    if (task.deadline && new Date(task.deadline).getTime() > horizonEnd && task.kind !== 'exam' && task.kind !== 'homework') {
      // 超过规划视野的远期任务不强行排，避免把未来数周的日程挤满
      unscheduled.push(task.id);
      continue;
    }
    const targetMinutes = Math.max(15, Math.min(360, Number(task.estimated_minutes) || 45));
    let remaining = Math.max(0, targetMinutes - (lockedByTask.get(task.id) || 0));
    if (remaining <= 0) continue;
    const dueMs = task.deadline ? new Date(task.deadline).getTime() : horizonEnd;
    let taskHasBlock = false;
    const firstBlock = remaining;
    while (remaining > 0) {
      let chosenIndex = -1;
      let chosenDuration = 0;
      for (let i = 0; i < freeSlots.length; i++) {
        const slot = freeSlots[i];
        const slotStart = new Date(isoForLocal(slot.dateKey, slot.start)).getTime();
        const slotEnd = new Date(isoForLocal(slot.dateKey, slot.end)).getTime();
        if (slotEnd <= now.getTime()) continue;
        if (slotStart >= dueMs) continue;
        const effectiveEnd = Math.min(slot.end, Math.floor((dueMs - new Date(startOfLocalDayIso(slot.dateKey)).getTime()) / 60_000));
        const available = Math.min(slotEnd, dueMs) - Math.max(slotStart, now.getTime());
        if (available < 10) continue;
        const duration = Math.min(remaining, maxBlock, Math.floor(available / 60_000));
        if (duration < 10) continue;
        // 较紧的截止优先，块内尽量完整
        chosenIndex = i;
        chosenDuration = duration;
        break;
      }
      if (chosenIndex < 0) break;
      const slot = freeSlots[chosenIndex];
      const startAt = isoForLocal(slot.dateKey, slot.start);
      const endAt = new Date(new Date(startAt).getTime() + chosenDuration * 60_000).toISOString();
      const nextStart = slot.start + chosenDuration + breakMin;
      if (nextStart >= slot.end) freeSlots.splice(chosenIndex, 1);
      else slot.start = nextStart;
      planned.push({ taskId: task.id, title: task.title, startAt, endAt, minutes: chosenDuration });
      remaining -= chosenDuration;
      taskHasBlock = true;
    }
    if (taskHasBlock) scheduledTasks++; else unscheduled.push(task.id);
  }

  if (opts.persist !== false) {
    transaction(() => {
      run("DELETE FROM time_blocks WHERE source = 'auto' AND locked = 0 AND status = 'planned' AND start_at >= ?", nowIsoValue);
      for (const p of planned) {
        const task = tasks.find((t) => t.id === p.taskId);
        run(`
          INSERT INTO time_blocks(id, task_id, title, kind, start_at, end_at, minutes, status, locked, source, explanation, created_at, updated_at)
          VALUES (?, ?, ?, 'study', ?, ?, ?, 'planned', 0, 'auto', ?, ?, ?)
        `, `blk:${crypto.randomUUID()}`, p.taskId, p.title, p.startAt, p.endAt, p.minutes,
          task ? `自动排程 · ${taskPriorityLabel(task)}${opts.trigger ? ` · ${opts.trigger}` : ''}` : '自动排程',
          nowIsoValue, nowIsoValue);
      }
      setSetting('plannerMeta', {
        lastRunAt: nowIsoValue, plannedBlocks: planned.length, scheduledTasks,
        unscheduledTasks: unscheduled.length, horizonDays: avail.horizonDays,
      });
    });
  }

  return {
    plannedBlocks: planned.length,
    plannedMinutes: planned.reduce((sum, p) => sum + p.minutes, 0),
    scheduledTasks, unscheduledTasks: unscheduled.length,
    horizonDays: avail.horizonDays,
    freeMinutes, blocks: planned,
  };
}

export function getPlannerSummary(): PlannerResult & { lastRunAt: string | null } {
  const meta = getSetting<any>('plannerMeta', {});
  return {
    plannedBlocks: 0, plannedMinutes: 0, scheduledTasks: 0, unscheduledTasks: 0,
    horizonDays: getAvailability().horizonDays, freeMinutes: 0, blocks: [],
    lastRunAt: meta.lastRunAt || null,
  };
}
