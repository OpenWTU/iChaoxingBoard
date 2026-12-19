import { Router } from 'express';
import { healthRouter } from './routes/health.ts';
import { accountRouter } from './routes/account.ts';
import { syncRouter } from './routes/sync.ts';
import { dashboardRouter } from './routes/dashboard.ts';
import { agendaRouter } from './routes/agenda.ts';
import { tasksRouter } from './routes/tasks.ts';
import { coursesRouter } from './routes/courses.ts';
import { timetableRouter } from './routes/timetable.ts';
import { calendarRouter } from './routes/calendar.ts';
import { blocksRouter } from './routes/blocks.ts';
import { plannerRouter } from './routes/planner.ts';
import { automationRouter } from './routes/automation.ts';
import { androidRouter } from './routes/android.ts';
import { notificationsRouter } from './routes/notifications.ts';
import { settingsRouter } from './routes/settings.ts';
import { verificationRouter } from './routes/verification.ts';

/**
 * API 装配入口：每个领域只负责自己的路由文件。
 * 所有路径保持与 v1 完全一致，前端可以渐进迁移。
 */
export const api = Router();
api.use(healthRouter);
api.use(accountRouter);
api.use(syncRouter);
api.use(dashboardRouter);
api.use(agendaRouter);
api.use(tasksRouter);
api.use(coursesRouter);
api.use(timetableRouter);
api.use(calendarRouter);
api.use(blocksRouter);
api.use(plannerRouter);
api.use(automationRouter);
api.use(androidRouter);
api.use(notificationsRouter);
api.use(settingsRouter);
api.use(verificationRouter);
