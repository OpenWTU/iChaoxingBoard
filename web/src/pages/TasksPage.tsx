import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Cpu, ListFilter, Plus, Search, Trophy, X } from 'lucide-react';
import { get, post } from '../api';
import { useApp } from '../context';
import type { Course, Task } from '../types';
import { cx, kindLabel, localDateKey } from '../utils';
import TaskRow from '../components/TaskRow';
import TaskDrawer from '../components/TaskDrawer';
import NewTaskModal from '../components/NewTaskModal';
import { PageHeader } from '../components/ui';

const KIND_TABS = [
  { key: 'all', label: '全部' },
  { key: 'homework', label: '作业' },
  { key: 'exam', label: '考试' },
  { key: 'chapter', label: '章节任务' },
  { key: 'activity', label: '活动' },
  { key: 'notice', label: '通知' },
];

const KIND_QUERY: Record<string, string[]> = {
  all: [],
  homework: ['homework'],
  exam: ['exam'],
  chapter: ['chapter'],
  activity: ['activity', 'live', 'discussion'],
  notice: ['notice'],
};

const GROUP_ORDER = ['已逾期', '今天', '明天', '接下来', '灵活安排', '已完成', '已忽略'];

function localDayOffset(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T12:00:00+08:00`);
  d.setUTCDate(d.getUTCDate() + days);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function groupOf(task: Task): string {
  if (task.completed) return '已完成';
  if (task.ignored) return '已忽略';
  if (!task.deadline) return '灵活安排';
  if (task.overdue) return '已逾期';
  const today = localDateKey();
  const day = localDateKey(task.deadline);
  if (day === today) return '今天';
  if (day === localDayOffset(today, 1)) return '明天';
  return '接下来';
}

export default function TasksPage() {
  const { refreshKey, bump, toast } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialKind = searchParams.get('kind') || 'all';
  const [kindTab, setKindTab] = useState(KIND_TABS.some((t) => t.key === initialKind) ? initialKind : 'all');
  const [status, setStatus] = useState('active');
  const [search, setSearch] = useState('');
  const [courseId, setCourseId] = useState('');
  const [sort, setSort] = useState<'deadline' | 'priority' | 'course' | 'score'>('deadline');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeCounts, setActiveCounts] = useState<Task[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [drawerTask, setDrawerTask] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);

  useEffect(() => {
    const kind = searchParams.get('kind') || 'all';
    const validKind = KIND_TABS.some((t) => t.key === kind) ? kind : 'all';
    if (validKind !== kindTab) setKindTab(validKind);
  }, [searchParams, kindTab]);

  useEffect(() => {
    get<{ courses: Course[] }>('/courses').then((d) => setCourses(d.courses)).catch(() => undefined);
  }, [refreshKey]);

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      if (status === 'active') {
        const active = await get<{ tasks: Task[] }>('/tasks?status=active&limit=2000');
        setTasks(active.tasks); setActiveCounts(active.tasks);
      } else {
        const [all, active] = await Promise.all([
          get<{ tasks: Task[] }>(`/tasks?status=${status}&limit=2000`),
          get<{ tasks: Task[] }>('/tasks?status=active&limit=2000'),
        ]);
        setTasks(all.tasks); setActiveCounts(active.tasks);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, [status]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const switchKind = (key: string) => {
    setKindTab(key);
    const next = new URLSearchParams(searchParams);
    if (key === 'all') next.delete('kind'); else next.set('kind', key);
    setSearchParams(next, { replace: true });
  };

  const countsByKind = useMemo(() => {
    const source = status === 'active' ? activeCounts : tasks;
    const map: Record<string, number> = { all: source.length };
    for (const tab of KIND_TABS) {
      if (tab.key === 'all') continue;
      const allowed = KIND_QUERY[tab.key];
      map[tab.key] = source.filter((t) => allowed.includes(t.kind)).length;
    }
    return map;
  }, [activeCounts, tasks, status]);

  const visible = useMemo(() => {
    const allowed = KIND_QUERY[kindTab] || [];
    const q = search.trim().toLowerCase();
    let list = tasks.filter((t) => {
      if (allowed.length && !allowed.includes(t.kind)) return false;
      if (courseId && t.course_id !== courseId) return false;
      if (q && !(`${t.title} ${t.course_name} ${t.description}`.toLowerCase().includes(q))) return false;
      return true;
    });
    if (sort === 'score') list = [...list].sort((a, b) => {
      const as = typeof a.score === 'number' ? a.score : Number.NEGATIVE_INFINITY;
      const bs = typeof b.score === 'number' ? b.score : Number.NEGATIVE_INFINITY;
      if (bs !== as) return bs - as;
      return String(b.completed_at || '').localeCompare(String(a.completed_at || ''));
    });
    else if (sort === 'priority') list = [...list].sort((a, b) => b.priorityScore - a.priorityScore);
    else if (sort === 'course') list = [...list].sort((a, b) => (a.course_name || 'zzz').localeCompare(b.course_name || 'zzz', 'zh-CN'));
    else list = [...list].sort((a, b) => {
      if (!a.deadline && !b.deadline) return 0;
      if (!a.deadline) return 1;
      if (!b.deadline) return -1;
      return new Date(a.deadline).getTime() - new Date(b.deadline).getTime();
    });
    return list;
  }, [tasks, kindTab, search, courseId, sort]);

  const grouped = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const task of visible) {
      const key = groupOf(task);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(task);
    }
    return GROUP_ORDER.filter((k) => map.has(k)).map((k) => ({ key: k, tasks: map.get(k)! }));
  }, [visible]);

  const gradeSummary = useMemo(() => {
    const assessments = visible.filter((t) => (t.kind === 'homework' || t.kind === 'exam') && t.completed);
    const graded = assessments.filter((t) => typeof t.score === 'number');
    const total = graded.reduce((sum, t) => sum + Number(t.score || 0), 0);
    return {
      completed: assessments.length,
      graded: graded.length,
      average: graded.length ? total / graded.length : null,
      highest: graded.length ? Math.max(...graded.map((t) => Number(t.score))) : null,
      fullCount: graded.filter((t) => Number(t.score) >= 100).length,
    };
  }, [visible]);

  const autoAll = async (onlyCurrentCourse = false) => {
    const targetCourseId = onlyCurrentCourse ? courseId : '';
    const targetName = targetCourseId ? (courses.find((c) => c.id === targetCourseId)?.name || '当前课程') : '';
    if (!window.confirm(`将把${targetCourseId ? `《${targetName}》` : '所有课程'}的未完成章节任务加入自动化队列？视频、阅读、文档会真实完成；章节测验默认只保存草稿，需要你手动提交，交卷前不会标记章节完成。继续吗？`)) return;
    setAutoBusy(true);
    try {
      const res = await post<{ queued: number }>('/automation/enqueue', { allChapters: true, ...(targetCourseId ? { courseId: targetCourseId } : {}) });
      toast(res.queued > 0 ? `已加入 ${res.queued} 个章节任务` : '没有需要新加入的章节任务', 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setAutoBusy(false); }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="收件箱"
        title="任务收件箱"
        description="作业、考试、章节任务点、课堂活动和通知都被拆成可勾选的条目，按截止时间分组，先处理最近的。"
        actions={<>
          <button className="btn" onClick={() => {
            setStatus('completed'); setKindTab('all');
            const next = new URLSearchParams(searchParams);
            next.delete('kind');
            setSearchParams(next, { replace: true });
            setSort('score');
          }}>
            <Trophy size={15} /> 已完成成绩
          </button>
          <button className="btn btn-soft" onClick={() => void autoAll(false)} disabled={autoBusy}>
            <Cpu size={15} /> {autoBusy ? '加入中…' : '自动学习全部章节'}
          </button>
          <button className="btn btn-primary" onClick={() => setNewOpen(true)}><Plus size={15} /> 添加待办</button>
        </>}
      />

      <section className="filter-panel" aria-label="任务筛选">
      <div className="toolbar task-toolbar">
        <div className="tabs" role="tablist" aria-label="任务类型">
          {KIND_TABS.map((tab) => (
            <button key={tab.key} role="tab" aria-selected={kindTab === tab.key} className={cx('tab', kindTab === tab.key && 'active')} onClick={() => switchKind(tab.key)}>
              {tab.label}<span className="count">{countsByKind[tab.key] ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="filters">
          <div className="search-box">
            <Search size={14} />
            <input className="input" placeholder="搜索任务或课程" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="搜索任务或课程" />
          </div>
          <select className="select inline-select" value={courseId} onChange={(e) => setCourseId(e.target.value)} aria-label="按课程筛选">
            <option value="">全部课程</option>
            {courses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="select inline-select" value={sort} onChange={(e) => setSort(e.target.value as any)} aria-label="排序方式">
            <option value="deadline">按截止时间</option>
            <option value="score">按分数</option>
            <option value="priority">按优先级</option>
            <option value="course">按课程</option>
          </select>
        </div>
      </div>

      <div className="toolbar task-status-toolbar">
        <div className="tabs status-tabs" role="tablist" aria-label="任务状态">
          {[['active', '待处理'], ['inbox', '含忽略'], ['completed', '已完成/成绩'], ['ignored', '已忽略'], ['all', '全部']].map(([k, label]) => (
            <button key={k} className={cx('tab', status === k && 'active')} onClick={() => setStatus(k)}>{label}</button>
          ))}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          {kindTab === 'chapter' && status === 'active' && (
            <button className="btn btn-soft btn-sm" onClick={() => void autoAll(true)} disabled={autoBusy}>
              <Cpu size={13} /> {autoBusy ? '加入中…' : courseId ? '批量完成本课程章节' : '批量完成全部章节'}
            </button>
          )}
          <span className="section-kicker"><ListFilter size={12} style={{ verticalAlign: -2, marginRight: 5 }} />当前显示 {visible.length} 条</span>
        </div>
      </div>
      </section>

      {status === 'completed' && (
        <div className="grade-strip">
          <div><span>已完成考试/作业</span><b>{gradeSummary.completed}</b></div>
          <div><span>已出分</span><b>{gradeSummary.graded}</b></div>
          <div><span>平均分</span><b>{gradeSummary.average == null ? '—' : gradeSummary.average.toFixed(1)}</b></div>
          <div><span>最高分</span><b>{gradeSummary.highest == null ? '—' : gradeSummary.highest}</b></div>
          <div><span>100 分及以上</span><b>{gradeSummary.fullCount}</b></div>
        </div>
      )}

      {error && <div className="inline-error"><span>任务读取失败：{error}</span><button className="btn btn-sm" onClick={() => void load()}>重试</button></div>}

      {loading ? (
        <div className="stack">
          {[0, 1, 2].map((i) => <div className="skeleton" key={i} style={{ height: 244, borderRadius: 18 }} />)}
        </div>
      ) : visible.length === 0 ? (
        <div className="panel">
          <div className="empty-state" style={{ padding: '56px 20px' }}>
            <div className="icon-wrap"><Search size={21} /></div>
            <h3>{search || courseId ? '没有符合条件的任务' : '这里暂时是空的'}</h3>
            <p>{search || courseId ? '换一个关键词，或者清除筛选再看看。' : '点右上角同步学习通，或添加一件自己的待办。'}</p>
            {(search || courseId) && <button className="btn btn-sm" onClick={() => { setSearch(''); setCourseId(''); }}><X size={13} /> 清除筛选</button>}
          </div>
        </div>
      ) : (
        <div className="stack" style={{ gap: 17 }}>
          {grouped.map((group) => (
            <section className="panel task-group" key={group.key}>
              <div className="panel-head" style={{ paddingBottom: 10 }}>
                <h3 className="panel-title">
                  <span style={{ width: 8, height: 8, borderRadius: 99, background: group.key === '已逾期' ? 'var(--orange)' : group.key === '今天' ? 'var(--amber)' : group.key === '已完成' ? 'var(--green)' : 'var(--blue)' }} />
                  {group.key}
                  <small>{group.tasks.length} 项</small>
                </h3>
              </div>
              <div className="panel-body flush">
                <div className="task-list">
                  {group.tasks.map((task) => <TaskRow key={task.id} task={task} onOpen={(t) => setDrawerTask(t.id)} />)}
                </div>
              </div>
            </section>
          ))}
        </div>
      )}

      {drawerTask && <TaskDrawer taskId={drawerTask} onClose={() => setDrawerTask(null)} />}
      {newOpen && <NewTaskModal onClose={() => setNewOpen(false)} />}
    </div>
  );
}
