import { Check, ClipboardCheck, Cpu, ExternalLink, Pin, MoreHorizontal } from 'lucide-react';
import type { Task } from '../types';
import { useApp } from '../context';
import { patch } from '../api';
import { countdownLabel, cx, formatDate, kindClass, kindLabel } from '../utils';

interface Props {
  task: Task;
  onOpen: (task: Task) => void;
  compact?: boolean;
}

export default function TaskRow({ task, onOpen }: Props) {
  const { bump, toast, syncNow } = useApp();
  const completed = Boolean(task.completed);
  const toggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await patch(`/tasks/${encodeURIComponent(task.id)}`, { completed: !completed });
      bump();
      toast(completed ? '已恢复为待办' : '已标记完成', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  const pin = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await patch(`/tasks/${encodeURIComponent(task.id)}`, { pinned: !task.pinned });
      bump();
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  const hasLink = Boolean(task.url || task.detail_url);
  const checkDraft = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await fetch('/api/automation/enqueue', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: task.id, action: 'check' }),
      });
      if (!res.ok) throw new Error('检查入队失败');
      toast('草稿检查已加入队列', 'success'); bump();
    } catch { toast('加入检查队列失败', 'error'); }
  };
  return (
    <div className={cx('task-row', completed && 'done')}>
      <button className={cx('check-circle', completed && 'checked')} onClick={toggle} aria-label={completed ? '恢复为未完成' : '标记完成'}>
        <Check size={12} strokeWidth={3} />
      </button>
      <div className="task-main">
        <div className="task-checkbox-row">
          <button className="btn-link" style={{ textAlign: 'left', fontWeight: 600, lineHeight: 1.45 }} onClick={() => onOpen(task)}>
            <span className="task-title">{task.title}</span>
          </button>
        </div>
        <div className="task-meta">
          <span className={cx('kind-badge', kindClass(task.kind))}>{kindLabel(task.kind)}</span>
          {task.course_name && <span>{task.course_name}</span>}
          {task.course_name && task.deadline && <span className="sep">/</span>}
          {task.deadline && <span>{formatDate(task.deadline)}</span>}
          {task.status && task.kind !== 'todo' && <><span className="sep">/</span><span>{task.status}</span></>}
        </div>
      </div>
      <div className="task-side">
        {completed && typeof task.score === 'number' && (
          <span className="score-pill" title="学习通成绩">{task.score} 分</span>
        )}
        {task.deadline && !completed && (
          <span className={cx('deadline-pill', task.overdue && 'urgent', task.dueSoon && 'soon')}>{countdownLabel(task.deadline)}</span>
        )}
        <div className="row-actions">
          {(task.kind === 'chapter' || task.kind === 'homework' || task.kind === 'exam') && !completed && (
            <button className="mini-icon-btn hide-mobile" title={task.kind === 'exam' ? 'AI 自动考试（按设置自动交卷）' : task.kind === 'homework' ? 'AI 作答并保存（不自动提交）' : '自动处理这一章（测验只保存草稿）'} onClick={async (e) => {
              e.stopPropagation();
              try { await fetch('/api/automation/enqueue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: task.id }) }); toast('已加入自动化队列', 'success'); bump(); }
              catch { toast('加入队列失败', 'error'); }
            }}><Cpu size={14} /></button>
          )}
          {task.kind === 'homework' && !completed && (
            <button className="mini-icon-btn hide-mobile" title="检查草稿答案" onClick={checkDraft}>
              <ClipboardCheck size={14} />
            </button>
          )}
          {hasLink && (
            <a className="mini-icon-btn hide-mobile" href={task.url || task.detail_url} target="_blank" rel="noreferrer" title="打开学习通原页面" onClick={(e) => e.stopPropagation()}>
              <ExternalLink size={14} />
            </a>
          )}
          <button className="mini-icon-btn" title={task.pinned ? '取消置顶' : '置顶'} onClick={pin}>
            <Pin size={14} fill={task.pinned ? 'currentColor' : 'none'} />
          </button>
          <button className="mini-icon-btn" title="查看详情" onClick={() => onOpen(task)}>
            <MoreHorizontal size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
