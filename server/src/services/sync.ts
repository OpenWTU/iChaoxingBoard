import crypto from 'node:crypto';
import { getChaoxingClient } from './session.ts';
import { run, get, all, transaction, logActivity, resolveStaleAutomationJobs } from '../db.ts';
import { nowIso } from '../time.ts';
import type { RawChaoxingTask, TaskRow, CourseRow } from '../types.ts';
import { setSetting, getSetting } from '../db.ts';
import { buildAutoPlan } from './planner.ts';
import { notifyInApp } from './notifier.ts';
import { VerificationRequiredError } from '../chaoxing/client.ts';
import { createVerificationSession } from './verification.ts';

const COURSE_COLORS = ['#1B4DFF', '#E4572E', '#14806A', '#7A4AE2', '#C78700', '#B33B72', '#296F9A', '#4C7A34'];

function colorForCourse(seed: string): string {
  const hash = crypto.createHash('sha1').update(seed).digest();
  return COURSE_COLORS[hash[0] % COURSE_COLORS.length];
}

function taskId(sourceId: string): string { return `cx:${sourceId}`; }

function upsertTask(raw: RawChaoxingTask, courseNameFallback = ''): { id: string; created: boolean } {
  const id = taskId(raw.sourceId);
  const existing = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', id);
  const now = nowIso();
  const sourceCompleted = raw.completed === true;
  const manualCompleted = Boolean(existing && existing.completion_source === 'manual' && existing.completed === 1);
  const completed = manualCompleted || sourceCompleted ? 1 : 0;
  const completionSource = completed ? (manualCompleted ? 'manual' : 'source') : 'source';
  const active = raw.completed ? 0 : 1;
  run(`
    INSERT INTO tasks(
      id, source, source_id, kind, subtype, course_id, course_name, title, description, status,
      score, deadline, start_at, completed, completed_at, completion_source, active, ignored, pinned,
      priority, estimated_minutes, url, detail_url, parent_id, raw, first_seen_at, last_seen_at, synced_at
    ) VALUES (?, 'chaoxing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, source_id) DO UPDATE SET
      kind = excluded.kind, subtype = excluded.subtype, course_id = excluded.course_id,
      course_name = excluded.course_name, title = excluded.title, description = excluded.description,
      status = excluded.status, score = excluded.score, deadline = excluded.deadline, start_at = excluded.start_at,
      completed = excluded.completed, completed_at = excluded.completed_at,
      completion_source = excluded.completion_source, active = excluded.active,
      estimated_minutes = excluded.estimated_minutes, url = excluded.url, detail_url = excluded.detail_url,
      parent_id = excluded.parent_id, raw = excluded.raw, last_seen_at = excluded.last_seen_at,
      synced_at = excluded.synced_at
  `, id, raw.sourceId, raw.kind, raw.subtype || '', raw.courseId || null,
    raw.courseName || courseNameFallback, raw.title, raw.description || '', raw.status || '',
    raw.score ?? null, raw.deadline || null, raw.startAt || null, completed, completed ? (existing?.completed_at || raw.completedAt || now) : null,
    completionSource, active, raw.priority ?? 0, raw.estimatedMinutes ?? 45, raw.url || '',
    raw.detailUrl || '', raw.parentId || null, JSON.stringify(raw.raw ?? {}), existing?.first_seen_at || now, now, now);
  if (completed) resolveStaleAutomationJobs(id, undefined, '任务已完成，历史提示自动关闭');
  return { id, created: !existing };
}

function upsertCourse(course: any): string {
  const id = `cx:course:${course.courseId}:${course.classId}`;
  const existing = get<CourseRow>('SELECT * FROM courses WHERE id = ?', id);
  run(`
    INSERT INTO courses(id, source, source_id, class_id, name, teacher, cpi, enc, cover_url, color, synced_at, raw)
    VALUES (?, 'chaoxing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, teacher = excluded.teacher, cpi = excluded.cpi, enc = excluded.enc,
      cover_url = excluded.cover_url, synced_at = excluded.synced_at, raw = excluded.raw, hidden = 0
  `, id, course.courseId, course.classId, course.name, course.teacher || '', course.cpi || '', course.enc || '',
    course.coverUrl || '', existing?.color || colorForCourse(course.courseId), nowIso(), JSON.stringify(course));
  return id;
}

function isPendingHomework(status: string): boolean {
  const s = String(status || '');
  if (/待批阅|已批阅|已完成|已提交|已交/.test(s)) return false;
  return /未提交|未交|未完成|待完成|待做|未开始|进行中|未参加/.test(s) || s === '';
}

function isPendingExam(status: string): boolean {
  const s = String(status || '');
  if (/已完成|已结束|已过期|缺考|已交/.test(s)) return false;
  return /未开始|待考试|待参加|考试中|进行中|待做|未参加/.test(s) || s === '';
}

function isCompletedHomework(status: string): boolean {
  return /已完成|已批阅|已批改|已提交|已交/.test(String(status || ''));
}

function isCompletedExam(status: string): boolean {
  return /已完成|已交卷|已批改|已结束|缺考/.test(String(status || ''));
}

function cleanOldMissing(kindSql: string, ids: string[]): void {
  if (ids.length === 0) {
    run(`UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND active = 1 AND completed = 0 AND ${kindSql}`);
    return;
  }
  const placeholders = ids.map(() => '?').join(',');
  run(`UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND active = 1 AND completed = 0 AND ${kindSql} AND id NOT IN (${placeholders})`, ...ids);
}

let syncInFlight: Promise<SyncSummary> | null = null;

export interface SyncSummary {
  ok: boolean;
  runId: number;
  startedAt: string;
  finishedAt: string;
  courses: number;
  timetable: number;
  rankings: number;
  tasks: { new: number; total: number };
  byKind: Record<string, number>;
  warnings: string[];
  error?: string;
}

export async function syncAll(mode = 'full'): Promise<SyncSummary> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = doSync(mode).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

async function doSync(mode: string): Promise<SyncSummary> {
  const startedAt = nowIso();
  const runResult = run('INSERT INTO sync_runs(mode, status, started_at) VALUES (?, ?, ?)', mode, 'running', startedAt);
  const runId = Number(runResult.lastInsertRowid);
  const summary: SyncSummary = {
    ok: false, runId, startedAt, finishedAt: startedAt, courses: 0, timetable: 0, rankings: 0,
    tasks: { new: 0, total: 0 }, byKind: {}, warnings: [],
  };
  try {
    const client = await getChaoxingClient();
    const courses = await client.fetchCourses();
    summary.courses = courses.length;
    const courseMap = new Map<string, { id: string; name: string }>();
    for (const course of courses) {
      const id = upsertCourse(course);
      courseMap.set(`${course.courseId}:${course.classId}`, { id, name: course.name });
    }
    const currentCourseIds = [...courseMap.values()].map((c) => c.id);
    if (currentCourseIds.length > 0) {
      const placeholders = currentCourseIds.map(() => '?').join(',');
      run(`UPDATE courses SET hidden = 1 WHERE hidden = 0 AND id NOT IN (${placeholders})`, ...currentCourseIds);
      run(`UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND active = 1 AND completed = 0 AND course_id IS NOT NULL AND course_id NOT IN (${placeholders})`, ...currentCourseIds);
    }

    const newTaskIds: string[] = [];
    const seenWorkExamIds: string[] = [];
    try {
      const mobileTasks = await client.fetchWorkAndExam();
      const eligible = mobileTasks.filter((t) => t.kind === 'homework'
        ? (isPendingHomework(t.status) || isCompletedHomework(t.status))
        : (isPendingExam(t.status) || isCompletedExam(t.status)));
      for (const t of eligible) {
        const sourceCompleted = t.kind === 'homework' ? isCompletedHomework(t.status) : isCompletedExam(t.status);
        const courseKey = `${t.courseId}:${t.classId}`;
        let course = courseMap.get(courseKey);
        if (!course) {
          const hint = String(t.courseName || '').replace(/[《》<>]/g, '').replace(/(\.\.\.|…)+$/g, '').trim();
          if (hint.length >= 3) {
            const matched = courses.find((c) => c.name.includes(hint) || hint.includes(c.name));
            if (matched) course = courseMap.get(`${matched.courseId}:${matched.classId}`);
          }
        }
        // 已完成的作业/考试不再每次都拉详情页：旧项目只做按需请求，批量拉已完成详情会产生
        // 几十个额外请求，容易触发学习通验证码。只有首次同步或本地还没有截止/成绩时才拉详情。
        const existingTask = get<any>('SELECT deadline, start_at, score, completed_at, description FROM tasks WHERE id = ?', taskId(t.sourceId));
        const canReuseDetail = sourceCompleted && existingTask
          && Boolean(existingTask.deadline || existingTask.completed_at || existingTask.score != null || existingTask.description);
        let detail: { startAt: string | null; deadline: string | null; score: number | null; completedAt: string | null; rawText?: string } = canReuseDetail
          ? {
              startAt: existingTask.start_at, deadline: existingTask.deadline, score: existingTask.score,
              completedAt: existingTask.completed_at, rawText: existingTask.description || undefined,
            }
          : { startAt: null, deadline: null, score: null, completedAt: null };
        try {
          if (t.detailUrl && !canReuseDetail) detail = await client.fetchDetailDeadline(t.detailUrl);
        } catch (error) {
          summary.warnings.push(`读取${sourceCompleted ? '已完成' : ''}${t.kind === 'exam' ? '考试' : '作业'}详情失败：${t.title}（${(error as Error).message}）`);
        }
        const raw: RawChaoxingTask = {
          sourceId: t.sourceId,
          kind: t.kind,
          subtype: t.kind,
          courseId: course?.id || null || undefined,
          courseName: course?.name || t.courseName || '未知课程',
          title: t.title,
          status: t.status,
          description: sourceCompleted && detail.rawText ? detail.rawText.slice(0, 300) : '',
          deadline: detail.deadline,
          startAt: detail.startAt,
          completed: sourceCompleted,
          completedAt: sourceCompleted ? detail.completedAt : null,
          score: sourceCompleted ? detail.score : null,
          estimatedMinutes: t.kind === 'exam' ? 90 : 45,
          url: t.detailUrl,
          detailUrl: t.detailUrl,
          raw: { ...t, detailText: detail.rawText ? detail.rawText.slice(0, 600) : undefined },
        };
        const res = upsertTask(raw);
        seenWorkExamIds.push(res.id);
        if (res.created) newTaskIds.push(res.id);
      }
      cleanOldMissing("kind IN ('homework', 'exam')", seenWorkExamIds);
    } catch (error) {
      summary.warnings.push(`作业/考试列表同步失败：${(error as Error).message}`);
    }

    for (const course of courses) {
      const courseKey = `${course.courseId}:${course.classId}`;
      const stored = courseMap.get(courseKey)!;
      try {
        const points = await client.fetchCoursePoints(course);
        const total = points.length || points.reduce((sum, p) => sum + p.jobCount, 0);
        const done = points.filter((p) => p.completed).length;
        run('UPDATE courses SET task_total = ?, task_done = ?, progress = ? WHERE id = ?',
          total, done, total > 0 ? done / total : 0, stored.id);
        run("UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND kind = 'chapter' AND course_id = ? AND active = 1", stored.id);
        for (const point of points) {
          if (point.completed || point.locked) continue;
          const raw: RawChaoxingTask = {
            sourceId: `chapter:${course.courseId}:${point.id}`,
            kind: 'chapter',
            subtype: 'chapter',
            courseId: stored.id,
            courseName: course.name,
            title: point.title,
            description: `${point.hint}${point.jobCount ? ` · ${point.jobCount} 个任务点` : ''}`,
            status: point.hint || '未完成',
            deadline: null,
            estimatedMinutes: Math.max(15, Math.min(120, point.jobCount * 20)),
            url: `https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=${course.courseId}&clazzid=${course.classId}&cpi=${course.cpi}&ut=s`,
            raw: point,
          };
          const res = upsertTask(raw);
          if (res.created) newTaskIds.push(res.id);
        }
      } catch (error) {
        summary.warnings.push(`${course.name} 章节同步失败：${(error as Error).message}`);
      }

      // 排名接口每门课要发 2–3 个请求；自动同步时只每 24 小时刷新一次，手动同步才强制刷新。
      const autoSync = mode === 'auto';
      const rankRow = get<{ rank_updated_at: string | null }>('SELECT rank_updated_at FROM courses WHERE id = ?', stored.id);
      const rankFresh = Boolean(rankRow?.rank_updated_at && Date.now() - new Date(rankRow.rank_updated_at).getTime() < 24 * 3600_000);
      if (!autoSync || !rankFresh) {
        try {
          const ranking = await client.fetchCourseRanking(course);
          if (ranking) {
            run(`UPDATE courses SET course_rank = ?, rank_total = ?, rank_task_done = ?, rank_task_total = ?,
                  rank_discussions = ?, rank_visits = ?, rank_study_days = ?, rank_updated_at = ? WHERE id = ?`,
              ranking.rank, ranking.total, ranking.taskDone, ranking.taskTotal,
              ranking.discussions, ranking.visits, ranking.studyDays, nowIso(), stored.id);
            summary.rankings++;
          }
        } catch (error) {
          summary.warnings.push(`${course.name} 排名同步失败：${(error as Error).message}`);
        }
      }

      try {
        const activities = await client.fetchActivities(course);
        const now = Date.now();
        const relevant = activities.filter((a) => a.status !== 2 && a.endAt > now - 24 * 3600_000);
        run("UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND kind = 'activity' AND course_id = ? AND active = 1", stored.id);
        for (const a of relevant) {
          const raw: RawChaoxingTask = {
            sourceId: `activity:${course.classId}:${a.id}`,
            kind: 'activity',
            subtype: a.type,
            courseId: stored.id,
            courseName: course.name,
            title: `${a.title}${a.type && a.type !== a.title ? ` · ${a.type}` : ''}`,
            description: a.status === 2 ? '已结束' : '课堂活动',
            status: a.status === 2 ? '已结束' : '进行中',
            startAt: a.startAt ? new Date(a.startAt).toISOString() : null,
            deadline: a.endAt ? new Date(a.endAt).toISOString() : null,
            estimatedMinutes: 15,
            url: 'https://mobilelearn.chaoxing.com/',
            raw: a.raw,
          };
          const res = upsertTask(raw);
          if (res.created) newTaskIds.push(res.id);
        }
      } catch (error) {
        summary.warnings.push(`${course.name} 课堂活动同步失败：${(error as Error).message}`);
      }

      if (getSetting<boolean>('syncNotices', true)) {
        try {
          const notices = await client.fetchNotices(course);
          if (notices.length) {
            run("UPDATE tasks SET active = 0 WHERE source = 'chaoxing' AND kind = 'notice' AND course_id = ? AND active = 1", stored.id);
            for (const n of notices.slice(0, 15)) {
              const raw: RawChaoxingTask = {
                sourceId: `notice:${course.courseId}:${n.id}`,
                kind: 'notice', subtype: 'notice',
                courseId: stored.id, courseName: course.name,
                title: n.title, description: '课程通知', status: '未读',
                estimatedMinutes: 10, url: n.url, raw: n,
              };
              const res = upsertTask(raw);
              if (res.created) newTaskIds.push(res.id);
            }
          }
        } catch (error) {
          summary.warnings.push(`${course.name} 通知同步失败：${(error as Error).message}`);
        }
      }
    }

    try {
      const timetable = await client.fetchTimetable();
      transaction(() => {
        run('DELETE FROM timetable');
        for (const l of timetable.lessons) {
          run(`
            INSERT OR REPLACE INTO timetable(id, course_name, teacher, room, day_of_week, start_period, end_period, start_time, end_time, weeks, campus, raw)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, l.id, l.courseName, l.teacher, l.room, l.dayOfWeek, l.startPeriod, l.endPeriod, l.startTime, l.endTime,
            JSON.stringify(l.weeks), l.campus, JSON.stringify(l.raw));
        }
        setSetting('timetableMeta', { currentWeek: timetable.currentWeek, maxWeek: timetable.maxWeek, termStart: timetable.termStart });
      });
      summary.timetable = timetable.lessons.length;
      for (const l of timetable.lessons) {
        const matching = courses.find((c) => c.name === l.courseName || c.name.includes(l.courseName) || l.courseName.includes(c.name));
        if (matching) {
          const course = courseMap.get(`${matching.courseId}:${matching.classId}`);
          // 不新增课程，只在课表里保留；若已有课程则记录一个覆盖关系由前端按名称合并
          if (course) { /* reserved */ }
        }
      }
    } catch (error) {
      summary.warnings.push(`课表同步失败：${(error as Error).message}`);
    }

    const byKind = all<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM tasks WHERE source = 'chaoxing' AND active = 1 AND completed = 0 AND ignored = 0 GROUP BY kind");
    summary.byKind = Object.fromEntries(byKind.map((r) => [r.kind, r.n]));
    summary.tasks.total = Object.values(summary.byKind).reduce((a, b) => a + b, 0);
    summary.tasks.new = newTaskIds.length;
    summary.ok = true;
    summary.finishedAt = nowIso();
    run('UPDATE sync_runs SET status = ?, finished_at = ?, stats = ? WHERE id = ?',
      summary.warnings.length ? 'partial' : 'ok', summary.finishedAt, JSON.stringify(summary), runId);
    logActivity('sync', `同步完成：${summary.courses} 门课程，${summary.tasks.total} 个待办`, { new: summary.tasks.new });
    if (newTaskIds.length > 0) {
      const first = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', newTaskIds[0]);
      notifyInApp('info', `新增 ${newTaskIds.length} 项学习任务`, first ? `例如：${first.title}` : '', newTaskIds[0], 'sync', { count: newTaskIds.length });
    }
    if (getSetting<boolean>('autoPlanEnabled', true)) {
      try { buildAutoPlan(); } catch (error) { summary.warnings.push(`自动排程失败：${(error as Error).message}`); }
    }
    return summary;
  } catch (error) {
    if (error instanceof VerificationRequiredError) {
      // 同步遇到风控验证：弹窗让用户输入验证码；验证成功后前端会重新触发同步。
      createVerificationSession(null, null, error);
    }
    summary.finishedAt = nowIso();
    summary.error = (error as Error).message;
    run('UPDATE sync_runs SET status = ?, finished_at = ?, error = ?, stats = ? WHERE id = ?',
      'failed', summary.finishedAt, summary.error, JSON.stringify(summary), runId);
    logActivity('sync', `同步失败：${summary.error}`);
    return summary;
  }
}

export function getSyncStatus(): any {
  const latest = all('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1')[0] || null;
  return { latest, inFlight: Boolean(syncInFlight) };
}
