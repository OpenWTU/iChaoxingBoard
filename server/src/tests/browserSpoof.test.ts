import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'study-browser-spoof-'));

const { ChaoxingClient, parseVerificationError } = await import('../chaoxing/client.ts');
const { BROWSER_FINGERPRINT_SCRIPT } = await import('../services/browserFingerprint.ts');

test('学习通请求使用桌面 Chrome 请求头（UA、Client Hints、Sec-Fetch、Referer）', async () => {
  const client = new ChaoxingClient({ cookies: { _uid: 'u', UID: 'u' }, minIntervalMs: 0 });
  const originalFetch = globalThis.fetch;
  let captured: any = null;
  globalThis.fetch = (async (_url: any, init: any) => {
    captured = init?.headers || {};
    return new Response('{"channelList":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    await client.request('https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&rss=1', { allowRedirect: false });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.match(String(captured['User-Agent']), /Windows NT 10\.0.*Chrome\/131/);
  assert.equal(captured['sec-ch-ua-platform'], '"Windows"');
  assert.equal(captured['sec-ch-ua-mobile'], '?0');
  assert.equal(captured['Sec-Fetch-Site'], 'same-site');
  assert.equal(captured['Sec-Fetch-Mode'], 'cors');
  assert.equal(captured['Sec-Fetch-Dest'], 'empty');
  assert.equal(captured.Referer, 'https://mooc1.chaoxing.com/');
  assert.match(String(captured.Accept), /application\/json/);
});

test('Android 资产中的环境伪装脚本与后端脚本一致且可解析', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '..', '..', '..');
  const asset = fs.readFileSync(path.join(root, 'android/app/src/main/assets/study-browser-fingerprint.js'), 'utf8');
  assert.equal(asset, BROWSER_FINGERPRINT_SCRIPT);
  assert.doesNotThrow(() => new Function(BROWSER_FINGERPRINT_SCRIPT));
  assert.match(BROWSER_FINGERPRINT_SCRIPT, /Win32/);
  assert.match(BROWSER_FINGERPRINT_SCRIPT, /webdriver', false/);
  assert.match(BROWSER_FINGERPRINT_SCRIPT, /UHD Graphics 630/);
});

test('通用验证类型识别：验证码、滑块、人脸', () => {
  const captcha = parseVerificationError(202, JSON.stringify({ error: 'invalid_verify', error_description: '请输入验证码', verify_path: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1' }), 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata');
  assert.equal(captcha?.kind, 'captcha');
  const slider = parseVerificationError(403, JSON.stringify({ error: 'slider_verify', error_description: '请拖动滑块完成验证', verify_path: 'https://mooc1-api.chaoxing.com/sliderVerify' }), 'https://mooc1-api.chaoxing.com/sliderVerify');
  assert.equal(slider?.kind, 'slider');
  const face = parseVerificationError(202, JSON.stringify({ error: 'face_verify', error_description: '请完成人脸核验', verify_path: 'https://mooc1-api.chaoxing.com/faceVerify' }), 'https://mooc1-api.chaoxing.com/faceVerify');
  assert.equal(face?.kind, 'face');
});
