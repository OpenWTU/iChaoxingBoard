import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-session-validation-'));

const { ChaoxingClient, VerificationRequiredError, parseVerificationError } = await import('../chaoxing/client.ts');
const { vault } = await import('../vault.ts');
const { getChaoxingClient } = await import('../services/session.ts');

function jsonResponse(body: string, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

test('会话校验：真实登录失效返回 false，网络错误向上抛出', async () => {
  const client = new ChaoxingClient({ minIntervalMs: 0, cookies: { _uid: 'u' } });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => jsonResponse('{"channelList":[]}')) as typeof fetch;
    assert.equal(await client.validateSession(), true);

    globalThis.fetch = (async () => jsonResponse('<html>请登录</html>')) as typeof fetch;
    assert.equal(await client.validateSession(), false);

    globalThis.fetch = (async () => new Response(null, {
      status: 302, headers: { location: 'https://passport2.chaoxing.com/login' },
    })) as typeof fetch;
    assert.equal(await client.validateSession(), false);

    globalThis.fetch = (async () => new Response(null, {
      status: 302, headers: { location: 'https://mooc1.chaoxing.com/antispider' },
    })) as typeof fetch;
    await assert.rejects(() => client.validateSession(), /会话校验被重定向/);

    globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;
    await assert.rejects(() => client.validateSession(), /会话校验接口异常/);

    globalThis.fetch = (async () => new Response('forbidden', { status: 403 })) as typeof fetch;
    await assert.rejects(() => client.validateSession(), /会话校验接口异常/);

    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: 'invalid_verify', error_description: '请输入验证码',
      verify_path: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1',
    }), { status: 202 })) as typeof fetch;
    await assert.rejects(() => client.validateSession(), (error: any) => error instanceof VerificationRequiredError && error.verifyUrl.includes('antispiderShowVerify'));

    globalThis.fetch = (async () => new Response('', { status: 202 })) as typeof fetch;
    await assert.rejects(() => client.validateSession(), /会话校验接口异常（HTTP 202）/);

    globalThis.fetch = (async () => { throw new Error('network down'); }) as typeof fetch;
    await assert.rejects(() => client.validateSession(), /请求学习通失败/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('扫码登录没有密码兜底时，瞬时网络错误不会把账号标记为失效', async () => {
  vault.set('chaoxingCookies', { _uid: 'qr-uid', UID: 'qr-uid' });
  vault.delete('chaoxingAccount');
  vault.delete('chaoxingAuthExpired');
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => { throw new Error('network down'); }) as typeof fetch;
    await assert.rejects(() => getChaoxingClient(), /请求学习通失败/);
    assert.equal(Boolean(vault.get('chaoxingAuthExpired', false)), false);

    globalThis.fetch = (async () => jsonResponse('<html>请登录</html>')) as typeof fetch;
    await assert.rejects(() => getChaoxingClient(), /尚未绑定或 Cookie 已过期/);
    assert.equal(Boolean(vault.get('chaoxingAuthExpired', false)), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('课程列表接口的非登录 3xx 不抛 AuthError，避免前端误切登录页', async () => {
  const client = new ChaoxingClient({ minIntervalMs: 0, cookies: { _uid: 'u' } });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(null, {
      status: 302, headers: { location: 'https://mooc1.chaoxing.com/antispider' },
    })) as typeof fetch;
    await assert.rejects(async () => {
      try { await client.fetchCourses(); } catch (error) {
        assert.notEqual((error as Error).name, 'AuthError');
        throw error;
      }
    }, /课程列表接口异常/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('风控 202 不标记登录失效，自动化应得到人工验证提示', async () => {
  vault.set('chaoxingCookies', { _uid: 'qr-uid', UID: 'qr-uid' });
  vault.delete('chaoxingAccount');
  vault.delete('chaoxingAuthExpired');
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: 'invalid_verify', error_description: '请输入验证码',
      verify_path: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1',
    }), { status: 202 })) as typeof fetch;
    await assert.rejects(() => getChaoxingClient(), (error: any) => error instanceof VerificationRequiredError);
    assert.equal(Boolean(vault.get('chaoxingAuthExpired', false)), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('验证码响应解析：202 invalid_verify 提取验证页与图片地址', () => {
  const error = parseVerificationError(202, JSON.stringify({
    error: 'invalid_verify', error_description: '请输入验证码',
    verify_path: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1',
    unlock_form_path: 'https://mooc1-api.chaoxing.com/json/processVerify.ac',
    verify_png_path: 'https://mooc1-api.chaoxing.com/processVerifyPng.ac',
  }), 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata');
  assert.ok(error);
  assert.equal(error?.verifyUrl, 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1');
  assert.equal(error?.unlockUrl, 'https://mooc1-api.chaoxing.com/json/processVerify.ac');
  assert.equal(error?.imageUrl, 'https://mooc1-api.chaoxing.com/processVerifyPng.ac');
  assert.equal(error?.code, 'verification_required');
  assert.equal(parseVerificationError(200, '{"channelList":[]}', 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata'), null);
});
