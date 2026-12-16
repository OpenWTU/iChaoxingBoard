import { useState } from 'react';
import { ArrowRight, KeyRound, LoaderCircle, ShieldCheck, Sparkles } from 'lucide-react';
import { post } from '../api';

export default function ConnectPage({ onConnected }: { onConnected: () => void }) {
  const [mode, setMode] = useState<'password' | 'cookie'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [cookie, setCookie] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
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
          <p>账号信息只加密保存在这台电脑上。登录成功后，Cookie 会自动续期，之后的同步都在本机完成。</p>
          <div className="tabs" style={{ marginBottom: 15 }}>
            <button type="button" className={`tab ${mode === 'password' ? 'active' : ''}`} onClick={() => setMode('password')}><KeyRound size={13} /> 账号密码</button>
            <button type="button" className={`tab ${mode === 'cookie' ? 'active' : ''}`} onClick={() => setMode('cookie')}><ShieldCheck size={13} /> Cookie 登录</button>
          </div>
          <div className="connect-form">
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
          </div>
          <div className="connect-note">首次登录会依次读取课程、作业、考试、章节任务点与课表，请保持页面打开约 20 秒。之后打开页面即可看到自动整理好的结果。</div>
        </form>
      </section>
    </div>
  );
}

