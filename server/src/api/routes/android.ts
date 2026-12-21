import crypto from 'node:crypto';
import { Router } from 'express';
import { isAndroidShell } from '../../services/androidVideo.ts';
import { mergeAndroidWebViewCookies } from '../../services/session.ts';
import { vault } from '../../vault.ts';
import { CookieJar } from '../../chaoxing/cookieJar.ts';
import {
  finishAndroidVideo,
  getAndroidVideoConfig,
  listPendingAndroidVideo,
  resolveAndroidVideoQuiz,
  updateAndroidVideoProgress,
} from '../../services/androidVideo.ts';

/** Android 壳专用的本机接口：轮询播放请求、取 Cookie 配置、回传进度与结果。 */
export const androidRouter = Router();

/** 仅 Android 壳的每实例随机 token 可访问；普通本地客户端/桌面端无法读取播放配置与 Cookie。 */
function requireAndroidBridge(req: any, res: any, next: any) {
  const expected = process.env.STUDY_ANDROID_BRIDGE_TOKEN || '';
  if (!isAndroidShell() || !expected) return res.status(404).json({ error: 'not_found' });
  const provided = String(req.header('x-study-bridge-token') || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'forbidden' });
  return next();
}
androidRouter.use('/android/video', requireAndroidBridge);

/** Android 壳打开验证页前获取当前会话 Cookie（仅桥 token 可访问）。 */
androidRouter.get('/android/cookies', requireAndroidBridge, (req, res) => {
  const cookies = vault.get<Record<string, string>>('chaoxingCookies', {});
  const jar = new CookieJar(cookies);
  jar.setHostSnapshot(vault.get<Record<string, Record<string, string>>>('chaoxingHostCookies', {}));
  const requestedHost = String(req.query.host || '').trim().toLowerCase();
  const host = /^([a-z0-9-]+\.)*chaoxing\.com$/.test(requestedHost) ? requestedHost : '';
  const cookie = host
    ? jar.headerFor(`https://${host}/`)
    : jar.header();
  res.json({ cookie });
});

androidRouter.get('/android/video/pending', (_req, res) => {
  res.json({ request: listPendingAndroidVideo() });
});

androidRouter.post('/android/video/cookies', (req, res) => {
  const cookie = String(req.body?.cookie || '').trim();
  if (!cookie) return res.status(400).json({ error: 'cookie required' });
  res.json({ ok: mergeAndroidWebViewCookies(cookie) });
});

androidRouter.get('/android/video/requests/:id', (req, res) => {
  const request = getAndroidVideoConfig(String(req.params.id));
  if (!request) return res.status(404).json({ error: '播放请求不存在或已结束' });
  res.json({ request });
});

androidRouter.post('/android/video/requests/:id/progress', (req, res) => {
  const ok = updateAndroidVideoProgress(String(req.params.id), req.body || {});
  if (!ok) return res.status(404).json({ error: '播放请求不存在或已结束' });
  res.json({ ok: true });
});

androidRouter.post('/android/video/requests/:id/quiz', async (req, res) => {
  const quiz = req.body && typeof req.body === 'object' ? req.body : {};
  const options = Array.isArray(quiz.options) ? quiz.options.map((v: unknown) => String(v)).filter(Boolean).slice(0, 12) : [];
  if (!options.length) return res.status(400).json({ error: 'quiz options required' });
  const answer = await resolveAndroidVideoQuiz(String(req.params.id), {
    stem: String(quiz.stem || '').slice(0, 1000),
    options,
    multiple: Boolean(quiz.multiple),
  });
  res.json({ answer: answer || null, manual: !answer });
});

androidRouter.post('/android/video/requests/:id/result', (req, res) => {
  const ok = finishAndroidVideo(String(req.params.id), req.body || {});
  if (!ok) return res.status(404).json({ error: '播放请求不存在或已结束' });
  res.json({ ok: true });
});
