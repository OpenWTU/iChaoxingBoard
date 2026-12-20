import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAutomationConcurrency, getVideoConcurrency, noteRateLimit, ratePauseRemainingMs, resetRateControlForTests,
} from '../services/rateControl.ts';
import { Semaphore } from '../services/videoScheduler.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function saveEnv(): () => void {
  const keys = ['STUDY_AUTOMATION_CONCURRENCY', 'STUDY_VIDEO_CONCURRENCY', 'STUDY_RATE_PAUSE_MS', 'STUDY_RATE_RECOVER_MS'];
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  return () => {
    for (const k of keys) {
      const v = prev.get(k);
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    resetRateControlForTests();
  };
}

test('rateControl：桌面与 Android 使用一致的默认并发（自动化 4、视频 4）', () => {
  const restore = saveEnv();
  try {
    delete process.env.STUDY_AUTOMATION_CONCURRENCY;
    delete process.env.STUDY_VIDEO_CONCURRENCY;
    resetRateControlForTests();
    assert.equal(getAutomationConcurrency(), 4);
    assert.equal(getVideoConcurrency(), 4);
  } finally { restore(); }
});

test('rateControl：环境变量可覆盖并发上限', () => {
  const restore = saveEnv();
  try {
    process.env.STUDY_AUTOMATION_CONCURRENCY = '3';
    process.env.STUDY_VIDEO_CONCURRENCY = '6';
    resetRateControlForTests();
    assert.equal(getAutomationConcurrency(), 3);
    assert.equal(getVideoConcurrency(), 6);
  } finally { restore(); }
});

test('rateControl：遇到限流自动减半、暂停请求，冷却后逐步恢复', async () => {
  const restore = saveEnv();
  try {
    delete process.env.STUDY_AUTOMATION_CONCURRENCY;
    delete process.env.STUDY_VIDEO_CONCURRENCY;
    process.env.STUDY_RATE_PAUSE_MS = '1000';
    process.env.STUDY_RATE_RECOVER_MS = '500';
    resetRateControlForTests();
    assert.equal(getAutomationConcurrency(), 4);
    noteRateLimit('测试限流');
    assert.equal(getAutomationConcurrency(), 2);
    assert.equal(getVideoConcurrency(), 2);
    assert.ok(ratePauseRemainingMs() > 0);
    // 同一批并发请求的重复限流信号只降档一次
    noteRateLimit('测试限流-重复');
    assert.equal(getAutomationConcurrency(), 2);
    await sleep(1150);
    assert.equal(ratePauseRemainingMs(), 0);
    assert.equal(getAutomationConcurrency(), 3);
    assert.equal(getVideoConcurrency(), 3);
    await sleep(550);
    assert.equal(getAutomationConcurrency(), 4);
    assert.equal(getVideoConcurrency(), 4);
  } finally { restore(); }
});

test('Semaphore：上限调大后可立即接收等待任务', async () => {
  let limit = 2;
  const sem = new Semaphore(() => limit);
  await sem.acquire();
  await sem.acquire();
  let admitted = false;
  const pending = sem.acquire().then(() => { admitted = true; });
  await sleep(30);
  assert.equal(admitted, false);
  limit = 3;
  sem.notify();
  await pending;
  assert.equal(admitted, true);
  sem.release();
  sem.release();
  sem.release();
});
