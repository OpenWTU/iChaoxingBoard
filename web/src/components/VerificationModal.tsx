import { useCallback, useEffect, useState } from 'react';
import { get, post } from '../api';
import { useApp } from '../context';

interface VerificationInfo {
  id: string;
  jobId: number | null;
  taskId: string | null;
  jobTitle?: string;
  courseName?: string;
  message: string;
  attempts: number;
  expiresAt: number;
}

/** 学习通验证码弹窗：轮询等待验证的任务，显示验证码图片，提交后由后端验证并自动续跑。 */
export default function VerificationModal() {
  const { toast, bump, syncNow } = useApp();
  const [verification, setVerification] = useState<VerificationInfo | null>(null);
  const [image, setImage] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const currentId = verification?.id || '';

  const poll = useCallback(async () => {
    try {
      const res = await get<{ verification: VerificationInfo | null }>('/verification/pending');
      setVerification(res.verification);
      if (!res.verification) {
        setImage('');
        setCode('');
        setError('');
      }
    } catch {
      // 轮询失败不打断页面；下一轮继续。
    }
  }, []);

  useEffect(() => {
    void poll();
    const timer = window.setInterval(() => void poll(), 3000);
    return () => window.clearInterval(timer);
  }, [poll]);

  const loadCaptcha = useCallback(async (id: string) => {
    if (!id) return;
    try {
      const res = await get<{ image: string }>(`/verification/${id}/captcha`);
      setImage(res.image);
      setError('');
    } catch (e) {
      setImage('');
      setError((e as Error).message || '验证码图片加载失败');
    }
  }, []);

  useEffect(() => {
    if (!currentId) return;
    setCode('');
    setError('');
    void loadCaptcha(currentId);
  }, [currentId, loadCaptcha]);

  const submit = async () => {
    if (!verification || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await post<{ ok: boolean; message: string; requeuedJobId?: number }>(`/verification/${verification.id}/submit`, { code: code.trim() });
      if (res.ok) {
        toast(res.message || '验证通过，任务继续执行', 'success');
        const syncOnly = verification.jobId == null;
        setVerification(null);
        setImage('');
        setCode('');
        bump();
        if (syncOnly) void syncNow();
      } else {
        setError(res.message || '验证码未通过，请重新输入');
        setCode('');
        void loadCaptcha(verification.id);
      }
    } catch (e) {
      setError((e as Error).message || '验证码提交失败');
      void loadCaptcha(verification.id);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!verification || busy) return;
    setBusy(true);
    try {
      const res = await post<{ ok: boolean; message: string }>(`/verification/${verification.id}/cancel`);
      toast(res.message || '已取消验证码验证', 'info');
      setVerification(null);
      setImage('');
      setCode('');
      bump();
    } catch (e) {
      setError((e as Error).message || '取消失败');
    } finally {
      setBusy(false);
    }
  };

  if (!verification) return null;

  return (
    <div className="modal-wrap" role="dialog" aria-modal="true" aria-label="学习通验证码">
      <div className="modal" style={{ width: 'min(420px, 100%)' }}>
        <div className="modal-head"><h3>学习通需要验证码</h3></div>
        <div className="modal-body">
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.7 }}>{verification.jobTitle ? `任务：${verification.jobTitle}` : '同步学习通'}</p>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>输入图片中的 4 位验证码。提交成功后，当前任务会自动继续，无需重新加入队列。</p>
          {image ? (
            <img src={image} alt="验证码" style={{ width: 140, height: 60, objectFit: 'contain', borderRadius: 8, border: '1px solid var(--line)', background: '#fff' }} />
          ) : <div className="hint">正在加载验证码图片…</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^0-9a-zA-Z]/g, '').slice(0, 6))}
              placeholder="输入验证码"
              maxLength={6}
              autoFocus
              onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
            />
            <button type="button" className="btn btn-sm" onClick={() => void loadCaptcha(verification.id)} disabled={busy}>刷新</button>
          </div>
          {error && <div className="inline-error" style={{ fontSize: 12 }}>{error}</div>}
          <div className="hint">验证码由学习通生成，仅用于完成本次安全验证。</div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-sm" onClick={() => void cancel()} disabled={busy}>取消验证</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void submit()} disabled={busy || !code.trim()}>{busy ? '验证中…' : '提交并继续'}</button>
        </div>
      </div>
    </div>
  );
}
