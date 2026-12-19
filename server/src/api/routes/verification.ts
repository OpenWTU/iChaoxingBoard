import { Router } from 'express';
import { route } from '../shared.ts';
import {
  cancelVerification,
  confirmVerification,
  getPendingVerification,
  getVerificationCaptcha,
  getVerificationSession,
  resolveVerification,
  submitVerificationCode,
} from '../../services/verification.ts';
import { kickAutomationWorker } from '../../services/automation.ts';
import { openVerificationInBrowser } from '../../services/browserVerification.ts';

/** 验证码弹窗 API：前端轮询 pending，取验证码图片，提交后后端验证并自动续跑任务。 */
export const verificationRouter = Router();
const router = verificationRouter;

router.get('/verification/pending', (_req, res) => {
  res.json({ verification: getPendingVerification() });
});

router.get('/verification/:id/captcha', route(async (req, res) => {
  const image = await getVerificationCaptcha(String(req.params.id));
  if (!image) return res.status(404).json({ error: '验证码图片获取失败或验证会话已失效' });
  res.json({ image });
}));

router.post('/verification/:id/submit', route(async (req, res) => {
  const result = await submitVerificationCode(String(req.params.id), String(req.body?.code || ''));
  if (result.ok && result.requeuedJobId) kickAutomationWorker();
  res.json(result);
}));

router.post('/verification/:id/open', route(async (req, res) => {
  const session = getVerificationSession(String(req.params.id));
  if (!session || session.status !== 'pending') return res.status(404).json({ error: '验证会话不存在或已结束' });
  const result = await openVerificationInBrowser(session.id, session.verifyUrl);
  res.json(result);
}));

router.post('/verification/:id/verify', route(async (req, res) => {
  const result = await resolveVerification(String(req.params.id), { code: typeof req.body?.code === 'string' ? req.body.code : '' });
  if (result.ok && result.requeuedJobId) kickAutomationWorker();
  res.json(result);
}));

router.post('/verification/:id/confirm', route(async (req, res) => {
  const result = await confirmVerification(String(req.params.id));
  if (result.ok && result.requeuedJobId) kickAutomationWorker();
  res.json(result);
}));

router.post('/verification/:id/cancel', (req, res) => {
  res.json(cancelVerification(String(req.params.id)));
});
