import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  Bell, BookOpen, CalendarDays, CheckSquare, ChevronRight, Cpu, Inbox, LayoutDashboard,
  Moon, RefreshCw, Settings, Sun, UserRound, X,
} from 'lucide-react';
import { useApp } from '../context';
import { get, post } from '../api';
import type { AppNotification, DashboardData } from '../types';
import { cx, formatDate, localDateKey } from '../utils';

const NAV = [
  { to: '/', label: '今日', icon: LayoutDashboard, end: true },
  { to: '/tasks', label: '任务', icon: Inbox },
  { to: '/calendar', label: '日程', icon: CalendarDays },
  { to: '/courses', label: '课程', icon: BookOpen },
  { to: '/automation', label: '自动化', icon: Cpu },
  { to: '/settings', label: '设置', icon: Settings },
];

const MOBILE_NAV = [
  { to: '/', label: '今日', icon: LayoutDashboard, end: true },
  { to: '/tasks', label: '任务', icon: CheckSquare },
  { to: '/courses', label: '课程', icon: BookOpen },
  { to: '/calendar', label: '日历', icon: CalendarDays },
];

const PATH_TITLES: Record<string, string> = {
  '/': '今日总览', '/tasks': '任务收件箱', '/calendar': '日程与排程', '/courses': '课程',
  '/automation': '自动化中心', '/settings': '设置',
};

export default function Layout() {
  const { refreshKey, syncNow, syncing, theme, toggleTheme, toast } = useApp();
  const location = useLocation();
  const [dash, setDash] = useState<DashboardData | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const lastNotifId = useRef<number | null>(null);
  const notifInFlightRef = useRef(false);
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | 'unsupported'>(
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );

  useEffect(() => {
    let cancelled = false;
    get<DashboardData>('/dashboard').then((d) => { if (!cancelled) setDash(d); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [refreshKey, location.pathname]);

  const fetchNotifications = useCallback(async (announceNew: boolean) => {
    if (notifInFlightRef.current) return;
    notifInFlightRef.current = true;
    try {
      const data = await get<{ notifications: AppNotification[]; unread: number }>('/notifications?limit=12');
      setNotifications(data.notifications);
      setUnread(data.unread);
      const maxId = data.notifications.reduce((max, n) => Math.max(max, n.id), 0);
      if (lastNotifId.current === null) {
        lastNotifId.current = maxId;
      } else if (announceNew && maxId > lastNotifId.current) {
        const fresh = data.notifications.filter((n) => n.id > (lastNotifId.current || 0));
        for (const n of fresh.slice(0, 2)) {
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try { new Notification(n.title, { body: n.body || '课序提醒', tag: `study-${n.id}` }); } catch { /* ignore */ }
          }
          toast(n.title, n.level === 'urgent' ? 'error' : 'info');
        }
        lastNotifId.current = maxId;
      }
    } catch { /* silent */ }
    finally { notifInFlightRef.current = false; }
  }, [toast]);

  useEffect(() => {
    void fetchNotifications(false);
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void fetchNotifications(true);
    }, 20_000);
    return () => clearInterval(timer);
  }, [fetchNotifications]);

  const markAllRead = async () => {
    try {
      await post('/notifications/read', { all: true });
      await fetchNotifications(false);
    } catch (err) {
      toast((err as Error).message || '标记已读失败', 'error');
    }
  };

  const enableBrowserNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    try {
      const p = await Notification.requestPermission();
      setBrowserPerm(p);
    } catch (err) {
      toast((err as Error).message || '开启浏览器通知失败', 'error');
    }
  };

  const today = dash?.date || localDateKey();
  const weekday = new Date(`${today}T12:00:00+08:00`).toLocaleDateString('zh-CN', { weekday: 'long' });
  const currentPath = location.pathname.startsWith('/courses/') ? '/courses' : location.pathname;
  const title = currentPath.startsWith('/settings') ? '设置' : (PATH_TITLES[currentPath] || '课序');
  const week = dash?.timetableMeta?.currentWeek;
  const maxWeek = dash?.timetableMeta?.maxWeek || 25;
  const activeCount = dash?.stats.active ?? 0;
  const navCounts: Record<string, number> = {
    '/tasks': activeCount,
    '/calendar': dash?.stats.todayBlocks || 0,
    '/automation': 0,
  };
  const dueText = useMemo(() => {
    if (!dash) return '正在读取学习通…';
    const s = dash.stats;
    if (s.overdue > 0) return `${s.overdue} 项已逾期，先处理它们`;
    if (s.dueToday > 0) return `今天有 ${s.dueToday} 项截止`;
    if (s.due72h > 0) return `72 小时内有 ${s.due72h} 项截止`;
    return '今天没有燃眉之急';
  }, [dash]);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">序</div>
          <div>
            <div className="brand-name">课序</div>
            <div className="brand-sub">学习通 · 学期工作台</div>
          </div>
        </div>
        <div className="sidebar-label">我的工作台</div>
        <nav className="nav-list" aria-label="主导航">
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => cx('nav-item', isActive && 'active')}>
              <span className="nav-icon"><item.icon size={17} strokeWidth={1.9} /></span>
              <span>{item.label}</span>
              {navCounts[item.to] ? <span className="nav-count">{navCounts[item.to]}</span> : null}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-spacer" />
        <div className="week-card">
          <div className="tiny">2026—2027 秋季学期</div>
          <div className="big"><b>{week ?? '—'}</b><span>/ {maxWeek} 周</span></div>
          <div className="week-bar"><i style={{ width: `${Math.min(100, ((week || 0) / maxWeek) * 100)}%` }} /></div>
        </div>
        <div className="sidebar-foot">
          <div className="account-chip" title={dash ? dueText : ''}>
            <span className="status-dot online" />
            <span>学习通已连接</span>
          </div>
          <button className="icon-btn" onClick={toggleTheme} aria-label="切换主题" title="切换主题">
            {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="topbar-title mobile-brand">
            <div className="brand-mark">序</div>
            <b>课序</b>
          </div>
          <div className="topbar-title desktop-only">
            <b>{title}</b>
            <ChevronRight size={13} className="slash" />
            <span>{today} · {weekday}</span>
          </div>
          <div className="topbar-actions">
            <button
              className={cx('btn btn-ghost btn-sm sync-btn', syncing && 'spinning')}
              onClick={() => void syncNow()}
              disabled={syncing}
              title="立即同步学习通"
            >
              <RefreshCw size={14} />
              <span className="desktop-only">{syncing ? '同步中' : '同步'}</span>
            </button>
            <button className="icon-btn" aria-label="通知" onClick={() => { setNotifOpen((v) => !v); if (!notifOpen) void fetchNotifications(false); }}>
              <Bell size={18} />
              {unread > 0 && <span className="dot" />}
            </button>
          </div>
          {notifOpen && (
            <div className="notif-panel">
              <div className="notif-head">
                <div className="notif-title">提醒</div>
                <div className="split-actions">
                  {browserPerm !== 'granted' && browserPerm !== 'unsupported' && (
                    <button className="btn btn-soft btn-sm" onClick={() => void enableBrowserNotifications()}>开启浏览器通知</button>
                  )}
                  <button className="btn btn-link btn-sm" onClick={() => void markAllRead()}>全部已读</button>
                  <button className="icon-btn" onClick={() => setNotifOpen(false)} aria-label="关闭通知"><X size={16} /></button>
                </div>
              </div>
              {notifications.length === 0 ? (
                <div className="empty-state" style={{ padding: '30px 16px' }}>
                  <p>还没有提醒。同步学习通后，临近截止的任务会出现在这里。</p>
                </div>
              ) : notifications.map((n) => (
                <div className="notif-item" key={n.id}>
                  <span className={cx('notif-dot', n.read_at && 'read')} />
                  <div>
                    <h4>{n.title}</h4>
                    {n.body && <p>{n.body}</p>}
                    <time>{formatDate(n.created_at, 'M月D日 HH:mm')}</time>
                  </div>
                </div>
              ))}
            </div>
          )}
        </header>

        <main>
          <Outlet />
        </main>

        <nav className="bottom-nav" aria-label="底部导航">
          {MOBILE_NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => cx(isActive && 'active')}>
              <item.icon size={19} />
              <span>{item.label}</span>
            </NavLink>
          ))}
          <button
            type="button"
            className={cx('bottom-more-btn', (currentPath === '/automation' || currentPath === '/settings') && 'active')}
            onClick={() => setMoreOpen(true)}
            aria-label="打开我的与更多"
          >
            <UserRound size={19} />
            <span>我的</span>
          </button>
        </nav>

        {moreOpen && (
          <div className="more-sheet-backdrop" role="presentation" onClick={() => setMoreOpen(false)}>
            <section className="more-sheet" role="dialog" aria-modal="true" aria-label="我的与更多" onClick={(e) => e.stopPropagation()}>
              <div className="more-sheet-head">
                <div>
                  <span className="more-kicker">工作台</span>
                  <h3>我的</h3>
                </div>
                <button className="icon-btn" onClick={() => setMoreOpen(false)} aria-label="关闭更多"><X size={18} /></button>
              </div>
              <div className="more-sheet-grid">
                <NavLink to="/automation" className="more-card" onClick={() => setMoreOpen(false)}>
                  <span className="more-card-icon"><Cpu size={19} /></span>
                  <div><b>自动化中心</b><small>章节、作业、考试与执行日志</small></div>
                  <ChevronRight size={16} />
                </NavLink>
                <NavLink to="/settings" className="more-card" onClick={() => setMoreOpen(false)}>
                  <span className="more-card-icon"><Settings size={19} /></span>
                  <div><b>设置</b><small>AI、提醒、同步与排程</small></div>
                  <ChevronRight size={16} />
                </NavLink>
              </div>
              <div className="more-sheet-actions">
                <button className="btn btn-soft" onClick={() => { setMoreOpen(false); setNotifOpen(true); void fetchNotifications(false); }}><Bell size={15} /> 查看提醒</button>
                <button className="btn btn-ghost" onClick={toggleTheme}>{theme === 'light' ? <Moon size={15} /> : <Sun size={15} />} 切换主题</button>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

