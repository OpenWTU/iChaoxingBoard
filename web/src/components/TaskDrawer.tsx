import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarClock, Check, ClipboardCheck, Cpu, ExternalLink, LoaderCircle, Pin, Sparkles, X, EyeOff,
} from 'lucide-react';
import type { AutomationJob, Task, TimeBlock } from '../types';
import { get, patch, post } from '../api';
import { useApp } from '../context';
import { countdownLabel, cx, formatDate, formatFull, kindClass, kindLabel, localTime, safeHttpUrl } from '../utils';

interface AiTraceSummary {
  id: number; job_id: number | null; mode: string; question_index: number | null; question_id: string | null;
  question_type: string | null; question_title: string | null; draft_answer: string | null; answer: string | null;
  model: string | null; error: string | null; created_at: string; duration_ms: number | null;
}
interface DetailData { task: Task; blocks: TimeBlock[]; jobs: AutomationJob[]; aiTraces?: AiTraceSummary[]; }

export default function TaskDrawer({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { bump, toast } = useApp();
  const [data, setData] = useState<DetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [traceDetail, setTraceDetail] = useState<any | null>(null);
  const [traceLoading, setTraceLoading] = useState<number | null>(null);

  const reqSeqRef = useRef(0);
  const load = useCallback(() => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    get<DetailData>(`/tasks/${encodeURIComponent(taskId)}`)
      .then((res) => { if (reqSeqRef.current === seq) setData(res); })
      .catch((e) => { if (reqSeqRef.current === seq) toast(e.message, 'error'); })
      .finally(() => { if (reqSeqRef.current === seq) setLoading(false); });
  }, [taskId, toast]);

  useEffect(() => {
    load();
    return () => { reqSeqRef.current += 1; };
  }, [load]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const update = async (body: Record<string, unknown>, message: string) => {
    setBusy('update');
    try { await patch(`/tasks/${encodeURIComponent(taskId)}`, body); toast(message, 'success'); load(); bump(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const enqueue = async () => {
    setBusy('auto');
    try { await post('/automation/enqueue', { taskId }); toast('已加入自动化队列', 'success'); load(); bump(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const checkDraft = async () => {
    setBusy('check');
    try { await post('/automation/enqueue', { taskId, action: 'check' }); toast('草稿检查已加入队列', 'success'); load(); bump(); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const toggleTrace = async (id: number) => {
    if (traceDetail?.id === id) { setTraceDetail(null); return; }
    setTraceLoading(id);
    try { setTraceDetail(await get<any>(`/ai-traces/${id}`)); }
    catch (e) { toast((e as Error).message, 'error'); }
    finally { setTraceLoading(null); }
  };

  return createPortal(
    <div className="overlay" onClick={onClose} role="presentation">
      <aside className="drawer" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} aria-label="任务详情">
        <div className="drawer-head">
          <div style={{ minWidth: 0 }}>
            <span className={cx('kind-badge', data && kindClass(data.task.kind))}>{data ? kindLabel(data.task.kind) : '任务'}</span>
            <h2 className="drawer-title">{data?.task.title || '读取中…'}</h2>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="关闭"><X size={18} /></button>
        </div>
        <div className="drawer-body">
          {loading && !data ? (
            <div className="loading-page" style={{ minHeight: 160 }}><LoaderCircle size={20} className="spin" /></div>
          ) : data ? (
            <>
              <div className="drawer-facts">
                <div className="fact"><span>所属课程</span><b>{data.task.course_name || '未关联课程'}</b></div>
                <div className="fact"><span>来源状态</span><b>{data.task.status || (data.task.kind === 'todo' ? '手动待办' : '—')}</b></div>
                {typeof data.task.score === 'number' && (
                  <div className="fact"><span>成绩</span><b className="score-text">{data.task.score} 分</b></div>
                )}
                {data.task.completed && data.task.completed_at && (
                  <div className="fact"><span>完成时间</span><b>{formatFull(data.task.completed_at)}</b></div>
                )}
                <div className="fact"><span>截止时间</span><b>{formatFull(data.task.deadline)}</b></div>
                <div className="fact"><span>距离现在</span><b className={data.task.overdue ? 'text-urgent' : ''}>{countdownLabel(data.task.deadline, Boolean(data.task.completed))}</b></div>
                <div className="fact"><span>预计用时</span><b>{data.task.estimated_minutes || 45} 分钟</b></div>
                <div className="fact"><span>上次同步</span><b>{formatDate(data.task.synced_at, 'M月D日 HH:mm')}</b></div>
              </div>
              {data.task.description && (
                <div>
                  <div className="drawer-section-title">说明</div>
                  <div className="drawer-note">{data.task.description}</div>
                </div>
              )}
              <div>
                <div className="drawer-section-title">已安排的学习时段</div>
                {data.blocks.filter((b) => b.status !== 'cancelled').length === 0 ? (
                  <div className="drawer-note">还没有安排具体时段。可以运行自动排程，或在日程页手动添加。</div>
                ) : data.blocks.filter((b) => b.status !== 'cancelled').map((b) => (
                  <div key={b.id} className="agenda-item">
                    <span className="agenda-time">{localTime(b.start_at)}</span>
                    <div>
                      <div className="agenda-item-title">{formatDate(b.start_at, 'M月D日')} · {b.minutes} 分钟</div>
                      <div className="agenda-item-sub">{b.status === 'done' ? '已完成' : b.source === 'auto' ? '自动排程' : '手动安排'}{b.explanation ? ` · ${b.explanation}` : ''}</div>
                    </div>
                  </div>
                ))}
              </div>
              {data.jobs.length > 0 && (
                <div>
                  <div className="drawer-section-title">自动化记录</div>
                  {data.jobs.map((j) => (
                    <div key={j.id} className="agenda-item">
                      <span className="agenda-time" style={{ width: 58 }}>#{j.id}</span>
                      <div>
                        <div className="agenda-item-title">{statusText(j.status)} <span style={{ color: 'var(--muted)', fontWeight: 400 }}>· {j.progress}%</span></div>
                        <div className="agenda-item-sub">{j.message || '—'}{j.finished_at ? ` · ${formatDate(j.finished_at, 'M月D日 HH:mm')}` : ''}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {data.aiTraces && data.aiTraces.length > 0 && (
                <div>
                  <div className="drawer-section-title"><Sparkles size={13} style={{ verticalAlign: -2, marginRight: 5 }} />AI 思考记录 <span style={{ color: 'var(--muted)', fontWeight: 400 }}>共 {data.aiTraces.length} 条</span></div>
                  <div className="ai-trace-list">
                    {data.aiTraces.map((trace) => (
                      <div key={trace.id} className="ai-trace-item">
                        <button className="ai-trace-head" onClick={() => void toggleTrace(trace.id)}>
                          <span className={`ai-trace-mode mode-${trace.mode}`}>{
                            trace.mode === 'transcribe' ? '读图'
                              : trace.mode === 'transcribe_cache' ? '读图缓存'
                                : trace.mode === 'verify' ? 'Pro盲答'
                                  : trace.mode === 'arbitrate' ? 'Pro裁决'
                                    : trace.mode === 'review' ? '复查'
                                      : trace.mode === 'multiple' ? '多选' : '作答'
                          }</span>
                          <span className="ai-trace-title">{trace.question_index ? `第 ${trace.question_index} 题 · ` : ''}{trace.question_title || `记录 #${trace.id}`}</span>
                          <span className="ai-trace-answer">{traceLoading === trace.id ? '读取中…' : trace.error ? '失败' : trace.answer || '—'}</span>
                        </button>
                        {traceDetail?.id === trace.id && (
                          <div className="ai-trace-detail">
                            <div className="ai-trace-meta">{traceDetail.model || '—'} · {formatDate(traceDetail.created_at, 'M月D日 HH:mm:ss')} · {traceDetail.duration_ms != null ? `${(traceDetail.duration_ms / 1000).toFixed(1)}s` : '—'}</div>
                            <div><b>完整题目数据</b><pre>{traceDetail.question_title || '—'}{'\n'}{traceDetail.options_json || '[]'}{'\n'}{traceDetail.images_json || '[]'}</pre></div>
                            <div><b>模型输入</b><pre>{traceDetail.request_json || '—'}</pre></div>
                            <div><b>思考过程 reasoning_content</b><pre>{traceDetail.reasoning || '（无）'}</pre></div>
                            <div><b>模型原始输出</b><pre>{traceDetail.content || '—'}</pre></div>
                            <div><b>最终答案</b><pre>{traceDetail.answer || '—'}</pre></div>
                            {traceDetail.error && <div><b>错误</b><pre>{traceDetail.error}</pre></div>}
                            <a href={`/api/ai-traces/${trace.id}`} target="_blank" rel="noreferrer" style={{ color: 'var(--blue-2)', fontWeight: 600 }}>查看完整记录 JSON ↗</a>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="empty-state"><p>任务不存在或已被删除。</p></div>
          )}
        </div>
        {data && (
          <div className="drawer-foot">
            {(data.task.kind === 'chapter' || data.task.kind === 'homework' || data.task.kind === 'exam') && !data.task.completed && (
              <button className="btn btn-primary btn-sm" disabled={busy !== ''} onClick={() => void enqueue()}>
                <Cpu size={14} /> {busy === 'auto' ? '加入中…' : data.task.kind === 'exam' ? 'AI 自动考试' : data.task.kind === 'homework' ? 'AI 作答并保存' : '自动学习这一章'}
              </button>
            )}
            {data.task.kind === 'homework' && !data.task.completed && (
              <button className="btn btn-soft btn-sm" disabled={busy !== ''} onClick={() => void checkDraft()}>
                <ClipboardCheck size={14} /> {busy === 'check' ? '加入中…' : '检查草稿'}
              </button>
            )}
            {(() => {
              const safeUrl = safeHttpUrl(data.task.url || data.task.detail_url);
              return safeUrl ? (
                <a className={`btn ${data.task.completed ? 'btn-soft' : 'btn-ghost'} btn-sm`} href={safeUrl} target="_blank" rel="noreferrer">
                  <ExternalLink size={14} /> {data.task.completed ? '查看学习通记录' : '去学习通处理'}
                </a>
              ) : null;
            })()}
            {!data.task.completed && (
              <button className="btn btn-sm" disabled={busy !== ''} onClick={() => void update({ completed: true }, '已标记完成')}>
                <Check size={14} /> 标记完成
              </button>
            )}
            <button className="btn btn-sm" disabled={busy !== ''} onClick={() => void update({ pinned: !data.task.pinned }, data.task.pinned ? '已取消置顶' : '已置顶')}>
              <Pin size={14} /> {data.task.pinned ? '取消置顶' : '置顶'}
            </button>
            <button className="btn btn-sm" disabled={busy !== ''} onClick={() => void update({ ignored: !data.task.ignored }, data.task.ignored ? '已恢复任务' : '已忽略')}>
              <EyeOff size={14} /> {data.task.ignored ? '恢复' : '忽略'}
            </button>
          </div>
        )}
      </aside>
    </div>,
    document.body,
  );
}

function statusText(status: string): string {
  const map: Record<string, string> = {
    queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', manual_required: '需要人工处理',
    awaiting_submit: '待手动提交', waiting_verification: '等待验证码', cancelled: '已取消', superseded: '已解决',
  };
  return map[status] || status;
}
