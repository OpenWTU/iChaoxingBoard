import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { AppContext, type ToastKind } from './context';
import { get, post } from './api';

interface ToastItem { id: number; message: string; kind: ToastKind; }

export default function App() {
  const [account, setAccount] = useState<{ bound: boolean; username: string } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('study-theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return 'light';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('study-theme', theme);
  }, [theme]);

  const loadAccount = useCallback(async () => {
    try {
      const data = await get<{ bound: boolean; username: string }>('/account');
      setAccount({ bound: data.bound, username: data.username });
    } catch {
      setAccount({ bound: false, username: '' });
    }
  }, []);

  useEffect(() => { void loadAccount(); }, [loadAccount]);

  const bump = useCallback(() => setRefreshKey((k) => k + 1), []);

  const toast = useCallback((message: string, kind: ToastKind = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list, { id, message, kind }]);
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 4200);
  }, []);

  const syncNow = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await post('/sync');
      // 等服务端写入本轮 run 记录并完成
      await new Promise((r) => setTimeout(r, 800));
      for (let i = 0; i < 90; i++) {
        const status = await get<any>('/sync/status');
        if (!status.inFlight && status.latest) {
          if (status.latest.status === 'failed') toast(`同步失败：${status.latest.error || '请稍后再试'}`, 'error');
          else toast(`同步完成：${status.latest.stats?.tasks?.total ?? 0} 项待办${status.latest.stats?.warnings?.length ? `，${status.latest.stats.warnings.length} 条提示` : ''}`, 'success');
          bump();
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      toast('同步仍在进行，稍后刷新即可看到结果', 'info');
    } catch (err) {
      toast((err as Error).message || '同步失败', 'error');
    } finally {
      setSyncing(false);
    }
  }, [bump, syncing, toast]);

  const ctx = useMemo(() => ({
    refreshKey, bump, toast, syncNow, syncing,
    theme, toggleTheme: () => setTheme((t) => (t === 'light' ? 'dark' : 'light')),
  }), [refreshKey, bump, toast, syncNow, syncing, theme]);

  if (account === null) {
    return <div className="loading-page"><div className="spinner">●</div><span>正在打开课序…</span></div>;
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
