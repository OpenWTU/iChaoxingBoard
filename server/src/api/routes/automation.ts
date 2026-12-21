import { Router } from 'express';
import { all, get, run } from '../../db.ts';
import { enqueueAllChapters, enqueueTask, submitHomeworkDirect, abortAutomationJob } from '../../services/automation.ts';
import { cancelAndroidVideosForJob } from '../../services/androidVideo.ts';
import { nowIso } from '../../time.ts';
import type { TaskRow } from '../../types.ts';

export const automationRouter = Router();
const router = automationRouter;

router.get('/automation/jobs', (_req, res) => {
  const jobs = all<any>(`SELECT j.*, t.course_name, t.kind AS task_kind, t.url AS task_url
    FROM automation_jobs j LEFT JOIN tasks t ON t.id = j.task_id
    WHERE j.status IN ('running','queued','failed','manual_required','awaiting_submit','waiting_verification')
       OR j.id IN (SELECT id FROM automation_jobs ORDER BY id DESC LIMIT 100)
    ORDER BY j.id DESC`);
  res.json({ jobs });
});

router.post('/automation/enqueue', (req, res) => {
  if (req.body?.allChapters) {
    const courseId = req.body?.courseId ? String(req.body.courseId) : undefined;
    const count = enqueueAllChapters(courseId);
    return res.status(202).json({ queued: count });
  }
  const taskId = String(req.body?.taskId || '');
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  if (task.completed) return res.status(409).json({ error: '任务已完成，无需再次处理' });
  const action = String(req.body?.action || '');
  if (action === 'check' && task.kind !== 'homework') return res.status(400).json({ error: '只有作业支持检查草稿' });
  if (action === 'submit' && task.kind !== 'homework') return res.status(400).json({ error: '只有作业支持从草稿提交' });
  const kind = action === 'check' ? 'homework_check' : action === 'submit' ? 'homework_submit' : task.kind;
  const id = enqueueTask(task.id, kind, task.title);
  res.status(202).json({ jobId: id });
});

router.post('/automation/homework/:taskId/submit', async (req, res) => {
  try {
    const result = await submitHomeworkDirect(String(req.params.taskId));
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: (error as Error).message });
  }
});

router.post('/automation/jobs/:id/cancel', (req, res) => {
  const job = get<any>('SELECT * FROM automation_jobs WHERE id = ?', req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  if (job.status === 'queued' || job.status === 'running' || job.status === 'waiting_verification') {
    const now = nowIso();
    run("UPDATE automation_jobs SET status = 'cancelled', message = ?, finished_at = ? WHERE id = ?", '已取消', now, job.id);
    if (job.status === 'waiting_verification') {
      run("UPDATE verification_sessions SET status = 'cancelled', message = ?, updated_at = ? WHERE job_id = ? AND status = 'pending'", '自动化任务已取消', now, job.id);
    }
    const cancelledVideos = cancelAndroidVideosForJob(Number(job.id), '自动化任务已取消');
    const aborted = abortAutomationJob(Number(job.id));
    return res.json({ ok: true, cancelledVideos, aborted });
  }
  res.status(409).json({ error: '当前任务已经结束，无法取消' });
});
