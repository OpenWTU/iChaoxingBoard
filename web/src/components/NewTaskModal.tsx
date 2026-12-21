import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { post } from '../api';
import { useApp } from '../context';

interface Props { onClose: () => void; defaultDate?: string; }

export default function NewTaskModal({ onClose, defaultDate }: Props) {
  const { bump, toast } = useApp();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [deadline, setDeadline] = useState(defaultDate ? `${defaultDate}T20:00` : '');
  const [minutes, setMinutes] = useState(45);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { toast('请先写一个标题', 'error'); return; }
    let deadlineIso: string | null = null;
    if (deadline) {
      const d = new Date(deadline);
      if (!Number.isFinite(d.getTime())) { toast('截止时间格式无效', 'error'); return; }
      deadlineIso = d.toISOString();
    }
    setBusy(true);
    try {
      await post('/tasks', {
        title: title.trim(), description: description.trim(), estimated_minutes: minutes,
        deadline: deadlineIso,
      });
      toast('已加入待办', 'success');
      bump();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-wrap" onClick={onClose} role="presentation">
      <form className="modal" role="dialog" aria-modal="true" aria-label="添加待办" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="modal-head">
          <h3>添加一件自己的事</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭"><X size={17} /></button>
        </div>
        <div className="modal-body">
          <div className="field">
            <label htmlFor="new-title">要做什么</label>
            <input id="new-title" className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：整理高数第三章错题" />
          </div>
          <div className="field">
            <label htmlFor="new-desc">补充说明（可选）</label>
            <textarea id="new-desc" className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="写点背景、书页或要带的东西" />
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="new-deadline">截止时间（可选）</label>
              <input id="new-deadline" className="input" type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="new-minutes">预计用时</label>
              <select id="new-minutes" className="select" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                <option value={15}>15 分钟</option><option value={30}>30 分钟</option><option value={45}>45 分钟</option>
                <option value={60}>1 小时</option><option value={90}>1.5 小时</option><option value={120}>2 小时</option>
              </select>
            </div>
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '保存中…' : '加入待办'}</button>
        </div>
      </form>
    </div>
  );
}

