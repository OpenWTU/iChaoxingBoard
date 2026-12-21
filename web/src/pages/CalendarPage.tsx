import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';
import {
  ChevronLeft, ChevronRight, Clock3, GraduationCap, Plus, RefreshCw, Settings2,
} from 'lucide-react';
import { get, post } from '../api';
import { useApp } from '../context';
import type { Task, TimeBlock, TimetableLesson } from '../types';
import { cx, formatDate, formatDayLabel, kindLabel, localDateKey, localTime } from '../utils';
import TaskDrawer from '../components/TaskDrawer';
import { mergeAdjacentLessons, periodLabel } from '../lib/timetable';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

interface PlannerData {
  settings: any; meta: any; blocks: any[]; unscheduled: Task[]; autoPlanEnabled: boolean;
  enabledCourses: number; totalCourses: number;
}

function dateKey(d: dayjs.Dayjs): string { return d.format('YYYY-MM-DD'); }

import { PageHeader } from '../components/ui';
export default function CalendarPage() {
  const { refreshKey, bump, toast } = useApp();
  const today = localDateKey();
  const [month, setMonth] = useState(today.slice(0, 7));
  const [selected, setSelected] = useState(today);
  const [calendar, setCalendar] = useState<{ tasks: Task[]; blocks: TimeBlock[] }>({ tasks: [], blocks: [] });
  const [lessons, setLessons] = useState<TimetableLesson[]>([]);
  const [meta, setMeta] = useState<any>({ currentWeek: null, maxWeek: 25, termStart: null });
  const [planner, setPlanner] = useState<PlannerData | null>(null);
  const [error, setError] = useState('');
  const [replanning, setReplanning] = useState(false);
  const [drawerTask, setDrawerTask] = useState<string | null>(null);
  const [blockOpen, setBlockOpen] = useState(false);
  const [blockTitle, setBlockTitle] = useState('');
  const [blockStart, setBlockStart] = useState(`${today}T19:30`);
  const [blockEnd, setBlockEnd] = useState(`${today}T20:15`);
  const [blockBusy, setBlockBusy] = useState(false);
  const agendaRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      const [cal, tt, pl] = await Promise.all([
        get<{ tasks: Task[]; blocks: TimeBlock[] }>(`/calendar?month=${month}`),
        get<{ lessons: TimetableLesson[]; meta: any }>('/timetable'),
        get<PlannerData>('/planner'),
      ]);
      setCalendar({ tasks: cal.tasks, blocks: cal.blocks });
      setLessons(tt.lessons); setMeta(tt.meta || {});
      setPlanner(pl);
    } catch (e) { setError((e as Error).message); }
  }, [month]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const monthStart = dayjs(`${month}-01`).startOf('month');
  // dayjs 默认周日为一周起点，这里改成周一起点
  const mondayOffset = (monthStart.day() + 6) % 7;
  const firstCell = monthStart.subtract(mondayOffset, 'day');
  const cells = Array.from({ length: 42 }, (_, i) => firstCell.add(i, 'day'));
  const monthTitle = monthStart.format('YYYY年M月');

  const weekForDate = useCallback((key: string): number | null => {
    if (!meta?.termStart || !meta?.currentWeek) return null;
    const start = localDateKey(meta.termStart);
    const diff = Math.round((new Date(`${key}T12:00:00+08:00`).getTime() - new Date(`${start}T12:00:00+08:00`).getTime()) / 86_400_000);
    return Math.floor(diff / 7) + 1;
  }, [meta]);

  const lessonsForDate = useCallback((key: string): TimetableLesson[] => {
    const d = new Date(`${key}T12:00:00+08:00`);
    const wd = d.getUTCDay() || 7;
    const week = weekForDate(key);
    return lessons.filter((l) => l.day_of_week === wd && (week == null || !l.weeks?.length || l.weeks.includes(week)));
  }, [lessons, weekForDate]);

  const tasksOnDate = useCallback((key: string): Task[] => {
    return calendar.tasks.filter((t) => {
      const due = t.deadline && localDateKey(t.deadline) === key;
      const start = t.start_at && localDateKey(t.start_at) === key;
      return due || start;
    });
  }, [calendar.tasks]);

  const blocksOnDate = useCallback((key: string): TimeBlock[] => {
    return calendar.blocks.filter((b) => localDateKey(b.start_at) === key);
  }, [calendar.blocks]);

  const selectedTasks = tasksOnDate(selected);
  const selectedBlocks = blocksOnDate(selected);
  const selectedLessons = lessonsForDate(selected);
  const mergedSelectedLessons = mergeAdjacentLessons(selectedLessons);

  const selectDay = (key: string) => {
    setSelected(key);
    const m = key.slice(0, 7);
    if (m !== month) setMonth(m);
    // 手机/WebView 上议程在月历下方：选中含考试/任务/课程/时段的日期后自动滚到议程，
    // 避免用户以为点击后界面空白，必须再上滑才看到详情。
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 960px)').matches) {
      const hasContent = tasksOnDate(key).length > 0 || blocksOnDate(key).length > 0 || lessonsForDate(key).length > 0;
      if (hasContent) {
        window.setTimeout(() => agendaRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 90);
      }
    }
  };

  const shiftMonth = (delta: number) => {
    const next = monthStart.add(delta, 'month').format('YYYY-MM');
    setMonth(next);
    setSelected(`${next}-01`);
  };

  const goToday = () => { setMonth(today.slice(0, 7)); setSelected(today); };

  const replan = async () => {
    setReplanning(true);
    try {
      const res = await post<any>('/planner/run');
      if ((planner?.enabledCourses || 0) === 0) toast('当前没有开启自动排程的课程。请到“课程”页逐门打开开关，再回来重排', 'info');
      else toast(`已重排 ${res.plannedBlocks} 个时段，覆盖 ${res.scheduledTasks} 项任务${res.unscheduledTasks ? `，${res.unscheduledTasks} 项仍需手动安排` : ''}`, 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setReplanning(false); }
  };

  const createBlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!blockTitle.trim()) { toast('给这个时间块起个名字', 'error'); return; }
    const startDate = new Date(blockStart);
    const endDate = new Date(blockEnd);
    if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime())) {
      toast('开始或结束时间格式无效', 'error');
      return;
    }
    if (endDate.getTime() <= startDate.getTime()) {
      toast('结束时间必须晚于开始时间', 'error');
      return;
    }
    setBlockBusy(true);
    try {
      await post('/blocks', { title: blockTitle.trim(), start_at: startDate.toISOString(), end_at: endDate.toISOString() });
      toast('时间块已加入日程', 'success');
      setBlockOpen(false); setBlockTitle(''); bump();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBlockBusy(false); }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="日程"
        title="日程与排程"
        description="截止时间、课堂和自动排出的学习块都在同一张月历上。完成、新增或延迟任务后，未开始的时段会自动重排。"
        actions={<>
          <Link className="btn" to="/settings?tab=planner"><Settings2 size={15} /> 可用时间</Link>
          <button className="btn btn-primary" onClick={() => void replan()} disabled={replanning}>
            <RefreshCw size={15} className={replanning ? 'spin' : ''} /> {replanning ? '正在重排' : '重新排程'}
          </button>
        </>}
      />
      {error && <div className="inline-error">{error}</div>}

      <div className="calendar-layout">
        <section className="calendar-panel">
          <div className="calendar-head">
            <div className="calendar-month">{monthTitle}<small>第 {meta?.currentWeek ?? '—'} 教学周</small></div>
            <div className="calendar-nav">
              <button className="icon-btn" onClick={() => shiftMonth(-1)} aria-label="上个月"><ChevronLeft size={18} /></button>
              <button className="btn btn-sm" onClick={goToday}>回到今天</button>
              <button className="icon-btn" onClick={() => shiftMonth(1)} aria-label="下个月"><ChevronRight size={18} /></button>
            </div>
          </div>
          <div className="calendar-scroll">
            <div className="calendar-weekdays">{WEEKDAYS.map((d) => <div key={d}>周{d}</div>)}</div>
            <div className="calendar-grid">
              {cells.map((cell) => {
                const key = dateKey(cell);
                const outside = cell.format('YYYY-MM') !== month;
                const dayTasks = tasksOnDate(key);
                const dayBlocks = blocksOnDate(key);
                const dayLessons = lessonsForDate(key);
                const hasExam = dayTasks.some((t) => t.kind === 'exam');
                const hasHomework = dayTasks.some((t) => t.kind === 'homework');
                return (
                  <button key={key} className={cx('day-cell', outside && 'outside', key === selected && 'selected', key === today && 'today')} onClick={() => selectDay(key)} aria-label={`${key}，${dayTasks.length} 个任务，${dayBlocks.length} 个学习时段`}>
                    <div className="day-top">
                      <span className="day-num">{cell.date()}</span>
                      <span className="day-mark">
                        {dayLessons.length > 0 && <i />}
                        {hasExam && <i className="orange" />}
                        {hasHomework && <i className="blue" />}
                      </span>
                    </div>
                    {(() => {
                      const shownBlocks = dayBlocks.slice(0, 1);
                      const shownTasks = dayTasks.slice(0, dayBlocks.length ? 1 : 2);
                      const hiddenCount = dayTasks.length + dayBlocks.length - shownBlocks.length - shownTasks.length;
                      return (
                        <>
                          {shownBlocks.map((b) => (
                            <span key={b.id} className="day-chip block"><Clock3 size={10} />{localTime(b.start_at)} {b.title}</span>
                          ))}
                          {shownTasks.map((t) => (
                            <span key={t.id} className={cx('day-chip', t.kind)}>{t.completed ? '✓ ' : ''}{t.title}</span>
                          ))}
                          {hiddenCount > 0 && <span className="day-more">还有 {hiddenCount} 项</span>}
                        </>
                      );
                    })()}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="legend">
            <span><i className="l-hw" /> 作业/考试</span>
            <span><i className="l-chapter" /> 章节任务</span>
            <span><i className="l-block" /> 学习时段</span>
            <span><i className="l-class" /> 有课</span>
          </div>
        </section>

        <div className="stack calendar-agenda" ref={agendaRef}>
          <section className="panel">
            <div className="panel-head">
              <div>
                <h3 className="panel-title">{formatDayLabel(selected)}</h3>
                <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 2 }}>{selectedLessons.length} 小节 · {selectedTasks.length} 项任务 · {selectedBlocks.length} 个学习时段</div>
              </div>
              <button className="btn btn-sm" onClick={() => { setBlockStart(`${selected}T19:30`); setBlockEnd(`${selected}T20:15`); setBlockOpen(true); }}><Plus size={14} /> 添加时段</button>
            </div>
            <div className="panel-body">
              {selectedLessons.length === 0 && selectedTasks.length === 0 && selectedBlocks.length === 0 ? (
                <div className="empty-state" style={{ padding: '25px 8px' }}>
                  <p>这一天是空的。可以手动添加一个时间块，或把任务拖进来——自动排程会在可用时间里补上。</p>
                </div>
              ) : null}

              {selectedLessons.length > 0 && (
                <div className="agenda-section">
                  <div className="agenda-section-label"><GraduationCap size={13} /><b>{mergedSelectedLessons.length}</b> 段课程</div>
                  {mergedSelectedLessons.map((l, i) => (
                    <div className="agenda-item" key={`${l.id}-${i}`}>
                      <span className="agenda-time">{l.start_time}</span>
                      <div><div className="agenda-item-title">{l.course_name}</div><div className="agenda-item-sub">{l.room || '教室待定'} · {periodLabel(l.start_period, l.end_period)} · {l.end_time} 下课</div></div>
                    </div>
                  ))}
                </div>
              )}

              {selectedTasks.length > 0 && (
                <div className="agenda-section">
                  <div className="agenda-section-label"><Clock3 size={13} /><b>{selectedTasks.length}</b> 个截止/开始</div>
                  {selectedTasks.map((t) => (
                    <button className="agenda-item" key={t.id} style={{ width: '100%', border: 0, borderBottom: '1px solid var(--line)', background: 'transparent', textAlign: 'left', padding: '8px 0' }} onClick={() => setDrawerTask(t.id)}>
                      <span className="agenda-time">{localTime(t.deadline || t.start_at || new Date().toISOString())}</span>
                      <div>
                        <div className="agenda-item-title">{t.title}</div>
                        <div className="agenda-item-sub"><span className={`kind-badge kind-${t.kind}`} style={{ padding: '1px 5px', fontSize: 10 }}>{kindLabel(t.kind)}</span> {t.course_name}{t.deadline ? ` · ${formatDate(t.deadline)}` : ''}</div>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {selectedBlocks.length > 0 && (
                <div className="agenda-section">
                  <div className="agenda-section-label"><Clock3 size={13} /><b>{selectedBlocks.length}</b> 个学习时段</div>
                  {selectedBlocks.map((b) => (
                    <div className="agenda-item" key={b.id}>
                      <span className="agenda-time">{localTime(b.start_at)}</span>
                      <div>
                        <div className="agenda-item-title">{b.title}</div>
                        <div className="agenda-item-sub">{b.minutes} 分钟 · {b.source === 'auto' ? '自动排程' : '手动安排'}{b.status === 'done' ? ' · 已完成' : ''}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">自动排程</h3><button className="btn btn-link btn-sm" onClick={() => void replan()}>重排</button></div>
            <div className="panel-body">
              <div className="drawer-facts" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <div className="fact"><span>已排时段</span><b>{planner?.blocks?.length ?? '—'} 段</b></div>
                <div className="fact"><span>未排任务</span><b>{planner?.unscheduled?.length ?? '—'} 项</b></div>
                <div className="fact"><span>每天学习上限</span><b>{planner?.settings?.maxDailyStudyMinutes ?? '—'} 分钟</b></div>
                <div className="fact"><span>排程视野</span><b>{planner?.settings?.horizonDays ?? '—'} 天</b></div>
              </div>
              <div className="drawer-note" style={{ marginTop: 12 }}>
                已开启 {planner?.enabledCourses ?? 0} / {planner?.totalCourses ?? 0} 门课程的自动排程。默认全部关闭，只有你在
                <Link to="/courses" style={{ color: 'var(--blue-2)', fontWeight: 600 }}> 课程页 </Link>
                手动打开开关的课程才会被排入。
              </div>
              {planner?.unscheduled && planner.unscheduled.length > 0 && (
                <div className="drawer-note" style={{ marginTop: 12 }}>
                  还有 {planner.unscheduled.length} 项没排进去，通常是截止更远、没有截止或当天容量已满。可在“可用时间”里增加空闲时段，或手动添加。
                </div>
              )}
              <div style={{ marginTop: 12, color: 'var(--muted)', fontSize: 11 }}>
                上次排程：{planner?.meta?.lastRunAt ? formatDate(planner.meta.lastRunAt, 'M月D日 HH:mm') : '尚未排程'}
              </div>
            </div>
          </section>
        </div>
      </div>

      {drawerTask && <TaskDrawer taskId={drawerTask} onClose={() => setDrawerTask(null)} />}
      {blockOpen && (
        <div className="modal-wrap" onClick={() => setBlockOpen(false)} role="presentation">
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={createBlock}>
            <div className="modal-head"><h3>添加学习时段</h3><button type="button" className="icon-btn" onClick={() => setBlockOpen(false)}>×</button></div>
            <div className="modal-body">
              <div className="field"><label htmlFor="block-title">做什么</label><input id="block-title" className="input" autoFocus value={blockTitle} onChange={(e) => setBlockTitle(e.target.value)} placeholder="例如：复习英语 Unit 2" /></div>
              <div className="field-row">
                <div className="field"><label htmlFor="block-start">开始</label><input id="block-start" className="input" type="datetime-local" value={blockStart} onChange={(e) => setBlockStart(e.target.value)} /></div>
                <div className="field"><label htmlFor="block-end">结束</label><input id="block-end" className="input" type="datetime-local" value={blockEnd} onChange={(e) => setBlockEnd(e.target.value)} /></div>
              </div>
            </div>
            <div className="modal-foot"><button type="button" className="btn" onClick={() => setBlockOpen(false)}>取消</button><button className="btn btn-primary" type="submit" disabled={blockBusy}>{blockBusy ? '保存中…' : '加入日程'}</button></div>
          </form>
        </div>
      )}
    </div>
  );
}
