import { useCallback, useEffect, useRef, useState } from 'react';
import { get, post } from '../api';
import { useApp } from '../context';
import { safeHttpUrl } from '../utils';

interface VerificationInfo {
  id: string;
  jobId: number | null;
  taskId: string | null;
  jobTitle?: string;
  courseName?: string;
  verifyUrl: string;
  kind: string;
  message: string;
  attempts: number;
  expiresAt: number;
}

declare global {
  interface Window {
    StudyNative?: { openVerification?: (url: string, id: string) => void };
  }
}

const KIND_LABELS: Record<string, string> = {
  captcha: '图片验证码',
  slider: '滑块验证',
  face: '人脸核验',
  qr: '二维码验证',
  login: '登录验证',
  generic: '安全验证',
};

/**
 * 统一安全验证弹窗：
 * - 图片验证码：显示验证码图片和输入框；
 * - 滑块/人脸/二维码/二次验证：打开带 Cookie 的验证页，完成后确认；
 * - 两者共用同一个 /verify 接口、同一个轮询、超时、取消和自动续跑逻辑。
 */
export default function VerificationModal() {
  const { toast, bump, syncNow } = useApp();
  const [verification, setVerification] = useState<VerificationInfo | null>(null);
  const [image, setImage] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const currentId = verification?.id || '';
  const kind = verification?.kind || 'generic';
  const isImageCaptcha = kind === 'captcha';
  const kindLabel = KIND_LABELS[kind] || '安全验证';

  const pollInFlightRef = useRef(false);
  const poll = useCallback(async () => {
    if (pollInFlightRef.current || document.visibilityState === 'hidden') return;
    pollInFlightRef.current = true;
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
    } finally {
      pollInFlightRef.current = false;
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
      setError((e as Error).message || '验证码图片加载失败，可点击“打开验证页面”完成验证');
    }
  }, []);

  useEffect(() => {
    if (!currentId) return;
    setCode('');
    setError('');
    if (isImageCaptcha) void loadCaptcha(currentId);
    else setImage('');
  }, [currentId, isImageCaptcha, loadCaptcha]);

  const finish = (message: string, syncOnly: boolean) => {
    toast(message, 'success');
    setVerification(null);
    setImage('');
    setCode('');
    bump();
    if (syncOnly) void syncNow();
  };

  /** 统一提交：验证码带 code，页面验证不带 code；后端 /verify 自动选择对应验证方式。 */
  const verify = async () => {
    if (!verification || busy) return;
    setBusy(true);
    setError('');
    try {
      const payload = isImageCaptcha ? { code: code.trim() } : {};
      const res = await post<{ ok: boolean; message: string; requeuedJobId?: number }>(`/verification/${verification.id}/verify`, payload);
      if (res.ok) {
        finish(res.message || '验证通过，任务继续执行', verification.jobId == null);
        return;
      }
      setError(res.message || (isImageCaptcha ? '验证码未通过，请重新输入' : '验证尚未完成，请继续完成验证'));
      if (isImageCaptcha) {
        setCode('');
        void loadCaptcha(verification.id);
      }
    } catch (e) {
      setError((e as Error).message || '验证提交失败');
      if (isImageCaptcha) void loadCaptcha(verification.id);
    } finally {
      setBusy(false);
    }
  };

  const openVerificationPage = async () => {
    if (!verification) return;
    const safeVerifyUrl = safeHttpUrl(verification.verifyUrl);
    if (!safeVerifyUrl) {
      setError('验证页面地址无效，请刷新或取消验证');
      return;
    }
    const native = window.StudyNative?.openVerification;
    if (typeof native === 'function') {
      try { native(safeVerifyUrl, verification.id); return; } catch { /* fall back */ }
    }
    const marker = `study_verification_id=${encodeURIComponent(verification.id)}`;
    const target = safeVerifyUrl + (safeVerifyUrl.includes('#') ? '&' : '#') + marker;
    const isAndroid = /Android/i.test(navigator.userAgent || '');
    if (isAndroid) {
      // Android 主 WebView 会拦截该地址并改用带 Cookie 的应用内验证 WebView。
      window.open(target, '_blank', 'noopener,noreferrer');
      return;
    }
    // 桌面端：由本地 Node 启动真实浏览器窗口，并通过 CDP 注入当前学习通 Cookie 后打开验证页。
    try {
      const res = await post<{ ok: boolean; message: string }>(`/verification/${verification.id}/open`);
      if (res.ok) { toast(res.message || '已打开验证窗口', 'info'); return; }
      setError(res.message || '打开验证窗口失败，请重试');
    } catch (e) {
      setError((e as Error).message || '打开验证窗口失败，请重试');
    }
    window.open(target, '_blank', 'noopener,noreferrer');
  };

  const cancel = async () => {
    if (!verification || busy) return;
    setBusy(true);
    try {
      const res = await post<{ ok: boolean; message: string }>(`/verification/${verification.id}/cancel`);
      toast(res.message || '已取消验证', 'info');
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

  const title = `学习通需要${kindLabel}`;
  const primaryLabel = busy ? '验证中…' : (isImageCaptcha ? '提交并继续' : '我已完成验证，继续');
  const primaryDisabled = busy || (isImageCaptcha && !code.trim());

  return (
    <div className="modal-wrap" role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal" style={{ width: 'min(440px, 100%)' }}>
        <div className="modal-head"><h3>{title}</h3></div>
        <div className="modal-body">
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.7 }}>{verification.jobTitle ? `任务：${verification.jobTitle}` : '同步学习通'}</p>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
            {isImageCaptcha
              ? '输入图片中的 4 位验证码。提交成功后，当前任务会自动继续，无需重新加入队列。'
              : (verification.message || '请打开验证页面完成滑块、人脸或二次验证，完成后回到这里确认。')}
          </p>
          {isImageCaptcha && (
            <>
              {image ? (
                <img src={image} alt="验证码" style={{ width: 140, height: 60, objectFit: 'contain', borderRadius: 8, border: '1px solid var(--line)', background: '#fff' }} />
              ) : <div className="hint">正在加载验证码图片…</div>}
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  type="text"
                  inputMode="text"
                  enterKeyHint="done"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/[^0-9a-zA-Z]/g, '').slice(0, 6))}
                  placeholder="输入验证码"
                  maxLength={6}
                  aria-label="验证码"
                  onFocus={(e) => { e.currentTarget.scrollIntoView({ block: 'center' }); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void verify(); }}
                />
                <button type="button" className="btn btn-sm" onClick={() => void loadCaptcha(verification.id)} disabled={busy}>刷新</button>
              </div>
            </>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => void openVerificationPage()} disabled={busy}>打开验证页面</button>
            {isImageCaptcha && <span className="hint" style={{ alignSelf: 'center' }}>图片看不清时，可打开验证页完成。</span>}
          </div>
          {error && <div className="inline-error" style={{ fontSize: 12 }}>{error}</div>}
          <div className="hint">验证由学习通官方页面完成，账号 Cookie 不会离开本机。</div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-sm" onClick={() => void cancel()} disabled={busy}>取消验证</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void verify()} disabled={primaryDisabled}>{primaryLabel}</button>
        </div>
      </div>
    </div>
  );
}
