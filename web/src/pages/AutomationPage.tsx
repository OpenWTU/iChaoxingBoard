import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../components/ui';
import {
  ChevronDown, ChevronUp, CircleCheck, CircleDashed, CircleX, ClipboardCheck, Cpu, ExternalLink,
  Info, LoaderCircle, RotateCcw, Send, Sparkles, TriangleAlert,
} from 'lucide-react';
import { get, post } from '../api';
import { useApp } from '../context';
import type { AutomationJob } from '../types';
import { cx, formatDate, kindLabel, safeHttpUrl } from '../utils';

const STATUS_META: Record<string, { label: string; color: string; icon: typeof CircleDashed }> = {
  queued: { label: '排队中', color: 'var(--muted)', icon: CircleDashed },
  running: { label: '执行中', color: 'var(--blue)', icon: LoaderCircle },
  completed: { label: '已完成', color: 'var(--green)', icon: CircleCheck },
  awaiting_submit: { label: '待手动提交', color: 'var(--blue)', icon: CircleCheck },
  waiting_verification: { label: '等待验证码', color: 'var(--orange)', icon: TriangleAlert },
  manual_required: { label: '需要人工', color: 'var(--orange)', icon: TriangleAlert },
  failed: { label: '失败', color: 'var(--orange)', icon: CircleX },
  cancelled: { label: '已取消', color: 'var(--muted)', icon: CircleX },
  superseded: { label: '已解决', color: 'var(--muted)', icon: CircleCheck },
};

export default function AutomationPage() {
  const { refreshKey, bump, toast } = useApp();
  const [jobs, setJobs] = useState<AutomationJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const inFlightRef = useRef(false);
  const load = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const data = await get<{ jobs: AutomationJob[] }>('/automation/jobs');
      setJobs(data.jobs);
    } catch { /* keep last */ } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load, refreshKey]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 3000);
    return () => clearInterval(timer);
  }, [load]);

  const stats = useMemo(() => {
    const counts: Record<string, number> = { queued: 0, running: 0, completed: 0, awaiting_submit: 0, manual_required: 0, failed: 0, cancelled: 0 };
    for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
    return counts;
  }, [jobs]);

  const active = jobs.filter((j) => ['running', 'queued', 'failed', 'manual_required', 'awaiting_submit', 'waiting_verification'].includes(j.status));
  const finished = jobs.filter((j) => j.status === 'completed').slice(0, 35);

  const enqueueAll = async () => {
    if (!window.confirm('将所有未完成的章节任务加入自动化队列？章节内的视频、文档、阅读、章节测验会依次处理；章节测验默认只保存草稿，需要你手动提交。')) return;
    setBusy('all');
    try {
      const res = await post<{ queued: number }>('/automation/enqueue', { allChapters: true });
      toast(res.queued ? `已加入 ${res.queued} 个章节任务` : '没有新的章节任务需要加入', 'success');
      await load(); bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const retryFromJob = async (job: AutomationJob) => {
    if (!job.task_id) return;
    setBusy(`retry-${job.id}`);
    try { await post('/automation/enqueue', { taskId: job.task_id }); toast('已重新加入队列', 'success'); await load(); bump(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const checkJobDraft = async (job: AutomationJob) => {
    if (!job.task_id) return;
    setBusy(`check-${job.id}`);
    try {
      await post('/automation/enqueue', { taskId: job.task_id, action: 'check' });
      toast('检查答案已加入队列', 'success'); await load(); bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const submitJobDraft = async (job: AutomationJob) => {
    if (!job.task_id) return;
    setBusy(`submit-${job.id}`);
    try {
      const res = await post<{ jobId: number; message: string }>(`/automation/homework/${encodeURIComponent(job.task_id)}/submit`);
      toast(res.message || '作业已提交', 'success'); await load(); bump();
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const cancelJob = async (job: AutomationJob) => {
    try { await post(`/automation/jobs/${job.id}/cancel`); toast('已取消排队', 'success'); await load(); }
    catch (e) { toast((e as Error).message, 'error'); }
  };

  const toggleExpand = (id: number) => {
    setExpanded((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="自动化"
        title="自动化流水线"
        description="章节任务点、阅读、文档、视频与章节测验可以交给后台；答题需要先配置 AI 接口。默认所有 AI 作答只保存草稿、不自动交卷，由你核对后手动提交；遇到验证码等限制会停下来提醒接管。"
        actions={<>
          <Link className="btn" to="/settings?tab=ai"><Sparkles size={15} /> AI 答题设置</Link>
          <button className="btn btn-primary" onClick={() => void enqueueAll()} disabled={busy === 'all'}>
            <Cpu size={15} /> {busy === 'all' ? '正在加入…' : '自动处理全部章节'}
          </button>
        </>}
      />

      <div className="info-banner">
        <Info size={16} />
        <div><b>它会怎么工作：</b>默认安全模式：章节测验与独立逐题作业都会逐题 AI 作答并保存为草稿，最后一题也仅保存，不提交试卷/作业；作业队列会停在“待手动提交”，你核对后可直接点该条目的“提交”（等同学习通提交按钮）或去原页面提交。只有在设置 → AI 答题里显式打开“允许 AI 自动提交”才会自动交卷。考试任务会进入考试入口、逐题 AI 作答并保存，开启自动提交后自动交卷；考试需要滑块验证码、人脸核验、特殊限制或遇到主观/编程题时会转人工。题干或选项中的图片会自动下载并交给多模态 AI 识别。</div>
      </div>

      <div className="auto-status-grid">
        <div className="auto-status auto-status-blue"><b>{stats.running}</b><span>正在执行</span></div>
        <div className="auto-status auto-status-neutral"><b>{stats.queued}</b><span>排队中</span></div>
        <div className="auto-status auto-status-green"><b>{stats.completed}</b><span>已完成</span></div>
        <div className="auto-status auto-status-blue"><b>{stats.awaiting_submit}</b><span>待手动提交</span></div>
        <div className="auto-status auto-status-orange"><b>{stats.manual_required}</b><span>需要人工</span></div>
        <div className="auto-status auto-status-orange"><b>{stats.failed}</b><span>失败</span></div>
      </div>

      <div className="content-grid">
        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">当前队列 <small>每 3 秒自动刷新</small></h3></div>
            <div className="panel-body flush">
              {loading ? (
                <div className="loading-page" style={{ minHeight: 160 }}><LoaderCircle size={20} className="spin" /></div>
              ) : active.length === 0 ? (
                <div className="empty-state" style={{ padding: '35px 18px' }}>
                  <div className="icon-wrap"><CircleCheck size={21} /></div>
                  <h3>队列是空的</h3>
                  <p>没有正在等待或需要接管的任务。可以在任务页对某一章点“自动”，或点右上角处理全部章节。</p>
                </div>
              ) : active.map((job) => {
                const meta = STATUS_META[job.status] || STATUS_META.queued;
                const Icon = meta.icon;
                const open = expanded.has(job.id);
                return (
                  <div className={cx('auto-item', `auto-item-${job.status}`)} key={job.id}>
                    <div className="auto-item-top">
                      <div style={{ minWidth: 0 }}>
                        <div className="auto-item-title">
                          <span style={{ color: meta.color, verticalAlign: -3, marginRight: 6, display: 'inline-flex' }}><Icon size={15} className={job.status === 'running' ? 'spin' : ''} /></span>
                          {job.title}
                        </div>
                        <div className="auto-message">{job.course_name ? `${job.course_name} · ` : ''}{job.task_kind ? `${kindLabel(job.task_kind)} · ` : ''}{job.message || meta.label}</div>
                      </div>
                      <span className="chip" style={{ color: meta.color }}>{meta.label}</span>
                    </div>
                    {(job.status === 'running' || job.progress > 0) && (
                      <div className="auto-progress"><i style={{ width: `${job.status === 'completed' ? 100 : job.progress}%` }} /></div>
                    )}
                    <div className="auto-actions">
                      {job.task_kind === 'homework' && job.status === 'awaiting_submit' && job.task_id && (
                        <>
                          <button className="btn btn-submit btn-sm" onClick={() => void submitJobDraft(job)} disabled={busy !== ''}>
                            <Send size={13} /> {busy === `submit-${job.id}` ? '提交中…' : '提交'}
                          </button>
                          <button className="btn btn-soft btn-sm" onClick={() => void checkJobDraft(job)} disabled={busy !== ''}>
                            <ClipboardCheck size={13} /> {busy === `check-${job.id}` ? '入队中…' : '检查答案'}
                          </button>
                        </>
                      )}
                      {(job.status === 'queued' || job.status === 'waiting_verification') && <button className="btn btn-sm" onClick={() => void cancelJob(job)}><CircleX size={13} /> 取消</button>}
                      {['manual_required', 'failed', 'cancelled'].includes(job.status) && job.task_id && <button className="btn btn-soft btn-sm" onClick={() => void retryFromJob(job)} disabled={busy === `retry-${job.id}`}><RotateCcw size={13} /> 重新处理</button>}
                      {safeHttpUrl(job.task_url) && <a className="btn btn-ghost btn-sm" href={safeHttpUrl(job.task_url)!} target="_blank" rel="noreferrer"><ExternalLink size={13} /> 去学习通</a>}
                      <button className="btn btn-link btn-sm auto-log-link" onClick={() => toggleExpand(job.id)}>{open ? <ChevronUp size={13} /> : <ChevronDown size={13} />} {open ? '收起日志' : '查看日志'}</button>
                      <span className="section-kicker auto-meta">#{job.id}{job.finished_at ? ` · ${formatDate(job.finished_at, 'M月D日 HH:mm')}` : ''}</span>
                    </div>
                    {open && <div className="auto-log">{job.log || '暂时没有日志。'}</div>}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">最近完成 <small>{stats.completed} 项</small></h3></div>
            <div className="panel-body flush">
              {finished.length === 0 ? <div className="empty-state" style={{ padding: '25px 18px' }}><p>完成的任务会记录在这里。</p></div> : finished.map((job) => (
                <div className={cx('auto-item', `auto-item-${job.status}`)} key={job.id}>
                  <div className="auto-item-top">
                    <div style={{ minWidth: 0 }}>
                      <div className="auto-item-title" style={{ color: 'var(--muted)' }}><CircleCheck size={15} color="var(--green)" style={{ verticalAlign: -3, marginRight: 6 }} />{job.title}</div>
                      <div className="auto-message">{job.course_name || '学习通'} · {formatDate(job.finished_at, 'M月D日 HH:mm')}</div>
                    </div>
                    {job.log && <button className="btn btn-link btn-sm" onClick={() => toggleExpand(job.id)}>{expanded.has(job.id) ? '收起' : '日志'}</button>}
                  </div>
                  {expanded.has(job.id) && <div className="auto-log">{job.log}</div>}
                </div>
              ))}
            </div>
          </section>
        </div>

        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">自动化能做什么</h3></div>
            <div className="panel-body">
              <div className="agenda-item"><CircleCheck size={15} color="var(--green)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">章节视频 / 音频</div><div className="agenda-item-sub">取视频状态并上报学习进度</div></div></div>
              <div className="agenda-item"><CircleCheck size={15} color="var(--green)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">文档与阅读任务</div><div className="agenda-item-sub">调用学习通任务点接口并确认完成状态</div></div></div>
              <div className="agenda-item"><CircleCheck size={15} color="var(--green)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">章节测验</div><div className="agenda-item-sub">解析题目 → AI 作答 → 默认保存草稿，等待你手动提交</div></div></div>
              <div className="agenda-item"><CircleCheck size={15} color="var(--green)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">独立逐题作业</div><div className="agenda-item-sub">单选/多选逐题 AI 作答并保存草稿，默认不提交；图片题送多模态模型</div></div></div>
              <div className="agenda-item"><CircleCheck size={15} color="var(--green)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">考试</div><div className="agenda-item-sub">进入考试 → 逐题 AI 作答 → 保存 → 按设置自动交卷；限时和开考时间由服务端校验</div></div></div>
              <div className="agenda-item"><TriangleAlert size={15} color="var(--orange)" style={{ flex: '0 0 auto' }} /><div><div className="agenda-item-title">需要人工接管</div><div className="agenda-item-sub">滑块验证码、主观/编程题、分组任务、人脸核验、实时签到等</div></div></div>
            </div>
          </section>
          <section className="panel">
            <div className="panel-head"><h3 className="panel-title">运行提示</h3></div>
            <div className="panel-body">
              <div className="drawer-note">同一时间只处理一个章节，避免触发学习通风控。完成后的任务会自动从待办中消失，并触发日程重排。</div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
