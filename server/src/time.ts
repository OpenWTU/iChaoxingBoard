import { TZ_OFFSET } from './config.ts';

const DAY_MS = 86_400_000;

export function nowIso(): string {
  return new Date().toISOString();
}

/** YYYY-MM-DD in Asia/Shanghai. */
export function localDateKey(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function localDateTime(date = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date).replace(' ', 'T');
}

export function parseLocalDateTime(text: string): Date | null {
  const m = String(text || '').trim().match(
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]+(\d{1,2})[:：时](\d{1,2})(?:[:：分](\d{1,2}))?)?/,
  );
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] || '23', m[5] || '59', m[6] || '0'].map(Number);
  const date = new Date(`${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}${TZ_OFFSET}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function addMinutesIso(iso: string, minutes: number): string {
  return new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
}

export function startOfLocalDayIso(dateKey: string): string {
  return new Date(`${dateKey}T00:00:00${TZ_OFFSET}`).toISOString();
}

export function endOfLocalDayIso(dateKey: string): string {
  return new Date(`${dateKey}T23:59:59.999${TZ_OFFSET}`).toISOString();
}

export function addDays(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T12:00:00${TZ_OFFSET}`);
  d.setUTCDate(d.getUTCDate() + days);
  return localDateKey(d);
}

/** Local weekday: 0 = Sunday ... 6 = Saturday. */
export function weekdayOfDateKey(dateKey: string): number {
  return new Date(`${dateKey}T12:00:00${TZ_OFFSET}`).getUTCDay();
}

export function localHourMinute(iso: string): { dateKey: string; minutes: number } {
  const local = localDateTime(new Date(iso));
  const dateKey = local.slice(0, 10);
  const [h, m] = local.slice(11, 16).split(':').map(Number);
  return { dateKey, minutes: h * 60 + m };
}

export function isoForLocal(dateKey: string, minutesFromMidnight: number): string {
  const h = Math.floor(minutesFromMidnight / 60);
  const m = minutesFromMidnight % 60;
  return new Date(`${dateKey}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00${TZ_OFFSET}`).toISOString();
}

export function floorToMinutes(date: Date, step = 15): Date {
  const ms = step * 60_000;
  return new Date(Math.ceil(date.getTime() / ms) * ms);
}

export function isSameLocalDate(aIso: string, bIso: string): boolean {
  return localDateKey(new Date(aIso)) === localDateKey(new Date(bIso));
}

export function dayDiffFromNow(iso: string, now = new Date()): number {
  return (new Date(iso).getTime() - now.getTime()) / DAY_MS;
}

export function formatLocal(iso: string | null | undefined): string {
  if (!iso) return '未设置';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未设置';
  return localDateTime(d).slice(0, 16).replace('T', ' ');
}
