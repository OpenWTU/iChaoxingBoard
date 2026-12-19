import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-verification-'));

const { run, get } = await import('../db.ts');
const { vault } = await import('../vault.ts');
const { VerificationRequiredError } = await import('../chaoxing/client.ts');
const {
  cancelVerification,
  createVerificationSession,
  getPendingVerification,
  resolveVerification,
  submitVerificationCode,
} = await import('../services/verification.ts');

function makeJob(status: string): number {
  const now = new Date().toISOString();
  return Number(run(
    "INSERT INTO automation_jobs(task_id, kind, title, status, created_at) VALUES (?, ?, ?, ?, ?)",
    'task-v', 'chapter', '测试验证码任务', status, now,
  ).lastInsertRowid);
}

function makeSession(jobId: number) {
  return createVerificationSession(jobId, 'task-v', new VerificationRequiredError('请输入验证码', {
    verifyUrl: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1',
    unlockUrl: 'https://mooc1-api.chaoxing.com/json/processVerify.ac',
    imageUrl: 'https://mooc1-api.chaoxing.com/processVerifyPng.ac',
    status: 202,
  }));
}

function response(body: string, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

test('验证码提交成功：验证会话通过并把等待任务重新入队', async () => {
  vault.set('chaoxingCookies', { _uid: 'u', UID: 'u' });
  const jobId = makeJob('waiting_verification');
  const session = makeSession(jobId);
  assert.equal(getPendingVerification()?.id, session.id);
  assert.equal(getPendingVerification()?.jobTitle, '测试验证码任务');

  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    seen.push(`${init?.method || 'GET'} ${url}`);
    if (url.includes('antispiderShowVerify')) {
      return new Response('<html><form action="/html/processVerify.ac"><input name="ucode"></form></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('processVerify.ac')) {
      assert.equal(init?.method, 'POST');
      assert.match(String(init?.body || ''), /ucode=1234/);
      return response('ok');
    }
    if (url.includes('backclazzdata')) {
      return response('{"channelList":[{"course":{"id":"c1"}}]}');
    }
    return response('not found', 404);
  }) as typeof fetch;
  try {
    const result = await submitVerificationCode(session.id, '1234');
    assert.equal(result.ok, true);
    assert.equal(result.requeuedJobId, jobId);
    assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', jobId)?.status, 'queued');
    assert.equal(get<any>('SELECT status FROM verification_sessions WHERE id = ?', session.id)?.status, 'verified');
    assert.ok(seen.some((line) => line.includes('POST https://mooc1-api.chaoxing.com/html/processVerify.ac')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('验证码错误：会话保持 pending、任务保持等待验证并增加尝试次数', async () => {
  vault.set('chaoxingCookies', { _uid: 'u', UID: 'u' });
  const jobId = makeJob('waiting_verification');
  const session = makeSession(jobId);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('antispiderShowVerify')) {
      return new Response('<html><form action="/html/processVerify.ac"></form></html>', { status: 200 });
    }
    if (url.includes('processVerify.ac')) return response('bad');
    if (url.includes('backclazzdata')) {
      return response(JSON.stringify({ error: 'invalid_verify', error_description: '请输入验证码', verify_path: 'https://mooc1-api.chaoxing.com/antispiderShowVerify.ac?app=1' }), 202);
    }
    return response('not found', 404);
  }) as typeof fetch;
  try {
    const result = await submitVerificationCode(session.id, '0000');
    assert.equal(result.ok, false);
    assert.equal(result.status, 'pending');
    assert.equal(get<any>('SELECT status FROM verification_sessions WHERE id = ?', session.id)?.status, 'pending');
    assert.equal(Number(get<any>('SELECT attempts FROM verification_sessions WHERE id = ?', session.id)?.attempts), 1);
    assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', jobId)?.status, 'waiting_verification');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('取消验证：任务转为需要人工，验证会话取消', async () => {
  const jobId = makeJob('waiting_verification');
  const session = makeSession(jobId);
  const result = cancelVerification(session.id);
  assert.equal(result.ok, true);
  assert.equal(get<any>('SELECT status FROM verification_sessions WHERE id = ?', session.id)?.status, 'cancelled');
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', jobId)?.status, 'manual_required');
});


test('统一验证入口：不传验证码时走页面验证确认，通过后任务续跑', async () => {
  vault.set('chaoxingCookies', { _uid: 'u', UID: 'u' });
  const jobId = makeJob('waiting_verification');
  const session = makeSession(jobId);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('backclazzdata')) return response('{"channelList":[{"course":{"id":"c1"}}]}');
    return response('not found', 404);
  }) as typeof fetch;
  try {
    const result = await resolveVerification(session.id, {});
    assert.equal(result.ok, true);
    assert.equal(result.requeuedJobId, jobId);
    assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', jobId)?.status, 'queued');
    assert.equal(get<any>('SELECT status FROM verification_sessions WHERE id = ?', session.id)?.status, 'verified');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
