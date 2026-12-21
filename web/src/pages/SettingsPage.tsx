import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/ui';
import { Download, LoaderCircle, Plus, RefreshCw, RotateCcw, Save, Send, ShieldCheck, Trash2 } from 'lucide-react';
import { get, patch, post, put } from '../api';
import { useApp } from '../context';
import type { PlannerSettings, RuntimeStatusData, SettingsData, StudyUpdateState } from '../types';
import { formatDate } from '../utils';

const TABS = [
  { key: 'general', label: '账号与同步' },
  { key: 'planner', label: '自动排程' },
  { key: 'ai', label: 'AI 答题' },
  { key: 'notify', label: '通知与提醒' },
  { key: 'update', label: '应用与更新' },
];

const DAY_NAMES: Record<string, string> = { '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六', '0': '周日' };
const DAY_ORDER = ['1', '2', '3', '4', '5', '6', '0'];

interface PlannerResponse { settings: PlannerSettings; meta: any; blocks: any[]; unscheduled: any[]; }

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function SettingsPage() {
  const { bump, toast, syncNow, syncing } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const initial = searchParams.get('tab');
  const [tab, setTab] = useState(TABS.some((t) => t.key === initial) ? initial! : 'general');
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [planner, setPlanner] = useState<PlannerSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState('');
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState('');

  // update & runtime state
  const hasNativeUpdate = typeof window !== 'undefined' && Boolean(window.StudyUpdate);
  const [updateState, setUpdateState] = useState<StudyUpdateState | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusData | null>(null);
  const [needsInstallPerm, setNeedsInstallPerm] = useState(false);

  // account relogin
  const [loginUser, setLoginUser] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [reloginBusy, setReloginBusy] = useState(false);
  // general form
  const [general, setGeneral] = useState({ autoSyncEnabled: true, autoPlanEnabled: true, syncNotices: true, syncIntervalMinutes: 60, reminderOffsets: [4320, 1440, 180, 60] as number[] });
  // ai form
  const [ai, setAi] = useState({
    enabled: false, endpoint: '', model: '', apiKey: '', autoSubmit: false,
    thinking: true, temperature: 0.1, requestTimeoutMs: 120000,
    reviewTranscribeModel: '', reviewVerifyModel: '', reviewArbitrateModel: '',
    fallbackEndpoint: '', fallbackModel: '', fallbackApiKey: '',
  });
  // external tiku adapter form
  const [tiku, setTiku] = useState({
    enabled: false, provider: 'tikuadapter' as 'tikuadapter' | 'enncy' | 'custom',
    endpoint: '', token: '', hasToken: false, timeoutMs: 8000, maxQueryChars: 1800,
  });
  // notify form
  const [notify, setNotify] = useState<any>({
    desktop: true, quietStart: '', quietEnd: '', wecomWebhook: '', serverChanKey: '', qmsgKey: '', qmsgType: 'send', webhook: '',
    barkUrl: '', telegramBotToken: '', telegramChatId: '',
    email: { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', to: '' },
    hasWecomWebhook: false, hasServerChanKey: false, hasQmsgKey: false, hasWebhook: false, hasBarkUrl: false, hasTelegramBot: false,
  });

  const refreshUpdateState = useCallback(() => {
    if (typeof window !== 'undefined' && window.StudyUpdate) {
      try {
        const raw = window.StudyUpdate.getState();
        const parsed = JSON.parse(raw) as StudyUpdateState;
        if (parsed && parsed.shell && parsed.runtime) {
          setUpdateState(parsed);
          if (parsed.shell.canRequestPackageInstalls) setNeedsInstallPerm(false);
        }
      } catch {
        // ignore bridge parse errors
      }
    }
    void get<RuntimeStatusData>('/runtime/status').then(setRuntimeStatus).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [s, p] = await Promise.all([get<SettingsData>('/settings'), get<PlannerResponse>('/planner')]);
      setSettings(s); setPlanner(p.settings);
      setGeneral(s.general);
      setAi({
        enabled: s.ai.enabled, endpoint: s.ai.endpoint, model: s.ai.model, apiKey: '',
        autoSubmit: Boolean(s.ai.autoSubmit),
        thinking: s.ai.thinking !== false,
        temperature: typeof s.ai.temperature === 'number' ? s.ai.temperature : 0.1,
        requestTimeoutMs: typeof s.ai.requestTimeoutMs === 'number' ? s.ai.requestTimeoutMs : 120000,
        reviewTranscribeModel: s.ai.reviewTranscribeModel || '',
        reviewVerifyModel: s.ai.reviewVerifyModel || '',
        reviewArbitrateModel: s.ai.reviewArbitrateModel || '',
        fallbackEndpoint: s.ai.fallbackEndpoint || '',
        fallbackModel: s.ai.fallbackModel || '',
        fallbackApiKey: '',
      });
      if (s.tiku) {
        setTiku({
          enabled: Boolean(s.tiku.enabled),
          provider: s.tiku.provider || 'tikuadapter',
          endpoint: s.tiku.endpoint || '',
          token: '',
          hasToken: Boolean(s.tiku.hasToken),
          timeoutMs: s.tiku.timeoutMs || 8000,
          maxQueryChars: s.tiku.maxQueryChars || 1800,
        });
      }
      setNotify((prev: any) => ({
        ...prev, desktop: s.notifications.desktop, quietStart: s.notifications.quietStart, quietEnd: s.notifications.quietEnd,
        qmsgType: s.notifications.qmsgType, hasWecomWebhook: s.notifications.hasWecomWebhook,
        hasServerChanKey: s.notifications.hasServerChanKey, hasQmsgKey: s.notifications.hasQmsgKey, hasWebhook: s.notifications.hasWebhook,
        hasBarkUrl: Boolean(s.notifications.hasBarkUrl), hasTelegramBot: Boolean(s.notifications.hasTelegramBot),
        telegramChatId: s.notifications.telegramChatId || '',
        email: { ...s.notifications.email, pass: '' },
      }));
    } catch (e) { setMessage((e as Error).message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (tab !== 'update') return;
    refreshUpdateState();
    const timer = window.setInterval(refreshUpdateState, 1500);
    return () => window.clearInterval(timer);
  }, [tab, refreshUpdateState]);

  const switchTab = (key: string) => {
    setTab(key);
    setMessage('');
    const next = new URLSearchParams(searchParams);
    next.set('tab', key);
    setSearchParams(next, { replace: true });
  };

  const saveGeneral = async () => {
    setSaving('general');
    try {
      await patch('/settings/general', general);
      toast('同步设置已保存', 'success'); bump();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(''); }
  };

  const savePlanner = async () => {
    if (!planner) return;
    setSaving('planner');
    try {
      const res = await put<any>('/planner/settings', planner);
      await patch('/settings/general', { autoPlanEnabled: planner.autoPlanEnabled });
      toast(res.result ? `已保存并重排：${res.result.plannedBlocks} 个学习时段` : '排程设置已保存', 'success');
      bump();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(''); }
  };

  const saveAi = async () => {
    const temperature = Number.isFinite(ai.temperature) ? Math.max(0, Math.min(2, ai.temperature)) : 0.1;
    const requestTimeoutMs = Number.isFinite(ai.requestTimeoutMs) ? Math.max(5000, Math.min(600000, Math.round(ai.requestTimeoutMs))) : 120000;
    setSaving('ai');
    try {
      await patch('/settings/ai', {
        enabled: ai.enabled, endpoint: ai.endpoint, model: ai.model, autoSubmit: ai.autoSubmit,
        thinking: ai.thinking, temperature, requestTimeoutMs,
        reviewTranscribeModel: ai.reviewTranscribeModel,
        reviewVerifyModel: ai.reviewVerifyModel,
        reviewArbitrateModel: ai.reviewArbitrateModel,
        fallbackEndpoint: ai.fallbackEndpoint,
        fallbackModel: ai.fallbackModel,
        ...(ai.apiKey ? { apiKey: ai.apiKey } : {}),
        ...(ai.fallbackApiKey ? { fallbackApiKey: ai.fallbackApiKey } : {}),
      });
      setAi((v) => ({ ...v, apiKey: '', fallbackApiKey: '' }));
      toast('AI 答题设置已保存', 'success'); bump(); await load();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(''); }
  };

  const saveTiku = async () => {
    setSaving('tiku');
    try {
      await patch('/settings/tiku', {
        enabled: tiku.enabled,
        provider: tiku.provider,
        endpoint: tiku.endpoint,
        timeoutMs: tiku.timeoutMs,
        maxQueryChars: tiku.maxQueryChars,
        ...(tiku.token ? { token: tiku.token } : {}),
      });
      setTiku((v) => ({ ...v, token: '' }));
      toast('外部题库设置已保存', 'success'); bump(); await load();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(''); }
  };

  const saveNotify = async () => {
    const portNum = Number(notify.email?.port);
    const validPort = Number.isFinite(portNum) && portNum >= 1 && portNum <= 65535 ? Math.round(portNum) : 465;
    setSaving('notify');
    try {
      const body: any = {
        desktop: notify.desktop, quietStart: notify.quietStart, quietEnd: notify.quietEnd,
        qmsgType: notify.qmsgType, email: { ...notify.email, port: validPort },
      };
      for (const k of ['wecomWebhook', 'serverChanKey', 'qmsgKey', 'webhook', 'barkUrl', 'telegramBotToken']) if (notify[k]) body[k] = notify[k];
      body.telegramChatId = notify.telegramChatId || '';
      await patch('/settings/notifications', body);
      await patch('/settings/general', { reminderOffsets: general.reminderOffsets });
      toast('通知设置已保存', 'success');
      setNotify((v: any) => ({ ...v, wecomWebhook: '', serverChanKey: '', qmsgKey: '', webhook: '', barkUrl: '', telegramBotToken: '', email: { ...v.email, pass: '' } }));
      bump(); await load();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSaving(''); }
  };

  const testNotify = async () => {
    setTesting(true);
    try {
      const res = await post<any>('/notifications/test');
      const failed = (res.results || []).filter((r: any) => !r.ok);
      toast(failed.length ? `已发出测试，${failed.length} 个通道失败：${failed.map((r: any) => r.channel).join('、')}` : '测试提醒已发出，请检查各通道', failed.length ? 'info' : 'success');
    } catch (e) { toast((e as Error).message, 'error'); } finally { setTesting(false); }
  };

  const relogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginUser.trim() || !loginPass) { toast('请输入学习通账号和密码', 'error'); return; }
    setReloginBusy(true);
    try {
      await post('/account/login', { username: loginUser.trim(), password: loginPass });
      toast('已重新登录学习通', 'success'); setLoginPass(''); setLoginUser(''); bump(); await load();
      void syncNow();
    } catch (err) { toast((err as Error).message, 'error'); } finally { setReloginBusy(false); }
  };

  const logout = async () => {
    if (!window.confirm('退出后会删除本机保存的学习通账号与 Cookie，确定继续吗？')) return;
    try { await post('/account/logout'); toast('已退出学习通绑定', 'success'); setTimeout(() => window.location.reload(), 500); }
    catch (e) { toast((e as Error).message, 'error'); }
  };

  const updateSlot = (dow: string, index: number, key: 'start' | 'end', value: string) => {
    if (!planner) return;
    setPlanner({ ...planner, days: { ...planner.days, [dow]: planner.days[dow].map((s, i) => i === index ? { ...s, [key]: value } : s) } });
  };
  const addSlot = (dow: string) => {
    if (!planner) return;
    setPlanner({ ...planner, days: { ...planner.days, [dow]: [...(planner.days[dow] || []), { start: '19:30', end: '21:00' }] } });
  };
  const removeSlot = (dow: string, index: number) => {
    if (!planner) return;
    setPlanner({ ...planner, days: { ...planner.days, [dow]: planner.days[dow].filter((_, i) => i !== index) } });
  };

  const handleCheckUpdate = () => {
    if (!window.StudyUpdate) return;
    window.StudyUpdate.checkNow();
    toast('已开始检查更新…', 'info');
    setTimeout(refreshUpdateState, 400);
  };

  const handleDownloadRuntime = () => {
    if (!window.StudyUpdate) return;
    window.StudyUpdate.downloadNow();
    toast('已开始下载运行时更新…', 'info');
    setTimeout(refreshUpdateState, 400);
  };

  const handleApplyRuntime = () => {
    if (!window.StudyUpdate) return;
    try {
      const res = JSON.parse(window.StudyUpdate.applyNow());
      toast(res.message || (res.ok ? '正在重启生效…' : '当前无法切换'), res.ok ? 'success' : 'error');
    } catch {
      toast('触发重启失败', 'error');
    }
    setTimeout(refreshUpdateState, 400);
  };

  const handleDownloadShell = () => {
    if (!window.StudyUpdate) return;
    window.StudyUpdate.downloadShellUpdate();
    toast('已开始下载新版安装包…', 'info');
    setTimeout(refreshUpdateState, 400);
  };

  const handleInstallShell = () => {
    if (!window.StudyUpdate) return;
    try {
      const res = JSON.parse(window.StudyUpdate.installShellUpdate());
      if (res.needsPermission) setNeedsInstallPerm(true);
      toast(res.message || (res.ok ? '已打开系统安装确认页' : '安装未能启动'), res.ok ? 'info' : 'error');
    } catch {
      toast('调起系统安装器失败', 'error');
    }
    setTimeout(refreshUpdateState, 400);
  };

  const handleOpenInstallPermission = () => {
    if (!window.StudyUpdate) return;
    window.StudyUpdate.openInstallPermissionSettings();
  };

  const handleToggleUpdatePref = (autoCheck: boolean, wifiOnly: boolean) => {
    if (!window.StudyUpdate) return;
    try {
      const updated = JSON.parse(window.StudyUpdate.setPreferences(autoCheck, wifiOnly)) as StudyUpdateState;
      setUpdateState(updated);
      toast('更新偏好已保存', 'success');
    } catch {
      toast('保存更新偏好失败', 'error');
    }
  };

  if (loading || !settings || !planner) {
    return <div className="page"><div className="loading-page"><LoaderCircle className="spin" size={22} /><span>正在读取设置…</span></div></div>;
  }

  return (
    <div className="page narrow">
      <PageHeader
        eyebrow="偏好"
        title="设置"
        description="所有凭据只保存在本机加密保险库中；从这里控制同步频率、可用时间、AI 答题、提醒通道与应用更新。"
      />
      {message && <div className="inline-error">{message}</div>}
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分区">
          {TABS.map((t) => <button key={t.key} className={tab === t.key ? 'active' : ''} onClick={() => switchTab(t.key)}>{t.label}</button>)}
        </nav>

        <div>
          {tab === 'general' && (
            <div className="settings-panel">
              <h2>账号与同步</h2>
              <p>学习通账号只在本机使用；Cookie 失效时会用加密保存的账号密码自动续期。</p>
              <div className="settings-section">
                <h3>学习通连接</h3>
                <div className="channel-list">
                  <div className="channel-row">
                    <span className={`status-dot ${settings.account.bound ? 'online' : ''}`} />
                    <div><div className="channel-name">{settings.account.bound ? '已连接' : '未连接'}{settings.account.username ? ` · ${settings.account.username}` : ''}</div><div className="channel-desc">Cookie 更新时间：{settings.account.cookieUpdatedAt ? formatDate(settings.account.cookieUpdatedAt, 'M月D日 HH:mm') : '—'} · 最近登录：{settings.account.lastLoginAt ? formatDate(settings.account.lastLoginAt, 'M月D日 HH:mm') : '—'}</div></div>
                    <button className="btn btn-sm btn-soft" onClick={() => void syncNow()} disabled={syncing}>{syncing ? '同步中…' : '立即同步'}</button>
                  </div>
                </div>
                <form className="field-row" onSubmit={relogin} style={{ alignItems: 'end' }}>
                  <div className="field"><label htmlFor="relogin-user">学习通账号</label><input id="relogin-user" className="input" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} placeholder="手机号 / 学号" autoComplete="username" /></div>
                  <div className="field"><label htmlFor="relogin-pass">密码</label><input id="relogin-pass" className="input" type="password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} placeholder="重新登录以刷新 Cookie" autoComplete="current-password" /></div>
                  <div><button className="btn btn-sm" type="submit" disabled={reloginBusy}>{reloginBusy ? '登录中…' : '重新登录'}</button></div>
                </form>
                <div><button className="btn btn-sm btn-danger" onClick={() => void logout()}>退出绑定并删除本机凭据</button></div>
              </div>
              <div className="settings-section">
                <h3>后台同步</h3>
                <div className="field-row">
                  <label className="check-line"><input type="checkbox" checked={general.autoSyncEnabled} onChange={(e) => setGeneral({ ...general, autoSyncEnabled: e.target.checked })} /> 打开页面 / 定时自动同步</label>
                  <label className="check-line"><input type="checkbox" checked={general.syncNotices} onChange={(e) => setGeneral({ ...general, syncNotices: e.target.checked })} /> 同时抓取课程通知</label>
                </div>
                <div className="field-row">
                  <div className="field"><label htmlFor="sync-interval">同步间隔</label><select id="sync-interval" className="select" value={general.syncIntervalMinutes} onChange={(e) => setGeneral({ ...general, syncIntervalMinutes: Number(e.target.value) })}><option value={15}>每 15 分钟</option><option value={30}>每 30 分钟</option><option value={60}>每 1 小时</option><option value={120}>每 2 小时</option></select></div>
                  <div className="field"><label>同步范围</label><div className="drawer-note" style={{ padding: '8px 10px', fontSize: 11 }}>作业 · 考试 · 章节任务点 · 课表 · 课堂活动 · 通知</div></div>
                </div>
                <div><button className="btn btn-primary btn-sm" onClick={() => void saveGeneral()} disabled={saving === 'general'}><Save size={14} /> {saving === 'general' ? '保存中…' : '保存同步设置'}</button></div>
              </div>
            </div>
          )}

          {tab === 'planner' && (
            <div className="settings-panel">
              <h2>自动排程</h2>
              <p>排程器只处理在“课程”页手动打开了自动排程开关的课程：先把作业与考试排进离截止最近的时间，再安排章节任务点，并避开课表、已锁定时间与已完成任务。所有课程默认关闭。</p>
              <div className="settings-section">
                <label className="check-line"><input type="checkbox" checked={planner.autoPlanEnabled} onChange={(e) => setPlanner({ ...planner, autoPlanEnabled: e.target.checked })} /> 允许自动排程，并在任务变更时重排已开启课程的学习时段</label>
                <div className="field-row">
                  <div className="field"><label htmlFor="planner-daily">每天最多学习</label><select id="planner-daily" className="select" value={planner.maxDailyStudyMinutes} onChange={(e) => setPlanner({ ...planner, maxDailyStudyMinutes: Number(e.target.value) })}><option value={60}>60 分钟</option><option value={120}>2 小时</option><option value={180}>3 小时</option><option value={240}>4 小时</option><option value={300}>5 小时</option></select></div>
                  <div className="field"><label htmlFor="planner-block">每个学习块</label><select id="planner-block" className="select" value={planner.blockMinutes} onChange={(e) => setPlanner({ ...planner, blockMinutes: Number(e.target.value) })}><option value={30}>30 分钟</option><option value={45}>45 分钟</option><option value={60}>60 分钟</option><option value={90}>90 分钟</option></select></div>
                </div>
                <div className="field-row">
                  <div className="field"><label htmlFor="planner-horizon">规划视野</label><select id="planner-horizon" className="select" value={planner.horizonDays} onChange={(e) => setPlanner({ ...planner, horizonDays: Number(e.target.value) })}><option value={7}>未来 7 天</option><option value={14}>未来 14 天</option><option value={21}>未来 21 天</option><option value={30}>未来 30 天</option></select></div>
                  <div className="field"><label htmlFor="planner-break">学习块间隔</label><select id="planner-break" className="select" value={planner.breakMinutes} onChange={(e) => setPlanner({ ...planner, breakMinutes: Number(e.target.value) })}><option value={0}>不休息</option><option value={5}>5 分钟</option><option value={10}>10 分钟</option><option value={15}>15 分钟</option></select></div>
                </div>
              </div>
              <div className="settings-section">
                <h3>每周可用时间</h3>
                <div className="hint">这些时间会用来放学习块；有课时段会自动跳过，不需要把课表抄进来。跨天的时段请拆成两段。</div>
                {DAY_ORDER.map((dow) => (
                  <div className="avail-row" key={dow}>
                    <div className="avail-day">{DAY_NAMES[dow]}</div>
                    <div className="avail-slots">
                      {(planner.days[dow] || []).map((slot, i) => (
                        <div className="avail-slot" key={i}>
                          <input className="input" type="time" value={slot.start} onChange={(e) => updateSlot(dow, i, 'start', e.target.value)} aria-label={`${DAY_NAMES[dow]}开始时间`} />
                          <span style={{ color: 'var(--muted)' }}>至</span>
                          <input className="input" type="time" value={slot.end} onChange={(e) => updateSlot(dow, i, 'end', e.target.value)} aria-label={`${DAY_NAMES[dow]}结束时间`} />
                          <button type="button" className="mini-icon-btn" onClick={() => removeSlot(dow, i)} title="删除这段时间"><Trash2 size={14} /></button>
                        </div>
                      ))}
                      <button type="button" className="avail-add" onClick={() => addSlot(dow)}><Plus size={12} style={{ verticalAlign: -2 }} /> 加一段时间</button>
                    </div>
                  </div>
                ))}
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => void savePlanner()} disabled={saving === 'planner'}><Save size={14} /> {saving === 'planner' ? '保存并重排中…' : '保存并重新排程'}</button>
            </div>
          )}

          {tab === 'ai' && (
            <div className="settings-panel">
              <h2>AI 答题</h2>
              <p>章节测验、独立逐题作业、考试和视频弹题使用“主模型”。点击“检查答案/检查草稿”时，图片题先由“草稿转写模型”转写为文本并缓存，再由“草稿复核模型”独立盲答；只有与当前草稿不一致的题，才交给“草稿裁决模型”复核。草稿检查模型留空时回退到主模型，裁决模型留空时回退到复核模型。默认只保存答案草稿，不替你正式提交。</p>
              <div className="settings-section">
                <h3>基础配置</h3>
                <label className="check-line"><input type="checkbox" checked={ai.enabled} onChange={(e) => setAi({ ...ai, enabled: e.target.checked })} /> 启用 AI 自动答题</label>
                <label className="check-line"><input type="checkbox" checked={ai.autoSubmit} onChange={(e) => setAi({ ...ai, autoSubmit: e.target.checked })} /> 允许 AI 自动提交（默认关闭）</label>
                <div className="hint" style={{ marginTop: -6, marginBottom: 4 }}>关闭时：章节测验与独立作业只保存草稿，最后一步留给你在学习通核对并手动提交。开启后才会自动提交试卷/作业。</div>
                <div className="field"><label htmlFor="ai-endpoint">接口地址</label><input id="ai-endpoint" className="input" value={ai.endpoint} onChange={(e) => setAi({ ...ai, endpoint: e.target.value })} placeholder="https://api.deepseek.com/v1" /><span className="hint">填到 /v1 为止，后端会自动拼接 /chat/completions。也可以使用任何兼容 OpenAI 的本地模型。</span></div>
                <div className="field"><label htmlFor="ai-model">主模型</label><input id="ai-model" className="input" value={ai.model} onChange={(e) => setAi({ ...ai, model: e.target.value })} placeholder="deepseek-chat" /><span className="hint">章节测验、作业、考试、视频弹题使用；留空时后端默认 deepseek-chat。图片题需要支持视觉的模型；请填写服务商实际提供的视觉模型名，否则会停在“需要人工”。</span></div>
                <div className="field"><label htmlFor="ai-key">API Key</label><input id="ai-key" className="input" type="password" value={ai.apiKey} onChange={(e) => setAi({ ...ai, apiKey: e.target.value })} placeholder={settings.ai.hasApiKey ? '已保存，留空保持不变' : 'sk-...'} autoComplete="off" /><span className="hint">Key 与账号凭据一起放在本机 AES-256-GCM 加密保险库中，不会返回到前端。</span></div>
              </div>
              <div className="settings-section">
                <h3>草稿检查模型（可选）</h3>
                <div className="field"><label htmlFor="ai-review-transcribe">图片转写模型</label><input id="ai-review-transcribe" className="input" value={ai.reviewTranscribeModel} onChange={(e) => setAi({ ...ai, reviewTranscribeModel: e.target.value })} placeholder="留空使用主模型" /><span className="hint">把题目图片转写为 LaTeX/文本；需要支持图片输入。留空时使用主模型。</span></div>
                <div className="field"><label htmlFor="ai-review-verify">独立复核模型</label><input id="ai-review-verify" className="input" value={ai.reviewVerifyModel} onChange={(e) => setAi({ ...ai, reviewVerifyModel: e.target.value })} placeholder="留空使用主模型" /><span className="hint">不看草稿，独立重新作答并与草稿比较。留空时使用主模型。</span></div>
                <div className="field"><label htmlFor="ai-review-arbitrate">答案裁决模型</label><input id="ai-review-arbitrate" className="input" value={ai.reviewArbitrateModel} onChange={(e) => setAi({ ...ai, reviewArbitrateModel: e.target.value })} placeholder="留空使用复核模型" /><span className="hint">仅当独立复核与草稿不一致时使用；留空时使用独立复核模型。</span></div>
              </div>
              <div className="settings-section">
                <h3>请求参数</h3>
                <label className="check-line"><input type="checkbox" checked={ai.thinking} onChange={(e) => setAi({ ...ai, thinking: e.target.checked })} /> 启用思考模式（thinking）</label>
                <div className="hint" style={{ marginTop: -6, marginBottom: 4 }}>默认开启。接口不支持 thinking 参数时关闭，避免请求被拒绝。</div>
                <div className="field"><label htmlFor="ai-temperature">温度（temperature）</label><input id="ai-temperature" className="input" type="number" min={0} max={2} step={0.1} value={ai.temperature} onChange={(e) => setAi({ ...ai, temperature: e.target.value === '' ? 0 : Number(e.target.value) })} /><span className="hint">范围 0–2，默认 0.1；越低输出越稳定，越高越发散。</span></div>
                <div className="field"><label htmlFor="ai-timeout">单次请求超时（毫秒）</label><input id="ai-timeout" className="input" type="number" min={5000} max={600000} step={1000} value={ai.requestTimeoutMs} onChange={(e) => setAi({ ...ai, requestTimeoutMs: e.target.value === '' ? 0 : Number(e.target.value) })} /><span className="hint">范围 5000–600000，默认 120000；只影响单次 AI HTTP 请求，不是整个自动化任务超时。</span></div>
                <div><button className="btn btn-primary btn-sm" onClick={() => void saveAi()} disabled={saving === 'ai'}><Save size={14} /> {saving === 'ai' ? '保存中…' : '保存 AI 设置'}</button></div>
              </div>
              <div className="settings-section">
                <h3>备用 AI 故障转移（可选）</h3>
                <div className="field"><label htmlFor="ai-fb-endpoint">备用接口地址</label><input id="ai-fb-endpoint" className="input" value={ai.fallbackEndpoint} onChange={(e) => setAi({ ...ai, fallbackEndpoint: e.target.value })} placeholder="https://api.siliconflow.cn/v1" /><span className="hint">主接口遇到 429 限流、5xx 或超时时自动切换至备用节点。</span></div>
                <div className="field"><label htmlFor="ai-fb-model">备用模型</label><input id="ai-fb-model" className="input" value={ai.fallbackModel} onChange={(e) => setAi({ ...ai, fallbackModel: e.target.value })} placeholder="留空沿用主模型名" /></div>
                <div className="field"><label htmlFor="ai-fb-key">备用 API Key</label><input id="ai-fb-key" className="input" type="password" value={ai.fallbackApiKey} onChange={(e) => setAi({ ...ai, fallbackApiKey: e.target.value })} placeholder={settings.ai.hasFallbackApiKey ? '已保存，留空保持不变' : 'sk-...'} autoComplete="off" /></div>
              </div>
              <div className="settings-section">
                <h3>外部题库适配器（TikuAdapter / 言溪 / 自定义）</h3>
                <label className="check-line"><input type="checkbox" checked={tiku.enabled} onChange={(e) => setTiku({ ...tiku, enabled: e.target.checked })} /> 启用外部题库优先查询（顺序：答案记忆 → 本地题库 → 外部题库 → AI 投票）</label>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="tiku-provider">题库协议</label>
                    <select id="tiku-provider" className="select" value={tiku.provider} onChange={(e) => setTiku({ ...tiku, provider: e.target.value as any })}>
                      <option value="tikuadapter">TikuAdapter（标准 POST /adapter-service/search）</option>
                      <option value="enncy">言溪兼容协议（GET）</option>
                      <option value="custom">自定义 JSON HTTP 题库（POST）</option>
                    </select>
                  </div>
                  <div className="field"><label htmlFor="tiku-timeout">查询超时（毫秒）</label><input id="tiku-timeout" className="input" type="number" min={2000} max={30000} step={500} value={tiku.timeoutMs} onChange={(e) => setTiku({ ...tiku, timeoutMs: Number(e.target.value) || 8000 })} /></div>
                </div>
                <div className="field"><label htmlFor="tiku-endpoint">题库地址</label><input id="tiku-endpoint" className="input" value={tiku.endpoint} onChange={(e) => setTiku({ ...tiku, endpoint: e.target.value })} placeholder="http://127.0.0.1:8060" /><span className="hint">自动按当前页面选项正文重映射字母，防止随机选项导致错选；超长题干和图片题会自动跳过避免 504。</span></div>
                <div className="field"><label htmlFor="tiku-token">题库 Token（可选）</label><input id="tiku-token" className="input" type="password" value={tiku.token} onChange={(e) => setTiku({ ...tiku, token: e.target.value })} placeholder={tiku.hasToken ? '已保存，留空保持不变' : '留空表示无需鉴权'} autoComplete="off" /></div>
                <div><button className="btn btn-soft btn-sm" onClick={() => void saveTiku()} disabled={saving === 'tiku'}><Save size={14} /> {saving === 'tiku' ? '保存中…' : '保存题库设置'}</button></div>
              </div>
              <div className="info-banner" style={{ marginBottom: 0 }}><span>未配置 AI 时，阅读、文档、视频仍可自动处理；章节测验与独立逐题作业会标记为“需要人工”。图片题最多收集题干/选项中的 8 张图片，单张超过 4MB 或下载失败会停止并交由人工查看。默认保存草稿后队列状态为“待手动提交”，不会标记任务完成。</span></div>
            </div>
          )}

          {tab === 'notify' && (
            <div className="settings-panel">
              <h2>通知与提醒</h2>
              <p>到期前 72 小时、24 小时、3 小时、1 小时会提醒；浏览器通知需要页面保持打开并授权。</p>
              <div className="settings-section">
                <h3>已配置的通道</h3>
                <div className="channel-list">
                  {settings.channels.map((c) => (
                    <div className="channel-row" key={c.id}>
                      <div><div className="channel-name">{c.name}</div><div className="channel-desc">{c.description}</div></div>
                      <span className={`chip ${c.configured ? 'green' : 'ghost'}`}>{c.configured ? '可用' : '未配置'}</span>
                    </div>
                  ))}
                </div>
                <button className="btn btn-soft btn-sm" onClick={() => void testNotify()} disabled={testing}><Send size={14} /> {testing ? '发送中…' : '发送测试提醒'}</button>
              </div>
              <div className="settings-section">
                <h3>提醒时间点</h3>
                <div className="field-row">
                  {[['72 小时前', 4320], ['24 小时前', 1440], ['3 小时前', 180], ['1 小时前', 60], ['15 分钟前', 15]].map(([label, minutes]) => (
                    <label className="check-line" key={minutes}><input type="checkbox" checked={general.reminderOffsets.includes(Number(minutes))} onChange={(e) => setGeneral({ ...general, reminderOffsets: e.target.checked ? [...general.reminderOffsets, Number(minutes)] : general.reminderOffsets.filter((m) => m !== Number(minutes)) })} /> {label}</label>
                  ))}
                </div>
                <div className="field-row">
                  <div className="field"><label htmlFor="quiet-start">免打扰开始</label><input id="quiet-start" className="input" type="time" value={notify.quietStart} onChange={(e) => setNotify({ ...notify, quietStart: e.target.value })} /></div>
                  <div className="field"><label htmlFor="quiet-end">免打扰结束</label><input id="quiet-end" className="input" type="time" value={notify.quietEnd} onChange={(e) => setNotify({ ...notify, quietEnd: e.target.value })} /></div>
                </div>
              </div>
              <div className="settings-section">
                <h3>微信与 QQ</h3>
                <div className="field"><label htmlFor="wecom">企业微信群机器人 Webhook</label><input id="wecom" className="input" value={notify.wecomWebhook} onChange={(e) => setNotify({ ...notify, wecomWebhook: e.target.value })} placeholder={notify.hasWecomWebhook ? '已保存，留空保持不变' : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...'} /></div>
                <div className="field"><label htmlFor="serverchan">Server酱（微信）SendKey</label><input id="serverchan" className="input" value={notify.serverChanKey} onChange={(e) => setNotify({ ...notify, serverChanKey: e.target.value })} placeholder={notify.hasServerChanKey ? '已保存，留空保持不变' : 'SCT...'} /></div>
                <div className="field-row">
                  <div className="field"><label htmlFor="qmsg">Qmsg（QQ）Key</label><input id="qmsg" className="input" value={notify.qmsgKey} onChange={(e) => setNotify({ ...notify, qmsgKey: e.target.value })} placeholder={notify.hasQmsgKey ? '已保存，留空保持不变' : 'Qmsg key'} /></div>
                  <div className="field"><label htmlFor="qmsg-type">Qmsg 推送方式</label><select id="qmsg-type" className="select" value={notify.qmsgType} onChange={(e) => setNotify({ ...notify, qmsgType: e.target.value })}><option value="send">发送到已配置账号</option><option value="send/private">私聊</option></select></div>
                </div>
              </div>
              <div className="settings-section">
                <h3>邮箱 SMTP</h3>
                <label className="check-line"><input type="checkbox" checked={notify.email.enabled} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, enabled: e.target.checked } })} /> 启用邮箱提醒</label>
                <div className="field-row">
                  <div className="field"><label htmlFor="email-host">SMTP 服务器</label><input id="email-host" className="input" value={notify.email.host} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, host: e.target.value } })} placeholder="smtp.qq.com" /></div>
                  <div className="field"><label htmlFor="email-port">端口</label><input id="email-port" className="input" type="number" value={notify.email.port} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, port: Number(e.target.value) } })} /></div>
                </div>
                <div className="field-row">
                  <div className="field"><label htmlFor="email-user">发件账号</label><input id="email-user" className="input" value={notify.email.user} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, user: e.target.value } })} placeholder="you@example.com" /></div>
                  <div className="field"><label htmlFor="email-pass">发件授权码</label><input id="email-pass" className="input" type="password" value={notify.email.pass} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, pass: e.target.value } })} placeholder={settings.notifications.email.hasPass ? '已保存，留空保持不变' : 'SMTP 授权码'} /></div>
                </div>
                <div className="field"><label htmlFor="email-to">收件地址</label><input id="email-to" className="input" value={notify.email.to} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, to: e.target.value } })} placeholder="提醒发到哪个邮箱" /></div>
                <label className="check-line"><input type="checkbox" checked={notify.email.secure} onChange={(e) => setNotify({ ...notify, email: { ...notify.email, secure: e.target.checked } })} /> 使用 TLS（通常 465 端口开启，587 端口关闭）</label>
              </div>
              <div className="settings-section">
                <h3>其他</h3>
                <label className="check-line"><input type="checkbox" checked={notify.desktop} onChange={(e) => setNotify({ ...notify, desktop: e.target.checked })} /> 允许本机桌面通知（Linux notify-send）</label>
                <div className="field"><label htmlFor="bark-url">Bark（iOS）推送地址</label><input id="bark-url" className="input" value={notify.barkUrl} onChange={(e) => setNotify({ ...notify, barkUrl: e.target.value })} placeholder={notify.hasBarkUrl ? '已保存，留空保持不变' : 'https://api.day.app/你的Key'} /></div>
                <div className="field-row">
                  <div className="field"><label htmlFor="tg-token">Telegram Bot Token</label><input id="tg-token" className="input" type="password" value={notify.telegramBotToken} onChange={(e) => setNotify({ ...notify, telegramBotToken: e.target.value })} placeholder={notify.hasTelegramBot ? '已保存，留空保持不变' : '123456:ABC-...'} autoComplete="off" /></div>
                  <div className="field"><label htmlFor="tg-chat">Telegram Chat ID</label><input id="tg-chat" className="input" value={notify.telegramChatId} onChange={(e) => setNotify({ ...notify, telegramChatId: e.target.value })} placeholder="例如 123456789" /></div>
                </div>
                <div className="field"><label htmlFor="webhook">通用 Webhook</label><input id="webhook" className="input" value={notify.webhook} onChange={(e) => setNotify({ ...notify, webhook: e.target.value })} placeholder={notify.hasWebhook ? '已保存，留空保持不变' : 'https://...'} /></div>
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => void saveNotify()} disabled={saving === 'notify'}><Save size={14} /> {saving === 'notify' ? '保存中…' : '保存通知与提醒设置'}</button>
            </div>
          )}

          {tab === 'update' && (
            <div className="settings-panel">
              <h2>应用与更新</h2>
              <p>业务运行时与 Android 壳分离管理：常规功能、协议与界面修复通过签名运行时包热更新，仅在原生壳层变更时才需升级 APK。</p>

              {!hasNativeUpdate ? (
                <div className="settings-section">
                  <h3>当前运行环境</h3>
                  <div className="channel-list">
                    <div className="channel-row">
                      <div>
                        <div className="channel-name">业务运行时 v{runtimeStatus ? runtimeStatus.runtimeVersion : '1.0.0'}</div>
                        <div className="channel-desc">
                          构建标识：{runtimeStatus ? runtimeStatus.runtimeBuild : 'dev'} · API 级别：{runtimeStatus ? runtimeStatus.apiLevel : 1}
                        </div>
                      </div>
                      <span className="chip ghost">桌面 / Web</span>
                    </div>
                  </div>
                  <div className="info-banner" style={{ marginBottom: 0 }}>
                    <span>当前为桌面或浏览器环境，客户端自动更新仅在 Android 壳内启用。</span>
                  </div>
                </div>
              ) : (
                <>
                  <div className="settings-section">
                    <h3>版本信息</h3>
                    <div className="channel-list">
                      <div className="channel-row">
                        <div>
                          <div className="channel-name">Android 壳 v{updateState ? updateState.shell.version : '2.2.0'}</div>
                          <div className="channel-desc">
                            壳版本号：{updateState ? updateState.shell.versionCode : 8} · 支持运行时 API 级别：{updateState ? updateState.shell.supportedApiLevel : 1}
                          </div>
                        </div>
                        <span className="chip green">已安装</span>
                      </div>
                      <div className="channel-row">
                        <div>
                          <div className="channel-name">业务运行时 v{updateState ? updateState.runtime.activeVersion : (runtimeStatus ? runtimeStatus.runtimeVersion : '1.0.0')}</div>
                          <div className="channel-desc">
                            构建：{updateState ? updateState.runtime.activeBuild : 'seed'}
                            {updateState && updateState.runtime.stagedVersion ? ` · 待切换：v${updateState.runtime.stagedVersion}` : ''}
                            {updateState && updateState.lastCheckTime > 0 ? ` · 上次检查：${formatDate(new Date(updateState.lastCheckTime).toISOString(), 'M月D日 HH:mm')}` : ''}
                          </div>
                        </div>
                        <span className={`chip ${updateState && updateState.state === 'STAGED' ? 'green' : 'ghost'}`}>
                          {updateState ? updateState.state : 'IDLE'}
                        </span>
                      </div>
                    </div>

                    {updateState && updateState.statusMessage && (
                      <div className="hint" style={{ marginTop: 8 }}>
                        <ShieldCheck size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {updateState.statusMessage}
                        {updateState.lastCheckChannel ? `（通道：${updateState.lastCheckChannel === 'static' ? '静态清单' : 'GitHub Releases'}）` : ''}
                      </div>
                    )}

                    {updateState && updateState.runtime.lastRollbackReason && (
                      <div className="inline-error" style={{ marginTop: 8 }}>
                        {updateState.runtime.lastRollbackReason}
                      </div>
                    )}

                    {updateState && (updateState.state === 'DOWNLOADING' || updateState.state === 'VERIFYING' || updateState.state === 'STAGING') && (
                      <div className="hint" style={{ marginTop: 8 }}>
                        进度：{updateState.downloadProgress}%（正在执行下载、Ed25519/SHA-256 校验与安全解压）
                      </div>
                    )}

                    <div className="field-row" style={{ marginTop: 10 }}>
                      <button
                        type="button"
                        className="btn btn-soft btn-sm"
                        onClick={handleCheckUpdate}
                        disabled={Boolean(updateState && (updateState.state === 'CHECKING' || updateState.state === 'DOWNLOADING'))}
                      >
                        <RefreshCw size={14} /> {updateState && updateState.state === 'CHECKING' ? '检查中…' : '检查更新'}
                      </button>

                      {updateState && updateState.state === 'UPDATE_AVAILABLE' && !updateState.requiresShellUpgradeForRuntime && (
                        <button type="button" className="btn btn-primary btn-sm" onClick={handleDownloadRuntime}>
                          <Download size={14} /> 立即下载运行时
                        </button>
                      )}

                      {updateState && updateState.runtime.stagedVersion && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={handleApplyRuntime}
                          disabled={Boolean(updateState.busy)}
                        >
                          <RotateCcw size={14} /> {updateState.busy ? '后台任务忙碌，稍后重启' : `立即重启切换到 v${updateState.runtime.stagedVersion}`}
                        </button>
                      )}
                    </div>

                    {updateState && updateState.runtime.availableUpdate && updateState.runtime.availableUpdate.notes.length > 0 && (
                      <div className="drawer-note" style={{ marginTop: 10 }}>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>
                          新运行时 v{updateState.runtime.availableUpdate.version}（{formatBytes(updateState.runtime.availableUpdate.size)}）
                        </div>
                        {updateState.runtime.availableUpdate.notes.map((line, idx) => (
                          <div key={idx}>• {line}</div>
                        ))}
                      </div>
                    )}
                  </div>

                  {updateState && updateState.shell.availableUpdate && (
                    <div className="settings-section">
                      <h3>发现新版 Android 壳安装包</h3>
                      <div className="drawer-note">
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>
                          v{updateState.shell.availableUpdate.version}（{formatBytes(updateState.shell.availableUpdate.size)}）
                        </div>
                        {updateState.shell.availableUpdate.notes.map((line, idx) => (
                          <div key={idx}>• {line}</div>
                        ))}
                      </div>
                      {updateState.shell.error && <div className="inline-error" style={{ marginTop: 8 }}>{updateState.shell.error}</div>}
                      {updateState.shell.updateState === 'DOWNLOADING' && (
                        <div className="hint" style={{ marginTop: 8 }}>APK 下载进度：{updateState.shell.downloadProgress}%</div>
                      )}
                      <div className="field-row" style={{ marginTop: 10 }}>
                        {updateState.shell.updateState !== 'READY_TO_INSTALL' ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={handleDownloadShell}
                            disabled={updateState.shell.updateState === 'DOWNLOADING' || updateState.shell.updateState === 'VERIFYING'}
                          >
                            <Download size={14} /> {updateState.shell.updateState === 'DOWNLOADING' ? '下载中…' : '下载新版安装包'}
                          </button>
                        ) : (
                          <button type="button" className="btn btn-primary btn-sm" onClick={handleInstallShell}>
                            <ShieldCheck size={14} /> 校验并安装新版壳（需系统确认）
                          </button>
                        )}
                        {(needsInstallPerm || !updateState.shell.canRequestPackageInstalls) && (
                          <button type="button" className="btn btn-soft btn-sm" onClick={handleOpenInstallPermission}>
                            授予安装未知应用权限
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="settings-section">
                    <h3>更新策略</h3>
                    <label className="check-line">
                      <input
                        type="checkbox"
                        checked={updateState ? updateState.autoCheckEnabled : true}
                        onChange={(e) => handleToggleUpdatePref(e.target.checked, updateState ? updateState.wifiOnlyDownload : true)}
                      />
                      启动时自动检查更新（每 24 小时最多一次，不阻塞首页）
                    </label>
                    <label className="check-line">
                      <input
                        type="checkbox"
                        checked={updateState ? updateState.wifiOnlyDownload : true}
                        onChange={(e) => handleToggleUpdatePref(updateState ? updateState.autoCheckEnabled : true, e.target.checked)}
                      />
                      仅在 Wi-Fi（非计费网络）下自动下载运行时包
                    </label>
                    <div className="hint">新运行时下载并验签解压完成后默认在下次冷启动生效，不会中断正在进行的挂课或验证。</div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
