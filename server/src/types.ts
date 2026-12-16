export type TaskKind = 'homework' | 'exam' | 'chapter' | 'activity' | 'notice' | 'discussion' | 'live' | 'todo';

export interface CourseRow {
  id: string;
  source: string;
  source_id: string;
  class_id: string;
  name: string;
  teacher: string;
  cpi: string;
  enc: string;
  cover_url: string;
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
  hidden: number;
  synced_at: string | null;
  raw: string;
}

export interface TaskRow {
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
  completed: number;
  completed_at: string | null;
  completion_source: string;
  active: number;
  ignored: number;
  pinned: number;
  priority: number;
  estimated_minutes: number;
  url: string;
  detail_url: string;
  parent_id: string | null;
  raw: string;
  first_seen_at: string;
  last_seen_at: string;
  synced_at: string;
}

export interface RawChaoxingTask {
  sourceId: string;
  kind: TaskKind;
  subtype?: string;
  courseId?: string;
  courseName?: string;
  title: string;
  description?: string;
  status?: string;
  deadline?: string | null;
  startAt?: string | null;
  completed?: boolean;
  completedAt?: string | null;
  score?: number | null;
  estimatedMinutes?: number;
  priority?: number;
  url?: string;
  detailUrl?: string;
  parentId?: string | null;
  raw?: unknown;
}
