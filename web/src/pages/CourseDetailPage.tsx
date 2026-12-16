import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, BookOpen, CalendarClock, GraduationCap } from 'lucide-react';
import { get } from '../api';
import { useApp } from '../context';
import type { Course, Task, TimetableLesson } from '../types';
import { percent, weekDayLetter } from '../utils';
import TaskRow from '../components/TaskRow';
import TaskDrawer from '../components/TaskDrawer';

interface Detail { course: Course; tasks: Task[]; timetable: TimetableLesson[]; }

export default function CourseDetailPage() {
  const { id } = useParams();
  const { refreshKey } = useApp();
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [drawerTask, setDrawerTask] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!id) return;
    setError('');
    get<Detail>(`/courses/${encodeURIComponent(id)}`).then(setData).catch((e) => setError(e.message));
  }, [id]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const pending = useMemo(() => data?.tasks.filter((t) => !t.completed) || [], [data]);
  const done = useMemo(() => data?.tasks.filter((t) => t.completed) || [], [data]);
  const pct = data ? percent(data.course.progress) : '0%';

  if (error) return <div className="page"><div className="inline-error">课程读取失败：{error}</div><Link className="btn" to="/courses"><ArrowLeft size={14} /> 返回课程</Link></div>;
  if (!data) return <div className="page"><div className="skeleton" style={{ height: 150, borderRadius: 20 }} /></div>;
  const c = data.course;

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
          </div>
        </div>
        <div className="ring" style={{ background: `conic-gradient(${c.color} ${pct}, var(--paper-3) 0)` }}><span>{pct}</span></div>
      </section>

      <div className="content-grid">
        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">这门课的待办 <small>{pending.length} 项</small></h3></div>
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

