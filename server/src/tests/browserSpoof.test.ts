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
  assert.match(String(captured['User-Agent']), /Windows NT 10\.0.*Chrome\/136/);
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


test('403 风控 HTML（【9010】操作异常）识别为验证', () => {
  const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width"/></head><body><div>【9010】操作异常，请输入图片中的验证码</div><form action="/html/processVerify.ac"><input name="ucode"><img id="ccc" src="/processVerifyPng.ac"></form></body></html>';
  const error = parseVerificationError(403, html, 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/cpi/dt');
  assert.ok(error, 'should detect 403 anti-spider page');
  assert.equal(error?.kind, 'captcha');
  assert.match(error!.verifyUrl, /antispiderShowVerify/);
  // 常见 403 风控页：没有“图片中的验证码”字样时也能识别
  const html2 = '<!doctype html><html><body><p>操作异常，请输入验证码</p><img src="/processVerifyPng.ac"></body></html>';
  assert.ok(parseVerificationError(403, html2, 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/cpi/dt'));
});


test('403 无权限页不误判为验证码；403 HTML 无验证特征也不误判', () => {
  const html = '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1,maximum-scale=1, user-scalable=no" /></head><body><div id="app"></div></body></html>';
  assert.equal(parseVerificationError(403, html, 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/cpi/dt'), null);
  const noPermission = '<!doctype html><html><body><div>403 【9011】很抱歉，您没有权限访问这个页面！code=6</div></body></html>';
  assert.equal(parseVerificationError(403, noPermission, 'https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/cpi/dt'), null);
});
