import { useEffect, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, KeyRound, LoaderCircle, QrCode, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { del, get, post } from '../api';

type Mode = 'password' | 'cookie' | 'qr';
type QrState = 'idle' | 'loading' | 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error';
interface QrInfo { id: string; image: string; expiresIn?: number; }

export default function ConnectPage({ onConnected }: { onConnected: () => void }) {
  const [mode, setMode] = useState<Mode>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [cookie, setCookie] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [qrNonce, setQrNonce] = useState(0);
  const [qr, setQr] = useState<QrInfo | null>(null);
  const [qrState, setQrState] = useState<QrState>('idle');
  const [qrNickname, setQrNickname] = useState('');
  const [qrError, setQrError] = useState('');
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  useEffect(() => {
    if (mode !== 'qr') return;
    let stopped = false;
    let timer: number | undefined;
    let currentId = '';
    let failures = 0;

    const poll = async (id: string) => {
      if (stopped) return;
      try {
        const res = await get<{ state: string; nickname?: string; message?: string }>(`/account/qrcode/${id}`);
        if (stopped) return;
        failures = 0;
        if (res.state === 'confirmed') {
          setQrState('confirmed');
          onConnectedRef.current();
          return;
        }
        if (res.state === 'scanned') {
          setQrState('scanned');
          setQrNickname(res.nickname || '');
        } else if (res.state === 'waiting') {
          setQrState('waiting');
        } else if (res.state === 'expired' || res.state === 'canceled') {
          setQrState('expired');
          return;
        } else if (res.state === 'error') {
          setQrState('error');
          setQrError(res.message || '扫码登录失败');
          return;
        }
        timer = window.setTimeout(() => { void poll(id); }, res.state === 'scanned' ? 1500 : 2000);
      } catch (err) {
        if (stopped) return;
        failures += 1;
        if (failures >= 3) {
          setQrState('error');
          setQrError((err as Error).message || '获取扫码状态失败');
          return;
        }
        timer = window.setTimeout(() => { void poll(id); }, 2000);
      }
    };

    const start = async () => {
      setQrState('loading');
      setQr(null);
      setQrError('');
      setQrNickname('');
      try {
        const data = await post<QrInfo>('/account/qrcode');
        if (stopped) {
          void del(`/account/qrcode/${data.id}`).catch(() => undefined);
          return;
        }
        currentId = data.id;
        setQr(data);
        setQrState('waiting');
        void poll(data.id);
      } catch (err) {
        if (stopped) return;
        setQrState('error');
        setQrError((err as Error).message || '获取二维码失败');
      }
    };

    void start();

    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      if (currentId) void del(`/account/qrcode/${currentId}`).catch(() => undefined);
    };
  }, [mode, qrNonce]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'qr') return;
    setError('');
    setBusy(true);
    try {
      if (mode === 'password') {
        if (!username.trim() || !password) throw new Error('请填写学习通账号和密码');
        await post('/account/login', { username: username.trim(), password });
      } else {
        if (!cookie.trim()) throw new Error('请粘贴学习通 Cookie');
        await post('/account/cookie', { cookie: cookie.trim() });
      }
      onConnected();
    } catch (err) {
      setError((err as Error).message || '连接失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="connect-page">
      <section className="connect-stage">
        <div className="connect-brand"><div className="brand-mark">序</div>课序</div>
        <div className="connect-copy">
          <h1>把今天，<br /><em>排明白。</em></h1>
          <p>作业、考试、课程任务点、课表与课堂活动，都收进一张真正能用的学习台。该提醒的会提醒，该自动的会在后台做完。</p>
          <div className="connect-feature-row">
            <span>学习通作业 / 考试</span>
            <span>自动排学习时段</span>
            <span>课程任务点自动处理</span>
            <span>多通道截止提醒</span>
          </div>
        </div>
        <div className="connect-foot">本地保存 · 凭据加密 · 不经过第三方服务器</div>
      </section>
      <section className="connect-panel">
        <form className="connect-card" onSubmit={submit}>
          <div className="chip blue" style={{ marginBottom: 13 }}><Sparkles size={12} /> 第一次使用</div>
          <h2>连接你的学习通</h2>
          <p>登录凭据只加密保存在这台电脑上。登录成功后，之后的同步都在本机完成。</p>
          <div className="tabs" role="tablist" aria-label="学习通登录方式" style={{ marginBottom: 15 }}>
            <button type="button" role="tab" aria-selected={mode === 'qr'} className={`tab ${mode === 'qr' ? 'active' : ''}`} onClick={() => setMode('qr')}><QrCode size={13} /> 扫码登录</button>
            <button type="button" role="tab" aria-selected={mode === 'password'} className={`tab ${mode === 'password' ? 'active' : ''}`} onClick={() => setMode('password')}><KeyRound size={13} /> 账号密码</button>
            <button type="button" role="tab" aria-selected={mode === 'cookie'} className={`tab ${mode === 'cookie' ? 'active' : ''}`} onClick={() => setMode('cookie')}><ShieldCheck size={13} /> Cookie</button>
          </div>
          <div className="connect-form">
            {mode === 'qr' ? (
              <div className="qr-login">
                <div className="qr-frame">
                  {qr && (qrState === 'waiting' || qrState === 'scanned') && (
                    <img className={`qr-img${qrState === 'scanned' ? ' scanned' : ''}`} src={qr.image} alt="学习通扫码登录二维码" width={188} height={188} />
                  )}
                  {qrState === 'loading' && <div className="qr-placeholder"><LoaderCircle size={26} className="spin" /></div>}
                  {qrState === 'confirmed' && <div className="qr-placeholder qr-ok"><CheckCircle2 size={30} /><span>已确认登录</span></div>}
                  {(qrState === 'expired' || qrState === 'error') && (
                    <div className="qr-placeholder qr-mask">
                      <p>{qrState === 'expired' ? '二维码已失效' : (qrError || '二维码加载失败')}</p>
                      <button type="button" className="btn btn-sm" onClick={() => setQrNonce((n) => n + 1)}><RefreshCw size={13} /> 刷新二维码</button>
                    </div>
                  )}
                  {qrState === 'scanned' && <div className="qr-badge"><CheckCircle2 size={14} /> 已扫码</div>}
                </div>
                <p className="qr-tip" role="status" aria-live="polite">
                  {qrState === 'loading' && '正在获取二维码…'}
                  {qrState === 'waiting' && '打开学习通 App 扫一扫登录'}
                  {qrState === 'scanned' && `已扫码${qrNickname ? `（${qrNickname}）` : ''}，请在手机上点击确认`}
                  {qrState === 'confirmed' && '登录成功，正在同步…'}
                  {qrState === 'expired' && '二维码约 3 分钟有效，请刷新后重试'}
                </p>
                <span className="hint">手机打开学习通 App → 右上角「扫一扫」→ 扫描后点击确认登录。</span>
              </div>
            ) : (
              <>
                {mode === 'password' ? (
                  <>
                    <div className="field">
                      <label htmlFor="cx-user">手机号 / 学号</label>
                      <input id="cx-user" className="input" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="输入学习通登录账号" autoComplete="username" />
                    </div>
                    <div className="field">
                      <label htmlFor="cx-pass">密码</label>
                      <input id="cx-pass" className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="输入学习通密码" autoComplete="current-password" />
                    </div>
                  </>
                ) : (
                  <div className="field">
                    <label htmlFor="cx-cookie">浏览器 Cookie</label>
                    <textarea id="cx-cookie" className="textarea" rows={4} value={cookie} onChange={(e) => setCookie(e.target.value)} placeholder="从已登录的学习通页面复制整段 Cookie" />
                    <span className="hint">如果账号登录会触发验证码，可以先用账号登录学习通网页，再把 Cookie 粘到这里。</span>
                  </div>
                )}
                {error && <div className="inline-error" style={{ marginBottom: 0 }}>{error}</div>}
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  {busy ? <LoaderCircle size={16} className="spin" /> : null}
                  {busy ? '正在连接学习通…' : '连接并开始同步'}
                  {!busy && <ArrowRight size={15} />}
                </button>
              </>
            )}
          </div>
          <div className="connect-note">首次登录会依次读取课程、作业、考试、章节任务点与课表，请保持页面打开约 20 秒。之后打开页面即可看到自动整理好的结果。</div>
        </form>
      </section>
    </div>
  );
}
