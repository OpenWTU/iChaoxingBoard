import { Router } from 'express';
import { logActivity } from '../../db.ts';
import { bindChaoxingAccount, importCookie, getAccountStatus, createQrLogin, pollQrLogin, cancelQrLogin } from '../../services/session.ts';
import { vault } from '../../vault.ts';
import { route } from '../shared.ts';
import { loginSchema, validateBody } from '../validate.ts';

export const accountRouter = Router();
const router = accountRouter;

router.get('/account', (_req, res) => {
  res.json({ ...getAccountStatus(), vault: vault.snapshotMasked() });
});

router.post('/account/login', validateBody(loginSchema), route(async (req, res) => {
  const username = String(req.body.username);
  const password = String(req.body.password);
  const client = await bindChaoxingAccount(username, password);
  res.json({ ok: true, username, uid: client.uid, message: '登录成功，已加密保存并开始同步' });
}));

router.post('/account/cookie', route(async (req, res) => {
  const cookie = String(req.body?.cookie || '').trim();
  if (!cookie) return res.status(400).json({ error: '请粘贴 Cookie' });
  const client = await importCookie(cookie);
  res.json({ ok: true, uid: client.uid, message: 'Cookie 可用，已安全保存' });
}));

router.post('/account/qrcode', route(async (_req, res) => {
  res.json(await createQrLogin());
}));

router.get('/account/qrcode/:id', route(async (req, res) => {
  res.json(await pollQrLogin(String(req.params.id)));
}));

router.delete('/account/qrcode/:id', (req, res) => {
  cancelQrLogin(String(req.params.id));
  res.json({ ok: true });
});

router.post('/account/logout', (_req, res) => {
  vault.delete('chaoxingCookies');
  vault.delete('chaoxingHostCookies');
  vault.delete('chaoxingAccount');
  vault.delete('chaoxingAuthExpired');
  logActivity('account', '已退出学习通绑定');
  res.json({ ok: true });
});
