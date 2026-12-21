import { Router } from 'express';
import { APP_NAME, APP_VERSION, getRuntimeInfo } from '../../config.ts';
import { get } from '../../db.ts';
import { nowIso } from '../../time.ts';
import { getPendingAndroidVideoCount } from '../../services/androidVideo.ts';
import { getPendingVerificationCount } from '../../services/verification.ts';

export const healthRouter = Router();
const router = healthRouter;

router.get('/health', (_req, res) => {
  const runtime = getRuntimeInfo();
  res.json({
    ok: true,
    name: APP_NAME,
    version: APP_VERSION,
    runtimeVersion: runtime.runtimeVersion,
    runtimeBuild: runtime.runtimeBuild,
    apiLevel: runtime.apiLevel,
    time: nowIso(),
    timezone: 'Asia/Shanghai',
  });
});

/**
 * 供 Android 壳健康检查与自动更新空闲检测使用：
 * - 返回当前运行时版本/构建/API 级别以及忙碌计数，不含任何用户隐私或凭证；
 * - busy 为 true 时壳不得中断正在运行的自动化任务、后台视频或待处理验证。
 */
router.get('/runtime/status', (_req, res) => {
  const runtime = getRuntimeInfo();
  const jobRow = get<{ c: number }>(
    // awaiting_submit 是已保存草稿待人工提交，不占用后台执行；不应阻塞“立即重启生效”。
    "SELECT COUNT(*) AS c FROM automation_jobs WHERE status IN ('queued', 'running', 'waiting_verification')",
  );
  const activeAutomationJobs = Number(jobRow?.c || 0);
  const pendingVideos = getPendingAndroidVideoCount();
  const pendingVerification = getPendingVerificationCount();
  const busy = activeAutomationJobs > 0 || pendingVideos > 0 || pendingVerification > 0;
  res.json({
    runtimeVersion: runtime.runtimeVersion,
    runtimeBuild: runtime.runtimeBuild,
    apiLevel: runtime.apiLevel,
    busy,
    activeAutomationJobs,
    pendingVideos,
    pendingVerification,
  });
});
