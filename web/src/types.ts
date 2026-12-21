export type TaskKind = 'homework' | 'exam' | 'chapter' | 'activity' | 'notice' | 'discussion' | 'live' | 'todo';

export interface Task {
  id: string;
  source: string;
  source_id: string;
  kind: TaskKind;
  subtype: string;
  course_id: string | null;
  course_name: string;
  title: string;
  description: string;
  status: string;
  score: number | null;
  deadline: string | null;
  start_at: string | null;
  completed: number | boolean;
  completed_at: string | null;
  completion_source: string;
  active: number | boolean;
  ignored: number | boolean;
  pinned: number | boolean;
  priority: number;
  estimated_minutes: number;
  url: string;
  detail_url: string;
  parent_id: string | null;
  raw: string;
  first_seen_at: string;
  last_seen_at: string;
  synced_at: string;
  overdue: boolean;
  dueSoon: boolean;
  dueWithin72h: boolean;
  priorityScore: number;
}

export interface Course {
  id: string;
  source_id: string;
  class_id: string;
  name: string;
  teacher: string;
  color: string;
  task_total: number;
  task_done: number;
  progress: number;
  auto_plan_enabled: number;
  course_rank: number | null;
  rank_total: number | null;
  rank_task_done: number | null;
  rank_task_total: number | null;
  rank_discussions: number | null;
  rank_visits: number | null;
  rank_study_days: number | null;
  rank_updated_at: string | null;
  pending_count?: number;
  completed_count?: number;
  next_deadline?: string | null;
  synced_at?: string | null;
}

export interface TimeBlock {
  id: string;
  task_id: string | null;
  title: string;
  kind: string;
  start_at: string;
  end_at: string;
  minutes: number;
  status: string;
  locked: number;
  source: string;
  explanation: string;
  task?: Task | null;
  task_title?: string | null;
  course_name?: string | null;
  task_kind?: string | null;
}

export interface TimetableLesson {
  id: string;
  course_name: string;
  teacher: string;
  room: string;
  day_of_week: number;
  start_period: number;
  end_period: number;
  start_time: string;
  end_time: string;
  weeks: number[];
  campus: string;
}

export interface DashboardData {
  date: string;
  now: string;
  localNow: string;
  stats: {
    active: number; overdue: number; dueToday: number; due72h: number; completedToday: number;
    courses: number; focusCount: number; unread: number; todayBlocks: number; todayClasses: number;
    byKind: Record<string, number>;
  };
  focus: Task[];
  upcoming: Task[];
  todayBlocks: TimeBlock[];
  todayClasses: TimetableLesson[];
  recentCompleted: Task[];
  nextDeadline: Task | null;
  timetableMeta: { currentWeek?: number; maxWeek?: number; termStart?: string | null } | null;
}

export interface AutomationJob {
  id: number;
  task_id: string | null;
  kind: string;
  title: string;
  status: string;
  progress: number;
  message: string;
  log: string;
  attempts: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  course_name?: string | null;
  task_kind?: string | null;
  task_url?: string | null;
}

export interface AppNotification {
  id: number;
  level: string;
  title: string;
  body: string;
  task_id: string | null;
  created_at: string;
  read_at: string | null;
  meta: string;
}

export interface PlannerSettings {
  days: Record<string, Array<{ start: string; end: string }>>;
  horizonDays: number;
  maxDailyStudyMinutes: number;
  blockMinutes: number;
  shortBlockMinutes: number;
  breakMinutes: number;
  autoPlanEnabled: boolean;
}

export interface SettingsData {
  ai: {
    enabled: boolean; endpoint: string; model: string; autoSubmit: boolean; hasApiKey: boolean;
    thinking: boolean; temperature: number; requestTimeoutMs: number;
    reviewTranscribeModel: string; reviewVerifyModel: string; reviewArbitrateModel: string;
    fallbackEndpoint?: string; fallbackModel?: string; hasFallbackApiKey?: boolean;
  };
  tiku?: {
    enabled: boolean; provider: 'tikuadapter' | 'enncy' | 'custom'; endpoint: string;
    hasToken: boolean; timeoutMs: number; maxQueryChars: number;
  };
  notifications: {
    desktop: boolean; hasServerChanKey: boolean; hasWecomWebhook: boolean; hasQmsgKey: boolean;
    qmsgType: string; hasWebhook: boolean; hasBarkUrl?: boolean; hasTelegramBot?: boolean; telegramChatId?: string;
    email: { enabled: boolean; host: string; port: number; secure: boolean; user: string; to: string; hasPass: boolean };
    quietStart: string; quietEnd: string;
  };
  channels: Array<{ id: string; name: string; configured: boolean; description: string }>;
  general: {
    autoSyncEnabled: boolean; autoPlanEnabled: boolean; syncNotices: boolean;
    syncIntervalMinutes: number; reminderOffsets: number[];
  };
  account: { bound: boolean; username: string; cookieUpdatedAt: string | null; lastLoginAt: string | null };
}

export interface RuntimeStatusData {
  runtimeVersion: string;
  runtimeBuild: string;
  apiLevel: number;
  busy: boolean;
  activeAutomationJobs: number;
  pendingVideos: number;
  pendingVerification: number;
}

export interface StudyUpdateState {
  state: string;
  statusMessage: string;
  lastError: string | null;
  lastCheckTime: number;
  lastCheckChannel: string;
  downloadProgress: number;
  autoCheckEnabled: boolean;
  wifiOnlyDownload: boolean;
  isMeteredNetwork: boolean;
  requiresShellUpgradeForRuntime: boolean;
  busy: boolean;
  shell: {
    version: string;
    versionCode: number;
    supportedApiLevel: number;
    canRequestPackageInstalls: boolean;
    updateState: string;
    downloadProgress: number;
    error: string | null;
    availableUpdate?: {
      version: string;
      versionCode: number;
      size: number;
      publishedAt: string;
      notes: string[];
    };
  };
  runtime: {
    activeVersion: string;
    activeVersionCode: number;
    activeBuild: string;
    apiLevel: number;
    previousVersion: string | null;
    seedVersion: string;
    stagedVersion: string | null;
    lastRollbackReason: string | null;
    availableUpdate?: {
      version: string;
      versionCode: number;
      minShellVersionCode: number;
      minShellVersionName: string;
      size: number;
      publishedAt: string;
      notes: string[];
    };
  };
}

export interface StudyUpdateBridge {
  getState(): string;
  checkNow(): string;
  downloadNow(): string;
  applyNow(): string;
  downloadShellUpdate(): string;
  installShellUpdate(): string;
  openInstallPermissionSettings(): string;
  setPreferences(autoCheck: boolean, wifiOnly: boolean): string;
}

declare global {
  interface Window {
    StudyUpdate?: StudyUpdateBridge;
  }
}
