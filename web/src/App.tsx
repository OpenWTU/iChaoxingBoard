import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import Layout from './components/Layout';
import ConnectPage from './pages/ConnectPage';
import TodayPage from './pages/TodayPage';
import TasksPage from './pages/TasksPage';
import CalendarPage from './pages/CalendarPage';
import CoursesPage from './pages/CoursesPage';
import CourseDetailPage from './pages/CourseDetailPage';
import AutomationPage from './pages/AutomationPage';
import SettingsPage from './pages/SettingsPage';
import VerificationModal from './components/VerificationModal';
import { AppContext, type ToastKind } from './context';
import { AUTH_REQUIRED_EVENT, get, post } from './api';

interface ToastItem { id: number; message: string; kind: ToastKind; }

export default function App() {
  const [account, setAccount] = useState<{ bound: boolean; username: string } | null>(null);
  const [accountError, setAccountError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('study-theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch { /* ignore storage restrictions */ }
    return 'light';
  });
  const mountedRef = useRef(true);
  const syncingRef = useRef(false);
  const lastAuthToastAtRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('study-theme', theme); } catch { /* ignore */ }
  }, [theme]);

  const loadAccount = useCallback(async () => {
    setAccountError('');
    try {
      const data = await get<{ bound: boolean; username: string }>('/account');
      setAccount({ bound: data.bound, username: data.username });
    } catch (error) {
      // 本地 Node 后端暂时不可用时显示连接错误和重试，不能直接当成学习通未登录。
      setAccountError((error as Error).message || '无法连接本地服务');
    }
  }, []);

  useEffect(() => { void loadAccount(); }, [loadAccount]);

  // 后台同步发现 Cookie 失效时会标记服务端登录状态；轮询账号状态以自动弹出连接页，
  // 不要求用户手动点“退出绑定”。
  useEffect(() => {
    if (!account?.bound) return;
    let stopped = false;
    let inFlight = false;
    let unboundChecks = 0;
    const check = async () => {
      if (stopped || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const data = await get<{ bound: boolean }>('/account');
        if (data.bound) { unboundChecks = 0; return; }
        // 后台同步/账号校验可能瞬时失败；连续两次确认未绑定再切登录页，避免播放中被误踢。
        unboundChecks += 1;
        if (!stopped && unboundChecks >= 2) setAccount({ bound: false, username: '' });
      } catch { /* 网络短暂失败不强制退出 */ }
      finally { inFlight = false; }
    };
    const timer = window.setInterval(() => { void check(); }, 12_000);
    const onFocus = () => { void check(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [account?.bound]);

  const bump = useCallback(() => setRefreshKey((k) => k + 1), []);

  const toast = useCallback((message: string, kind: ToastKind = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list, { id, message, kind }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4200);
  }, []);

  const syncNow = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      await post('/sync');
      // 等服务端写入本轮 run 记录并完成
      await new Promise((r) => setTimeout(r, 800));
      for (let i = 0; i < 90; i++) {
        if (!mountedRef.current) return;
        const status = await get<any>('/sync/status');
        if (!mountedRef.current) return;
        if (!status.inFlight && status.latest) {
          if (status.latest.status === 'failed') {
            const message = String(status.latest.error || '请稍后再试');
            if (/验证码|安全验证|invalid_verify/.test(message)) {
              toast('学习通要求验证码，请在弹窗中完成验证', 'info');
            } else if (/登录已失效|登录已过期|重新登录|重新扫码|Cookie 已过期|尚未绑定/.test(message)) {
              setAccount({ bound: false, username: '' });
              toast('学习通登录已过期，请重新扫码或登录', 'error');
            } else toast(`同步失败：${message}`, 'error');
          }
          else toast(`同步完成：${status.latest.stats?.tasks?.total ?? 0} 项待办${status.latest.stats?.warnings?.length ? `，${status.latest.stats.warnings.length} 条提示` : ''}`, 'success');
          bump();
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (mountedRef.current) toast('同步仍在进行，稍后刷新即可看到结果', 'info');
    } catch (err) {
      if (mountedRef.current) toast((err as Error).message || '同步失败', 'error');
    } finally {
      syncingRef.current = false;
      if (mountedRef.current) setSyncing(false);
    }
  }, [bump, toast]);

  // 首次登录/后台同步完成后主动刷新页面：此前首页不会感知同步结束，
  // 新绑定账号后明明已有待办却一直显示“待办 0 / 任务清空”，要切换页面才恢复。
  const lastSyncRef = useRef('');
  useEffect(() => {
    if (!account?.bound) return;
    let stopped = false;
    let inFlight = false;
    const check = async () => {
      if (stopped || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const status = await get<any>('/sync/status');
        if (stopped) return;
        const latest = status?.latest;
        if (!latest || status.inFlight || latest.status === 'running' || !latest.finished_at) return;
        const key = `${latest.id}:${latest.finished_at}:${latest.status}`;
        const previous = lastSyncRef.current;
        lastSyncRef.current = key;
        if (previous && previous !== key) {
          bump();
        } else if (!previous) {
          // 刚完成不久的同步（例如登录后的首次同步）也刷新一次，避免停留在旧快照。
          const age = Date.now() - new Date(latest.finished_at).getTime();
          if (Number.isFinite(age) && age >= 0 && age < 120_000) bump();
        }
      } catch {
        /* 本地服务短暂不可用时静默重试 */
      } finally {
        inFlight = false;
      }
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, 4000);
    const onFocus = () => { void check(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [account?.bound, bump]);

  useEffect(() => {
    const onAuthRequired = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail?.message || '学习通登录已过期，请重新扫码或登录';
      setAccount({ bound: false, username: '' });
      const now = Date.now();
      if (now - lastAuthToastAtRef.current > 5000) {
        lastAuthToastAtRef.current = now;
        toast(message, 'error');
      }
    };
    window.addEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onAuthRequired);
  }, [toast]);

  const ctx = useMemo(() => ({
    refreshKey, bump, toast, syncNow, syncing,
    theme, toggleTheme: () => setTheme((t) => (t === 'light' ? 'dark' : 'light')),
  }), [refreshKey, bump, toast, syncNow, syncing, theme]);

  if (account === null) {
    return (
      <div className="loading-page">
        <div className="spinner">●</div>
        <span>{accountError ? `无法连接本地服务：${accountError}` : '正在打开课序…'}</span>
        {accountError && <button className="btn btn-sm" onClick={() => void loadAccount()}>重试</button>}
      </div>
    );
  }

  if (!account.bound) {
    return (
      <>
        <ConnectPage onConnected={() => {
          void post('/sync').catch(() => undefined);
          void loadAccount();
          setTimeout(() => { window.location.href = '/'; }, 300);
        }} />
        <ToastStack toasts={toasts} dismiss={(id) => setToasts((l) => l.filter((t) => t.id !== id))} />
      </>
    );
  }

  return (
    <AppContext.Provider value={ctx}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<TodayPage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/calendar" element={<CalendarPage />} />
          <Route path="/courses" element={<CoursesPage />} />
          <Route path="/courses/:id" element={<CourseDetailPage />} />
          <Route path="/automation" element={<AutomationPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      <ToastStack toasts={toasts} dismiss={(id) => setToasts((l) => l.filter((t) => t.id !== id))} />
      <VerificationModal />
    </AppContext.Provider>
  );
}

function ToastStack({ toasts, dismiss }: { toasts: ToastItem[]; dismiss: (id: number) => void }) {
  return (
    <div className="toast-stack">
      {toasts.map((t) => (
        <div className={`toast ${t.kind}`} key={t.id}>
          <span>{t.message}</span>
          <button className="toast-close" onClick={() => dismiss(t.id)} aria-label="关闭">×</button>
        </div>
      ))}
    </div>
  );
}
