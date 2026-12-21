import dayjs from 'dayjs';

export const TZ = 'Asia/Shanghai';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function localDateKey(value?: string | Date): string {
  const d = value ? new Date(value) : new Date();
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function localTime(value: string | Date): string {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

export function formatDate(value: string | null | undefined, fmt = 'M月D日 HH:mm'): string {
  if (!value) return '未设截止';
  return dayjs(value).format(fmt);
}

export function formatFull(value: string | null | undefined): string {
  if (!value) return '未设截止';
  return dayjs(value).format('YYYY年M月D日 HH:mm');
}

export function formatDayLabel(dateKey: string): string {
  const d = dayjs(dateKey);
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return `${d.format('M月D日')} ${weekdays[d.day()]}`;
}

export function daysFromNow(iso: string | null): number | null {
  if (!iso) return null;
  return (new Date(iso).getTime() - Date.now()) / 86_400_000;
}

export function countdownLabel(iso: string | null, completed = false): string {
  if (completed) return '已完成';
  if (!iso) return '无截止';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '无截止';
  const diff = ts - Date.now();
  if (diff <= 0) {
    const h = Math.max(1, Math.round(-diff / 3_600_000));
    return h >= 24 ? `逾期 ${Math.ceil(h / 24)} 天` : `已逾期 ${h} 小时`;
  }
  const h = Math.round(diff / 3_600_000);
  if (h < 1) return `${Math.max(1, Math.round(diff / 60_000))} 分钟后截止`;
  if (h < 24) return `${h} 小时后截止`;
  return `${Math.ceil(h / 24)} 天后截止`;
}

export function greeting(): string {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date()));
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 18) return '下午好';
  return '晚上好';
}

export function kindLabel(kind: string): string {
  const map: Record<string, string> = {
    homework: '作业', exam: '考试', chapter: '章节任务', activity: '课堂活动', notice: '通知',
    discussion: '讨论', live: '直播', todo: '待办',
  };
  return map[kind] || kind;
}

export function kindClass(kind: string): string {
  return `kind-${kind}`;
}

export function weekDayLetter(day: number): string {
  return ['一', '二', '三', '四', '五', '六', '日'][Math.max(0, Math.min(6, day - 1))] || '';
}

export function relativeMinutes(iso: string): string {
  const diff = Math.round((new Date(iso).getTime() - Date.now()) / 60_000);
  const abs = Math.abs(diff);
  const label = abs < 60 ? `${abs} 分钟` : abs < 1440 ? `${Math.round(abs / 60)} 小时` : `${Math.round(abs / 1440)} 天`;
  return diff >= 0 ? `${label}后` : `${label}前`;
}

export function percent(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

export function rankPercentLabel(rank: number | null | undefined, total: number | null | undefined): string {
  if (!rank || !total || rank < 1 || total < 1) return '';
  const value = Math.max(0.1, Math.min(100, (rank / total) * 100));
  return value < 1 ? `前 ${value.toFixed(1)}%` : `前 ${Math.round(value)}%`;
}
