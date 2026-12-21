import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, BookOpen, GraduationCap, Trophy } from 'lucide-react';
import { get, patch } from '../api';
import { useApp } from '../context';
import type { Course } from '../types';
import { formatDate, rankPercentLabel } from '../utils';
import { PageHeader } from '../components/ui';

export default function CoursesPage() {
  const { refreshKey, bump, toast } = useApp();
  const [courses, setCourses] = useState<Course[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());

  const load = useCallback(() => {
    setLoading(true); setError('');
    get<{ courses: Course[] }>('/courses').then((d) => setCourses(d.courses)).catch((e) => setError(e.message)).finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load, refreshKey]);

  const totalPending = useMemo(() => courses.reduce((sum, c) => sum + (c.pending_count || 0), 0), [courses]);

  const togglePlan = async (course: Course) => {
    const next = !Boolean(course.auto_plan_enabled);
    setBusyIds((prev) => { const s = new Set(prev); s.add(course.id); return s; });
    try {
      const res = await patch<any>(`/courses/${encodeURIComponent(course.id)}`, { autoPlanEnabled: next });
      if (next) toast(`已开启《${course.name}》自动排程${res.result?.plannedBlocks ? `，新排入 ${res.result.plannedBlocks} 个学习时段` : ''}`, 'success');
      else toast(`已关闭《${course.name}》自动排程，相关未开始时段已移除`, 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally {
      setBusyIds((prev) => { const s = new Set(prev); s.delete(course.id); return s; });
    }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="课程中心"
        title="课程"
        description="每门课的完成进度、我的班级排名、待办任务和下一场截止都放在这里。排名来自学习通“进度统计”，详细到任务完成、讨论、章节学习和学习天数。"
        actions={<>
          <span className="chip blue"><BookOpen size={13} /> {courses.length} 门课程</span>
          <span className="chip amber"><GraduationCap size={13} /> {totalPending} 项待办</span>
        </>}
      />
      {error && <div className="inline-error"><span>课程读取失败：{error}</span><button className="btn btn-sm" onClick={load}>重试</button></div>}
      {loading ? (
        <div className="course-grid">{[0, 1, 2, 3].map((i) => <div className="skeleton" key={i} style={{ height: 190, borderRadius: 18 }} />)}</div>
      ) : courses.length === 0 ? (
        <div className="panel"><div className="empty-state"><div className="icon-wrap"><BookOpen size={21} /></div><h3>还没有课程</h3><p>同步一次学习通，课程会出现在这里。</p></div></div>
      ) : (
        <div className="course-grid">
          {courses.map((c) => {
            const pct = Math.round(Math.max(0, Math.min(1, c.progress)) * 100);
            return (
              <article key={c.id} className="course-card" style={{ '--course-color': c.color, '--pct': `${pct}%` } as React.CSSProperties}>
                <Link to={`/courses/${encodeURIComponent(c.id)}`} className="course-card-main">
                  <div className="course-card-top">
                    <div style={{ minWidth: 0 }}>
                      <div className="course-name">{c.name}</div>
                      <div className="course-teacher">{c.teacher || '教师未标注'}</div>
                    </div>
                    <div className="ring"><span>{pct}%</span></div>
                  </div>
                  <div className="course-progress" aria-label={`章节完成 ${pct}%`}><i style={{ width: `${pct}%` }} /></div>
                  {typeof c.course_rank === 'number' ? (
                    <div className="course-rank-block">
                      <div className="course-rank-head">
                        <span className="course-rank-badge"><Trophy size={12} /> 第 {c.course_rank} 名{c.rank_total ? ` / ${c.rank_total} 人` : ''}</span>
                        <span className="course-rank-pct">{rankPercentLabel(c.course_rank, c.rank_total)}</span>
                      </div>
                      <div className="course-rank-detail">
                        <span>任务 {c.rank_task_done ?? '—'}/{c.rank_task_total ?? '—'}</span>
                        <span>讨论 {c.rank_discussions ?? '—'}</span>
                        <span>访问 {c.rank_visits ?? '—'}</span>
                        <span>学习 {c.rank_study_days ?? '—'} 天</span>
                      </div>
                    </div>
                  ) : (
                    <div className="course-rank-empty">学习通暂无这门课的排名数据</div>
                  )}
                  <div className="course-foot">
                    <div className="course-counts">
                      <div><b>{c.pending_count ?? 0}</b><span>待办</span></div>
                      <div><b>{c.task_done}/{c.task_total}</b><span>章节完成</span></div>
                    </div>
                    <div className="course-next">
                      {c.next_deadline ? `最近截止 ${formatDate(c.next_deadline, 'M月D日 HH:mm')}` : '暂无近期截止'}
                      <ArrowUpRight size={13} style={{ display: 'block', marginLeft: 'auto', marginTop: 4 }} />
                    </div>
                  </div>
                </Link>
                <div className="course-plan-toggle">
                  <label className="check-line">
                    <input
                      type="checkbox"
                      checked={Boolean(c.auto_plan_enabled)}
                      disabled={busyIds.has(c.id)}
                      onChange={() => void togglePlan(c)}
                    />
                    <span>自动排程</span>
                  </label>
                  <span className="toggle-hint">{busyIds.has(c.id) ? '保存中…' : c.auto_plan_enabled ? '已开启' : '默认关闭'}</span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
