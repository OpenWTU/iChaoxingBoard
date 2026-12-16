import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, BookOpen, CalendarClock, Cpu, GraduationCap, Trophy } from 'lucide-react';
import { get, post } from '../api';
import { useApp } from '../context';
import type { Course, Task, TimetableLesson } from '../types';
import { formatDate, percent, rankPercentLabel, weekDayLetter } from '../utils';
import TaskRow from '../components/TaskRow';
import TaskDrawer from '../components/TaskDrawer';

interface Detail { course: Course; tasks: Task[]; timetable: TimetableLesson[]; }

export default function CourseDetailPage() {
  const { id } = useParams();
  const { refreshKey, bump, toast } = useApp();
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [drawerTask, setDrawerTask] = useState<string | null>(null);
  const [autoBusy, setAutoBusy] = useState(false);

  const load = useCallback(() => {
    if (!id) return;
    setError('');
    get<Detail>(`/courses/${encodeURIComponent(id)}`).then(setData).catch((e) => setError(e.message));
  }, [id]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const pending = useMemo(() => data?.tasks.filter((t) => !t.completed) || [], [data]);
  const done = useMemo(() => data?.tasks.filter((t) => t.completed) || [], [data]);
  const pendingChapters = useMemo(() => pending.filter((t) => t.kind === 'chapter' && !t.ignored), [pending]);
  const pct = data ? percent(data.course.progress) : '0%';

  if (error) return <div className="page"><div className="inline-error">课程读取失败：{error}</div><Link className="btn" to="/courses"><ArrowLeft size={14} /> 返回课程</Link></div>;
  if (!data) return <div className="page"><div className="skeleton" style={{ height: 150, borderRadius: 20 }} /></div>;
  const c = data.course;

  const batchChapters = async () => {
    if (pendingChapters.length === 0) return;
    if (!window.confirm(`将把《${c.name}》的 ${pendingChapters.length} 个章节任务加入自动处理队列？视频、阅读、文档会真实完成；章节测验默认只保存草稿，需要你手动提交，交卷前不会标记章节完成。`)) return;
    setAutoBusy(true);
    try {
      const res = await post<{ queued: number }>('/automation/enqueue', { allChapters: true, courseId: c.id });
      toast(res.queued > 0 ? `已加入 ${res.queued} 个章节任务` : '没有需要新加入的章节任务', 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setAutoBusy(false); }
  };

  return (
    <div className="page narrow">
      <div style={{ marginBottom: 14 }}><Link className="btn btn-sm" to="/courses"><ArrowLeft size={14} /> 全部课程</Link></div>
      <section className="course-hero" style={{ '--course-color': c.color } as React.CSSProperties}>
        <div>
          <h1>{c.name}</h1>
          <p>{c.teacher || '教师未标注'} · 已同步 {c.synced_at ? new Date(c.synced_at).toLocaleDateString('zh-CN') : '—'}</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
            <span className="chip blue"><BookOpen size={13} /> {pending.length} 项待办</span>
            <span className="chip green"><GraduationCap size={13} /> {c.task_done}/{c.task_total || '—'} 章节完成</span>
            {typeof c.course_rank === 'number' && (
              <span className="chip amber"><Trophy size={13} /> 第 {c.course_rank} 名{c.rank_total ? ` / ${c.rank_total} 人` : ''}</span>
            )}
          </div>
        </div>
        <div className="ring" style={{ background: `conic-gradient(${c.color} ${pct}, var(--paper-3) 0)` }}><span>{pct}</span></div>
      </section>

      <div className="content-grid">
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h3 className="panel-title">这门课的待办 <small>{pending.length} 项</small></h3>
              {pendingChapters.length > 0 && (
                <button className="btn btn-soft btn-sm" onClick={() => void batchChapters()} disabled={autoBusy}>
                  <Cpu size={13} /> {autoBusy ? '加入中…' : `批量完成章节（${pendingChapters.length}）`}
                </button>
              )}
            </div>
            <div className="panel-body flush">
              {pending.length === 0 ? (
                <div className="empty-state" style={{ padding: '30px 16px' }}><div className="icon-wrap"><BookOpen size={20} /></div><h3>这门课清空了</h3><p>没有未完成任务，可以回任务收件箱看看别的课。</p></div>
              ) : (
                <div className="task-list">{pending.map((task) => <TaskRow key={task.id} task={task} onOpen={(t) => setDrawerTask(t.id)} />)}</div>
              )}
            </div>
          </section>
          {done.length > 0 && (
            <section className="panel">
              <div className="panel-head"><h3 className="panel-title">已完成 <small>{done.length} 项</small></h3></div>
              <div className="panel-body flush"><div className="task-list">{done.map((task) => <TaskRow key={task.id} task={task} onOpen={(t) => setDrawerTask(t.id)} />)}</div></div>
            </section>
          )}
        </div>
        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">我的课程排名 <small>学习通进度统计</small></h3><Trophy size={16} color="var(--amber)" /></div>
            <div className="panel-body">
              {typeof c.course_rank === 'number' ? (
                <>
                  <div className="rank-hero">
                    <div>
                      <span className="rank-hero-label">班级排名</span>
                      <b>第 {c.course_rank} 名</b>
                      <small>/ {c.rank_total ?? '—'} 人</small>
                    </div>
                    <span className="rank-hero-pct">{rankPercentLabel(c.course_rank, c.rank_total)}</span>
                  </div>
                  <div className="rank-metrics">
                    <div><span>任务完成</span><b>{c.rank_task_done ?? '—'}/{c.rank_task_total ?? '—'}</b></div>
                    <div><span>讨论数</span><b>{c.rank_discussions ?? '—'}</b></div>
                    <div><span>章节学习次数</span><b>{c.rank_visits ?? '—'}</b></div>
                    <div><span>学习天数</span><b>{c.rank_study_days ?? '—'} 天</b></div>
                  </div>
                  {c.rank_updated_at && (
                    <div className="drawer-note" style={{ marginTop: 11 }}>
                      数据来自学习通“进度统计”，更新于 {formatDate(c.rank_updated_at, 'M月D日 HH:mm')}。排名按当前课程任务完成进度计算，可点进学习通统计页核对。
                    </div>
                  )}
                </>
              ) : (
                <div className="drawer-note">学习通暂未提供这门课的排名数据（可能暂无课程任务或未参与进度统计）。</div>
              )}
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">上课时间</h3><CalendarClock size={16} color="var(--muted)" /></div>
            <div className="panel-body">
              {data.timetable.length === 0 ? <div style={{ color: 'var(--muted)', fontSize: 12 }}>课表中没有找到这门课的时间。</div> : (
                data.timetable.map((l, i) => (
                  <div className="agenda-item" key={`${l.id}-${i}`}>
                    <span className="agenda-time">周{weekDayLetter(l.day_of_week)}</span>
                    <div><div className="agenda-item-title">{l.start_time} – {l.end_time}</div><div className="agenda-item-sub">{l.room || '教室待定'} · 第 {l.start_period}–{l.end_period} 节</div></div>
                  </div>
                ))
              )}
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">课程节奏</h3></div>
            <div className="panel-body">
              <div className="drawer-note" style={{ borderLeftColor: c.color }}>已完成 {c.task_done} / {c.task_total || '—'} 个章节任务点。作业和考试会在新发布时自动进入待办；如果章节任务未完成，右上角可以一键交给自动化队列。</div>
            </div>
          </section>
        </div>
      </div>
      {drawerTask && <TaskDrawer taskId={drawerTask} onClose={() => setDrawerTask(null)} />}
    </div>
  );
}
