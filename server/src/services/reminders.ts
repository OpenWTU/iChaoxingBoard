import crypto from 'node:crypto';
import { all, get, run, getSetting } from '../db.ts';
import { notifyInApp, sendOutbound } from './notifier.ts';
import { localDateKey, localDateTime, nowIso } from '../time.ts';
import type { TaskRow } from '../types.ts';

const DEFAULT_OFFSETS_MINUTES = [4320, 1440, 180, 60];
let timer: NodeJS.Timeout | null = null;
let running = false;

function taskLabel(task: TaskRow): string {
  const when = task.deadline ? new Date(task.deadline).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '未设截止';
  return `${task.title} · ${task.course_name || '学习通'} · 截止 ${when}`;
}

async function deliverOnce(dedupeKey: string, task: TaskRow | null, title: string, body: string, opts: { urgent?: boolean; level?: string } = {}): Promise<boolean> {
  const exists = get<{ id: number }>('SELECT id FROM reminder_deliveries WHERE dedupe_key = ?', dedupeKey);
  if (exists) return false;
  const now = nowIso();
  run('INSERT OR IGNORE INTO reminder_deliveries(dedupe_key, task_id, channel, scheduled_at, sent_at, status) VALUES (?, ?, ?, ?, ?, ?)',
    dedupeKey, task?.id || null, 'inapp', now, now, 'sent');
  notifyInApp(opts.level || 'urgent', title, body, task?.id || null, 'reminder', { dedupeKey });
  try {
    const results = await sendOutbound(title, body, { urgent: opts.urgent });
    const external = results.filter((r) => r.channel !== 'quiet_hours');
    if (external.length === 0) return true;
    for (const r of external) {
      run(`INSERT OR IGNORE INTO reminder_deliveries(dedupe_key, task_id, channel, scheduled_at, sent_at, status, error)
           VALUES (?, ?, ?, ?, ?, ?, ?)`, `${dedupeKey}:${r.channel}`, task?.id || null, r.channel, now, r.ok ? now : null, r.ok ? 'sent' : 'failed', r.error || '');
    }
  } catch (error) {
    run('INSERT OR IGNORE INTO reminder_deliveries(dedupe_key, task_id, channel, scheduled_at, status, error) VALUES (?, ?, ?, ?, ?, ?)',
      `${dedupeKey}:error`, task?.id || null, 'outbound', now, 'failed', (error as Error).message);
  }
  return true;
}

export async function runReminderScan(now = new Date()): Promise<{ sent: number }> {
  if (running) return { sent: 0 };
  running = true;
  let sent = 0;
  try {
    const offsets = getSetting<number[]>('reminderOffsets', DEFAULT_OFFSETS_MINUTES);
    const tasks = all<TaskRow>(`SELECT * FROM tasks WHERE active = 1 AND completed = 0 AND ignored = 0 AND deadline IS NOT NULL`);
    for (const task of tasks) {
      const due = new Date(task.deadline!).getTime();
      const diffMinutes = (due - now.getTime()) / 60_000;
      if (diffMinutes < -6 * 60) continue;
      for (const offset of offsets) {
        if (diffMinutes <= offset && diffMinutes > offset - 90) {
          const key = `task:${task.id}:offset:${offset}`;
          const label = offset >= 60 ? `${Math.round(offset / 60)} 小时` : `${offset} 分钟`;
          if (await deliverOnce(key, task, offset >= 60 ? `还有 ${label}截止` : `还有 ${label}截止`, taskLabel(task), { urgent: offset <= 180, level: offset <= 180 ? 'urgent' : 'warning' })) sent++;
        }
      }
      if (due < now.getTime() && diffMinutes >= -6 * 60) {
        const key = `task:${task.id}:overdue`;
        if (await deliverOnce(key, task, '任务已逾期', `${taskLabel(task)} · 请尽快处理`, { urgent: true, level: 'urgent' })) sent++;
      }
    }

    // 自动排的学习时段开始前 10 分钟提醒
    const blocks = all<{ id: string; task_id: string | null; title: string; start_at: string; end_at: string }>(
      "SELECT * FROM time_blocks WHERE status = 'planned' AND start_at >= ? AND start_at <= ?",
      new Date(now.getTime() - 5 * 60_000).toISOString(), new Date(now.getTime() + 11 * 60_000).toISOString(),
    );
    for (const block of blocks) {
      const key = `block:${block.id}:soon`;
      const task = block.task_id ? all<TaskRow>('SELECT * FROM tasks WHERE id = ?', block.task_id)[0] : null;
      if (await deliverOnce(key, task || null, '学习时段快开始了', `${block.title} · ${new Date(block.start_at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' })} 开始`, { urgent: false, level: 'info' })) sent++;
    }

    // 每天 07:30-09:00 之间触发一次今日摘要
    const local = localDateTime(now);
    const dayKey = local.slice(0, 10);
    const hh = Number(local.slice(11, 13));
    const mm = Number(local.slice(14, 16));
    if (hh === 8 && mm < 20) {
      const count = all<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE active = 1 AND completed = 0 AND ignored = 0")[0]?.n || 0;
      const dueToday = all<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE active = 1 AND completed = 0 AND ignored = 0 AND date(deadline, '+8 hours') = ?", dayKey)[0]?.n || 0;
      if (count > 0) await deliverOnce(`digest:${dayKey}`, null, '今日学习安排', `待办 ${count} 项，今天截止 ${dueToday} 项`, { urgent: false, level: 'info' });
    }
  } finally {
    running = false;
  }
  return { sent };
}

let startupTimer: ReturnType<typeof setTimeout> | null = null;

export function startReminderLoop(intervalMs = 60_000): void {
  if (timer) return;
  timer = setInterval(() => { void runReminderScan().catch((e) => console.error('[reminders]', e)); }, intervalMs);
  startupTimer = setTimeout(() => {
    startupTimer = null;
    void runReminderScan().catch((e) => console.error('[reminders]', e));
  }, 4000);
  startupTimer.unref?.();
}

export function stopReminderLoop(): void {
  if (timer) clearInterval(timer);
  if (startupTimer) clearTimeout(startupTimer);
  timer = null;
  startupTimer = null;
}
