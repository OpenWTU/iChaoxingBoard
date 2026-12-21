import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight, CalendarDays, CheckCircle2, CircleAlert, Clock3, ListTodo, Plus,
  RefreshCw, Sparkles, TimerReset,
} from 'lucide-react';
import { get, post } from '../api';
import { useApp } from '../context';
import type { DashboardData, Task, TimeBlock, TimetableLesson } from '../types';
import {
  countdownLabel, cx, formatDate, greeting, kindClass, kindLabel, localTime, safeHttpUrl,
} from '../utils';
import TaskRow from '../components/TaskRow';
import TaskDrawer from '../components/TaskDrawer';
import NewTaskModal from '../components/NewTaskModal';
import { mergeAdjacentLessons, periodLabel } from '../lib/timetable';

type TimelineEntry =
  | { type: 'block'; start: string; end: string; block: TimeBlock }
  | { type: 'class'; start: string; end: string; lesson: TimetableLesson };

function minutesOfTime(value: string): number {
  const [h, m] = value.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export default function TodayPage() {
  const { refreshKey, bump, toast } = useApp();
  const navigate = useNavigate();
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState('');
  const [drawerTask, setDrawerTask] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [replanning, setReplanning] = useState(false);

  const load = useCallback(() => {
    setError('');
    get<DashboardData>('/dashboard').then(setData).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); }, [load, refreshKey]);

  const date = data?.date || '';
  const [year, monthNum, dayNum] = date.split('-');
  const weekday = date ? new Date(`${date}T12:00:00+08:00`).toLocaleDateString('zh-CN', { weekday: 'long' }) : '';
  const monthEN = date ? new Date(`${date}T12:00:00+08:00`).toLocaleDateString('en-US', { month: 'short' }).toUpperCase() : '';
  const focus = data?.focus?.[0] || null;
  const mergedTodayClasses = useMemo(() => mergeAdjacentLessons(data?.todayClasses || []), [data]);
  const nextBlock = useMemo(() => {
    if (!data) return null;
    const now = Date.now();
    return [...data.todayBlocks].filter((b) => new Date(b.end_at).getTime() > now).sort((a, b) => a.start_at.localeCompare(b.start_at))[0] || null;
  }, [data]);

  const timeline = useMemo<TimelineEntry[]>(() => {
    if (!data) return [];
    const entries: TimelineEntry[] = [];
    for (const b of data.todayBlocks) {
      entries.push({ type: 'block', start: localTime(b.start_at), end: localTime(b.end_at), block: b });
    }
    for (const l of mergedTodayClasses) {
      entries.push({ type: 'class', start: l.start_time, end: l.end_time, lesson: l });
    }
    return entries.sort((a, b) => minutesOfTime(a.start) - minutesOfTime(b.start));
  }, [data, mergedTodayClasses]);

  const replan = async () => {
    setReplanning(true);
    try {
      const res = await post<any>('/planner/run');
      toast(`已重排 ${res.plannedBlocks} 个学习时段，覆盖 ${res.scheduledTasks} 项任务`, 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setReplanning(false); }
  };

  if (error) {
    return (
      <div className="page today-page">
        <div className="inline-error"><span>今日数据读取失败：{error}</span><button className="btn btn-sm" onClick={load}>重试</button></div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="page today-page">
        <div className="skeleton" style={{ height: 246, borderRadius: 24, marginBottom: 22 }} />
        <div className="skeleton" style={{ height: 86, borderRadius: 15, marginBottom: 22 }} />
        <div className="content-grid">
          <div className="skeleton" style={{ height: 360, borderRadius: 18 }} />
          <div className="skeleton" style={{ height: 300, borderRadius: 18 }} />
        </div>
      </div>
    );
  }

  const s = data.stats;
  const nowMinutes = Number(localTime(new Date()).slice(0, 2)) * 60 + Number(localTime(new Date()).slice(3, 5));

  return (
    <>
    <div className="page today-page">
      <div className="page-head">
        <div>
          <h1>{greeting()}，今天也从一件小事开始。</h1>
          <p>学习通里的作业、考试、课程任务和课堂活动，已经替你收进同一条时间线。</p>
        </div>
        <div className="page-head-actions">
          <button className="btn home-add-btn" onClick={() => setNewOpen(true)}><Plus size={15} /> 添加待办</button>
          <button className="btn btn-soft" onClick={() => void replan()} disabled={replanning}>
            <RefreshCw size={14} className={replanning ? 'spin' : ''} /> {replanning ? '正在重排' : '重排日程'}
          </button>
        </div>
      </div>

      <section className="hero">
        <div className="hero-date">
          <div className="weekday">{weekday}</div>
          <div>
            <div className="month">{monthEN} / {monthNum}月</div>
            <div className="day">{dayNum}</div>
          </div>
          <div className="year">{year} · 第 {data.timetableMeta?.currentWeek ?? '—'} 教学周</div>
        </div>
        <div className="hero-main">
          <div className="hero-kicker"><span className="dash" /> {focus ? '今天先做这一件' : '今日主线'} <span className="chip ghost" style={{ height: 21 }}>{focus ? kindLabel(focus.kind) : '待安排'}</span></div>
          {focus ? (
            <>
              <h2 className="hero-title"><mark>{focus.title}</mark></h2>
              <div className="hero-meta">
                {focus.course_name && <span>{focus.course_name}</span>}
                {focus.deadline && <span className="chip amber"><Clock3 size={12} /> {countdownLabel(focus.deadline)}</span>}
                {!focus.deadline && <span className="chip green"><Sparkles size={12} /> 灵活任务 · 先完成它</span>}
                {focus.estimated_minutes ? <span>预计 {focus.estimated_minutes} 分钟</span> : null}
              </div>
              <div className="hero-actions">
                {safeHttpUrl(focus.url || focus.detail_url) ? (
                  <a className="btn btn-primary" href={safeHttpUrl(focus.url || focus.detail_url)!} target="_blank" rel="noreferrer">去学习通完成 <ArrowRight size={15} /></a>
                ) : (
                  <button className="btn btn-primary" onClick={() => setDrawerTask(focus.id)}>查看任务详情 <ArrowRight size={15} /></button>
                )}
                <button className="btn" onClick={() => navigate('/tasks')}>全部任务</button>
                {nextBlock && <span className="hero-next">下一段学习：{localTime(nextBlock.start_at)}–{localTime(nextBlock.end_at)} · {nextBlock.title}</span>}
              </div>
            </>
          ) : (
            <>
              <h2 className="hero-title"><mark>所有任务都清空了。</mark></h2>
              <div className="hero-meta"><span>可以添加自己的待办，或者提前看看这周的课表。</span></div>
              <div className="hero-actions">
                <button className="btn btn-primary" onClick={() => setNewOpen(true)}><Plus size={15} /> 添加一件事</button>
                <Link className="btn" to="/calendar">打开日程</Link>
              </div>
            </>
          )}
        </div>
      </section>

      <section className="stats-strip" aria-label="今日概览">
        <div className="stat-cell">
          <div className="stat-label"><ListTodo size={13} /> 待办任务</div>
          <div className="stat-value">{s.active}</div>
          <div className="stat-sub">{Object.entries(s.byKind).slice(0, 3).map(([k, v]) => `${kindLabel(k)} ${v}`).join(' · ') || '收件箱是空的'}</div>
        </div>
        <div className={cx('stat-cell', s.dueToday > 0 && 'alert')}>
          <div className="stat-label"><Clock3 size={13} /> 今天截止</div>
          <div className="stat-value">{s.dueToday}</div>
          <div className="stat-sub">72 小时内共 {s.due72h} 项</div>
        </div>
        <div className={cx('stat-cell', s.overdue > 0 && 'alert')}>
          <div className="stat-label"><CircleAlert size={13} /> 已逾期</div>
          <div className="stat-value">{s.overdue}</div>
          <div className="stat-sub">{s.overdue ? '需要优先处理' : '节奏正常'}</div>
        </div>
        <div className="stat-cell good">
          <div className="stat-label"><CalendarDays size={13} /> 今日学习时段</div>
          <div className="stat-value">{s.todayBlocks}</div>
          <div className="stat-sub">{s.todayClasses} 节课程 · {s.completedToday} 项今日完成</div>
        </div>
        <div className="stat-cell">
          <div className="stat-label"><TimerReset size={13} /> 最早截止</div>
          <div className="stat-value stat-value-date">{data.nextDeadline?.deadline ? formatDate(data.nextDeadline.deadline, 'M月D日 HH:mm') : '—'}</div>
          <div className="stat-sub">{data.nextDeadline?.title || '暂无带截止时间的任务'}</div>
        </div>
      </section>

      <div className="content-grid">
        <div className="stack">
          <section className="panel home-timeline">
            <div className="panel-head">
              <h3 className="panel-title">今天的时间线 <small>{timeline.length ? `${timeline.length} 段安排` : '还没有安排'}</small></h3>
              <Link className="btn btn-link btn-sm" to="/calendar">查看月历 <ArrowRight size={13} /></Link>
            </div>
            <div className="panel-body">
              {timeline.length === 0 ? (
                <div className="empty-state">
                  <div className="icon-wrap"><CalendarDays size={21} /></div>
                  <h3>今天还很空</h3>
                  <p>系统会按截止时间和每天可用时间自动放入学习时段，也可以在日程页自己添加。</p>
                  <button className="btn btn-soft btn-sm" onClick={() => void replan()} disabled={replanning}><RefreshCw size={13} /> 自动排一下</button>
                </div>
              ) : (
                <div className="timeline">
                  {timeline.map((entry, i) => {
                    if (entry.type === 'class') {
                      return (
                        <div className="timeline-item class" key={`class-${entry.lesson.id}-${entry.lesson.start_period}-${i}`}>
                          <div className="timeline-time">{entry.start}<small>{entry.end}</small></div>
                          <div className="timeline-rail" />
                          <div className="timeline-card">
                            <div className="timeline-title"><span>{entry.lesson.course_name}</span><span className="chip violet">上课</span></div>
                            <div className="timeline-note">{entry.lesson.room || '教室待定'}{entry.lesson.teacher ? ` · ${entry.lesson.teacher}` : ''} · {periodLabel(entry.lesson.start_period, entry.lesson.end_period)}</div>
                          </div>
                        </div>
                      );
                    }
                    const b = entry.block;
                    const started = minutesOfTime(entry.start) <= nowMinutes && minutesOfTime(entry.end) >= nowMinutes;
                    const past = minutesOfTime(entry.end) < nowMinutes;
                    const task = b.task;
                    return (
                      <div className="timeline-item" key={b.id}>
                        <div className="timeline-time">{entry.start}<small>{entry.end}</small></div>
                        <div className="timeline-rail" />
                        <div className={cx('timeline-card', started && 'current', past && 'past')}>
                          <div className="timeline-title">
                            <span>{b.title}</span>
                            {task && <span className={cx('kind-badge', kindClass(task.kind))}>{kindLabel(task.kind)}</span>}
                            {started && <span className="chip blue">正在进行</span>}
                            {past && b.status !== 'done' && <span className="chip ghost">已排时间已过</span>}
                            <div className="timeline-actions">
                              {safeHttpUrl(task?.url || task?.detail_url) ? <a className="mini-icon-btn" href={safeHttpUrl(task?.url || task?.detail_url)!} target="_blank" rel="noreferrer" title="打开原页面"><ArrowRight size={14} /></a> : null}
                              {b.task_id && <button className="mini-icon-btn" title="查看任务" onClick={() => setDrawerTask(b.task_id)}><CheckCircle2 size={14} /></button>}
                            </div>
                          </div>
                          <div className="timeline-note">{b.course_name || '自主学习'} · {b.minutes} 分钟{b.source === 'auto' ? ' · 自动排程' : ' · 手动安排'}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <section className="panel home-upcoming">
            <div className="panel-head">
              <h3 className="panel-title">接下来截止 <small>按时间排好的下一步</small></h3>
              <Link className="btn btn-link btn-sm" to="/tasks">全部任务 <ArrowRight size={13} /></Link>
            </div>
            <div className="panel-body flush">
              {data.upcoming.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 16px' }}><p>目前没有带截止时间的任务。</p></div>
              ) : (
                <div className="task-list">
                  {data.upcoming.slice(0, 5).map((task) => <TaskRow key={task.id} task={task} onOpen={(t) => setDrawerTask(t.id)} />)}
                </div>
              )}
            </div>
          </section>
        </div>

        <div className="stack">
          <section className="panel home-kinds">
            <div className="panel-head"><h3 className="panel-title">任务构成</h3><span className="section-kicker">按类型</span></div>
            <div className="panel-body">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {(['homework', 'exam', 'chapter', 'activity', 'notice'] as const).map((kind) => {
                  const count = s.byKind[kind] || 0;
                  return (
                    <Link key={kind} to={`/tasks?kind=${kind}`} style={{ display: 'flex', alignItems: 'center', gap: 9, color: 'var(--ink-3)' }}>
                      <span className={cx('kind-badge', kindClass(kind))}>{kindLabel(kind)}</span>
                      <span style={{ flex: 1, height: 4, background: 'var(--paper-3)', borderRadius: 99, overflow: 'hidden' }}>
                        <i style={{ display: 'block', height: '100%', width: `${s.active ? Math.max(4, (count / s.active) * 100) : 4}%`, background: `var(--${kind === 'exam' ? 'orange' : kind === 'homework' ? 'blue' : kind === 'chapter' ? 'green' : kind === 'activity' ? 'violet' : 'line-strong'})`, borderRadius: 99 }} />
                      </span>
                      <b style={{ fontFamily: 'var(--font-mono)', fontSize: 13, minWidth: 20, textAlign: 'right' }}>{count}</b>
                    </Link>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="panel home-classes">
            <div className="panel-head"><h3 className="panel-title">今日课程</h3><Link className="btn btn-link btn-sm" to="/courses">课程页</Link></div>
            <div className="panel-body">
              {mergedTodayClasses.length === 0 ? (
                <div style={{ color: 'var(--muted)', fontSize: 12, padding: '4px 0 2px' }}>今天没有课，时间可以自由安排。</div>
              ) : mergedTodayClasses.map((l, i) => (
                <div className="agenda-item" key={`${l.id}-${i}`}>
                  <span className="agenda-time">{l.start_time}</span>
                  <div>
                    <div className="agenda-item-title">{l.course_name}</div>
                    <div className="agenda-item-sub">{l.room || '教室待定'} · {periodLabel(l.start_period, l.end_period)}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="panel home-recent">
            <div className="panel-head"><h3 className="panel-title">最近完成</h3><span className="section-kicker">今天完成 {s.completedToday} 项</span></div>
            <div className="panel-body">
              {data.recentCompleted.length === 0 ? (
                <div style={{ color: 'var(--muted)', fontSize: 12, padding: '4px 0 2px' }}>完成的任务会留下记录，给你一点确定的进展感。</div>
              ) : data.recentCompleted.map((t) => (
                <div className="agenda-item" key={t.id}>
                  <CheckCircle2 size={15} color="var(--green)" style={{ flex: '0 0 auto', marginTop: 2 }} />
                  <div><div className="agenda-item-title" style={{ color: 'var(--muted)' }}>{t.title}</div><div className="agenda-item-sub">{formatDate(t.completed_at, 'M月D日 HH:mm')}{t.course_name ? ` · ${t.course_name}` : ''}</div></div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      {drawerTask && <TaskDrawer taskId={drawerTask} onClose={() => setDrawerTask(null)} />}
      {newOpen && <NewTaskModal onClose={() => setNewOpen(false)} />}
    </div>
    <button className="home-fab" type="button" onClick={() => setNewOpen(true)} aria-label="添加待办" title="添加待办">
      <Plus size={22} strokeWidth={2.4} />
    </button>
    </>
  );
}
