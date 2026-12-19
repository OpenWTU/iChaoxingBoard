import test from 'node:test';
import assert from 'node:assert/strict';
import {
  finishAndroidVideo,
  getAndroidVideoConfig,
  isAndroidShell,
  listPendingAndroidVideo,
  playVideoOnAndroid,
  resetAndroidVideoRequestsForTest,
  updateAndroidVideoProgress,
} from '../services/androidVideo.ts';

test('安卓挂课桥：请求下发、进度回传与结果回传', async () => {
  resetAndroidVideoRequestsForTest();
  const progress: number[] = [];
  const logs: string[] = [];
  const promise = playVideoOnAndroid({
    cookies: { _uid: '42', fid: 'f1' },
    course: { sourceId: 'c1', classId: 'cl1', cpi: 'cpi1' },
    knowledgeId: 'k1',
    objectId: 'o1',
    title: '2.1 测试章节',
    speed: 2,
    onProgress: (percent) => progress.push(Math.round(percent)),
    onLog: (line) => logs.push(line),
  });

  const pending = listPendingAndroidVideo();
  assert.ok(pending);
  assert.equal(pending.objectId, 'o1');
  assert.equal(pending.claimed, false);

  const config = getAndroidVideoConfig(pending.id);
  assert.ok(config);
  assert.equal(config.knowledgeId, 'k1');
  assert.equal(config.speed, 2);
  assert.deepEqual(config.cookies, { _uid: '42', fid: 'f1' });
  // 多槽位领取：已领取且租约未过期的请求不能再发给另一个 worker。
  assert.equal(listPendingAndroidVideo(), null);

  assert.equal(updateAndroidVideoProgress(pending.id, { percent: 25.4, currentTime: 30, duration: 120 }), true);
  assert.equal(updateAndroidVideoProgress(pending.id, { percent: 91.2, currentTime: 700, duration: 777 }), true);
  assert.equal(updateAndroidVideoProgress(pending.id, { log: '视频播放停顿（缓冲卡住），正在自动尝试恢复' }), true);
  assert.deepEqual(progress, [25, 91]);
  assert.ok(logs.includes('视频播放停顿（缓冲卡住），正在自动尝试恢复'));

  assert.equal(finishAndroidVideo(pending.id, { passed: true, playedTo: 712, duration: 777, message: '通过' }), true);
  const result = await promise;
  assert.equal(result.passed, true);
  assert.equal(result.playedTo, 712);
  assert.equal(result.duration, 777);
  assert.equal(listPendingAndroidVideo(), null);
  assert.equal(getAndroidVideoConfig(pending.id), null);
  assert.equal(finishAndroidVideo(pending.id, { passed: true }), false);
  assert.ok(logs.length >= 1);
});

test('安卓挂课桥：取消/失败结果与平台判定', async () => {
  resetAndroidVideoRequestsForTest();
  const promise = playVideoOnAndroid({
    cookies: {},
    course: { sourceId: 'c1', classId: 'cl1', cpi: '' },
    knowledgeId: 'k2',
    objectId: 'o2',
  });
  const pending = listPendingAndroidVideo();
  assert.ok(pending);
  assert.equal(finishAndroidVideo(pending.id, { passed: false, cancelled: true, message: '用户已取消挂课' }), true);
  const result = await promise;
  assert.equal(result.passed, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.message, '用户已取消挂课');

  const previous = process.env.STUDY_ANDROID_SHELL;
  try {
    delete process.env.STUDY_ANDROID_SHELL;
    assert.equal(isAndroidShell(), process.platform === 'android');
    process.env.STUDY_ANDROID_SHELL = '1';
    assert.equal(isAndroidShell(), true);
  } finally {
    if (previous === undefined) delete process.env.STUDY_ANDROID_SHELL;
    else process.env.STUDY_ANDROID_SHELL = previous;
  }
});


test('安卓挂课桥：取消请求会解除 Promise 并可联动 job', async () => {
  resetAndroidVideoRequestsForTest();
  const { cancelAndroidVideo, cancelAndroidVideosForJob } = await import('../services/androidVideo.ts');
  const p1 = playVideoOnAndroid({
    cookies: {}, course: { sourceId: 'c', classId: 'cl', cpi: '' }, knowledgeId: 'k', objectId: 'o1', jobId: 77,
  });
  const p2 = playVideoOnAndroid({
    cookies: {}, course: { sourceId: 'c', classId: 'cl', cpi: '' }, knowledgeId: 'k', objectId: 'o2', jobId: 77,
  });
  // 两个请求都进入同一个 job 的取消范围
  assert.equal(cancelAndroidVideosForJob(77, '测试取消'), 2);
  const r1 = await p1;
  const r2 = await p2;
  assert.equal(r1.cancelled, true);
  assert.equal(r2.cancelled, true);
  assert.equal(r1.passed, false);
  assert.equal(cancelAndroidVideo('missing'), false);
});


test('安卓挂课桥：AbortSignal 取消会立即解除等待', async () => {
  resetAndroidVideoRequestsForTest();
  const controller = new AbortController();
  const promise = playVideoOnAndroid({
    cookies: {}, course: { sourceId: 'c', classId: 'cl', cpi: '' }, knowledgeId: 'k', objectId: 'o',
    signal: controller.signal,
  });
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.passed, false);
});


test('安卓挂课桥：验证页结果透传 verifyUrl 供上层弹窗', async () => {
  resetAndroidVideoRequestsForTest();
  const promise = playVideoOnAndroid({
    cookies: {},
    course: { sourceId: 'c1', classId: 'cl1', cpi: '' },
    knowledgeId: 'k3',
    objectId: 'o3',
  });
  const pending = listPendingAndroidVideo();
  assert.ok(pending);
  assert.equal(finishAndroidVideo(pending.id, {
    passed: false,
    message: '学习通要求完成安全验证',
    verification: { verifyUrl: 'https://mooc1.chaoxing.com/antispiderShowVerify.ac?app=1', message: '需要验证码' },
  }), true);
  const result = await promise;
  assert.equal(result.passed, false);
  assert.ok(result.verification);
  assert.equal(result.verification?.verifyUrl, 'https://mooc1.chaoxing.com/antispiderShowVerify.ac?app=1');
  assert.equal(result.verification?.kind, undefined);
});
