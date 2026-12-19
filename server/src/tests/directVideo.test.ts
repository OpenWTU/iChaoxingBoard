import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDirectLogUrl, playVideoDirect, resolveVideoRtCandidates } from '../services/directVideo.ts';
import { mapLimit, mapVideoLimit, getAutomationConcurrency } from '../services/videoScheduler.ts';
import { buildVideoEnc } from '../services/videoProgress.ts';

const course: any = { id: 'c1', source_id: 'course-1', class_id: 'class-1', cpi: 'cpi-1', name: '演示课程' };

function job(extra: Record<string, any> = {}): any {
  return {
    type: 'video', jobid: 'job-1', name: '第 1 节', passed: false, objectid: 'obj-1',
    otherinfo: 'nodeId_123-rt_1', raw: { property: { name: '第 1 节' } }, ...extra,
  };
}

test('directVideo：完整上报参数与 rt 推断', () => {
  const j = job({
    otherinfo: 'nodeId_123-rt_d',
    raw: { rt: undefined, videoFaceCaptureEnc: 'face-1', attDuration: 120, attDurationEnc: 'att-enc' },
  });
  assert.deepEqual(resolveVideoRtCandidates(j), ['0.9', '1']);
  const url = new URL(buildDirectLogUrl({
    course, job: j, uid: 'user-1', dtoken: 'dt-1', playingTime: 45, duration: 1000, rt: '1', now: 1700000000000,
  }));
  assert.equal(url.pathname, '/mooc-ans/multimedia/log/a/cpi-1/dt-1');
  assert.equal(url.searchParams.get('courseId'), 'course-1');
  assert.equal(url.searchParams.get('otherInfo'), 'nodeId_123-rt_d');
  assert.equal(url.searchParams.get('rt'), '1');
  assert.equal(url.searchParams.get('videoFaceCaptureEnc'), 'face-1');
  assert.equal(url.searchParams.get('attDuration'), '120');
  assert.equal(url.searchParams.get('attDurationEnc'), 'att-enc');
  assert.equal(url.searchParams.get('enc'), buildVideoEnc({
    clazzId: 'class-1', uid: 'user-1', jobid: 'job-1', objectId: 'obj-1', playingTime: 45, duration: 1000,
  }));
  assert.deepEqual(resolveVideoRtCandidates({ ...j, raw: { rt: 0.9 }, otherinfo: '' }), ['0.9']);
});

test('directVideo：状态接口与完整进度上报通过', async () => {
  const prev = process.env.STUDY_VIDEO_REPORT_INTERVAL_MS;
  process.env.STUDY_VIDEO_REPORT_INTERVAL_MS = '250';
  const requests: string[] = [];
  const fakeClient: any = {
    jar: { get: (name: string) => (name === 'fid' ? 'fid-1' : undefined) },
    uid: 'user-1',
    request: async (url: string) => {
      requests.push(url);
      if (url.includes('/ananas/status/')) return { status: 200, text: JSON.stringify({ status: 'success', duration: 60, dtoken: 'dt-1' }) };
      return { status: 200, text: JSON.stringify({ isPassed: true }) };
    },
  };
  try {
    const result = await playVideoDirect({ client: fakeClient, course, job: job(), speed: 1, reportMinSeconds: 0, reportMaxSeconds: 0, tickMs: 100 });
    assert.equal(result.passed, true);
    assert.equal(result.duration, 60);
    assert.ok(requests.some((url) => url.includes('/multimedia/log/a/cpi-1/dt-1')));
  } finally {
    if (prev === undefined) delete process.env.STUDY_VIDEO_REPORT_INTERVAL_MS; else process.env.STUDY_VIDEO_REPORT_INTERVAL_MS = prev;
  }
});

test('directVideo：403 后切换 rt 并刷新 status 重试', async () => {
  const prev = process.env.STUDY_VIDEO_REPORT_INTERVAL_MS;
  process.env.STUDY_VIDEO_REPORT_INTERVAL_MS = '250';
  let logCalls = 0;
  let statusCalls = 0;
  const fakeClient: any = {
    jar: { get: () => 'fid-1' }, uid: 'user-1',
    request: async (url: string) => {
      if (url.includes('/ananas/status/')) {
        statusCalls++;
        return { status: 200, text: JSON.stringify({ status: 'success', duration: 60, dtoken: `dt-${statusCalls}` }) };
      }
      logCalls++;
      if (logCalls === 1) return { status: 403, text: 'forbidden' };
      return { status: 200, text: JSON.stringify({ isPassed: true }) };
    },
  };
  try {
    const result = await playVideoDirect({ client: fakeClient, course, job: job({ otherinfo: 'nodeId_123-rt_1' }), speed: 1, reportMinSeconds: 0, reportMaxSeconds: 0, tickMs: 100 });
    assert.equal(result.passed, true);
    assert.ok(logCalls >= 2);
    assert.ok(statusCalls >= 2);
  } finally {
    if (prev === undefined) delete process.env.STUDY_VIDEO_REPORT_INTERVAL_MS; else process.env.STUDY_VIDEO_REPORT_INTERVAL_MS = prev;
  }
});

test('videoScheduler：mapLimit 保持顺序并将并发限制在上限', async () => {
  let running = 0;
  let maxRunning = 0;
  const result = await mapLimit([0, 1, 2, 3, 4, 5], 2, async (item) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((resolve) => setTimeout(resolve, 10));
    running--;
    return item * 2;
  });
  assert.deepEqual(result, [0, 2, 4, 6, 8, 10]);
  assert.equal(maxRunning, 2);
});


test('取消信号：direct 与浏览器入口在已取消时立即结束', async () => {
  const { playVideoInBrowser } = await import('../services/browserVideo.ts');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => playVideoDirect({
    client: {} as any, course, job: job(), signal: controller.signal,
  }), /已取消/);
  const browser = await playVideoInBrowser({
    cookies: {}, course: { sourceId: 'c', classId: 'cl', cpi: '' }, knowledgeId: 'k', objectId: 'o', signal: controller.signal,
  });
  assert.equal(browser.cancelled, true);
  assert.equal(browser.passed, false);
});

test('并发调度：mapVideoLimit 受全局信号量限制，automation 默认并发可配置', async () => {
  const prev = process.env.STUDY_VIDEO_CONCURRENCY;
  process.env.STUDY_VIDEO_CONCURRENCY = '1';
  let running = 0;
  let maxRunning = 0;
  try {
    await mapVideoLimit([1, 2, 3], async (item) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return item;
    });
    assert.equal(maxRunning, 1);
  } finally {
    if (prev === undefined) delete process.env.STUDY_VIDEO_CONCURRENCY; else process.env.STUDY_VIDEO_CONCURRENCY = prev;
  }
  const prevAuto = process.env.STUDY_AUTOMATION_CONCURRENCY;
  process.env.STUDY_AUTOMATION_CONCURRENCY = '4';
  try { assert.equal(getAutomationConcurrency(), 4); } finally {
    if (prevAuto === undefined) delete process.env.STUDY_AUTOMATION_CONCURRENCY; else process.env.STUDY_AUTOMATION_CONCURRENCY = prevAuto;
  }
});


test('directVideo：持续 403 时在当前重试周期内结束并标记 forbidden', async () => {
  let logCalls = 0;
  const fakeClient: any = {
    jar: { get: () => 'fid-1' }, uid: 'user-1',
    request: async (url: string) => {
      if (url.includes('/ananas/status/')) return { status: 200, text: JSON.stringify({ status: 'success', duration: 60, dtoken: 'dt-1' }) };
      logCalls++;
      return { status: 403, text: '<html>forbidden</html>' };
    },
  };
  const result = await playVideoDirect({ client: fakeClient, course, job: job({ otherinfo: 'nodeId_123-rt_1' }), speed: 1, reportMinSeconds: 0, reportMaxSeconds: 0, tickMs: 100 });
  assert.equal(result.passed, false);
  assert.equal(result.forbidden, true);
  assert.equal(logCalls, 3); // 1 次原始 + 2 次重试，不再进入下一轮播放
});


test('directVideo：起点 isdrag=3，之后连续上报 isdrag=0；服务端进度 0 时不从本地检查点起跳', async () => {
  const seen: URL[] = [];
  const fakeClient: any = {
    jar: { get: () => '' }, uid: 'user-1',
    request: async (url: string) => {
      if (url.includes('/ananas/status/')) return { status: 200, text: JSON.stringify({ status: 'success', duration: 2, dtoken: 'dt-1' }) };
      seen.push(new URL(url));
      return { status: 200, text: JSON.stringify({ isPassed: false }) };
    },
  };
  const result = await playVideoDirect({
    client: fakeClient, course, job: job({ raw: {}, otherinfo: 'nodeId_123-rt_1', playTime: 0 }),
    speed: 4, reportMinSeconds: 0, reportMaxSeconds: 0, tickMs: 50, maxForbiddenRetries: 0,
  });
  assert.equal(result.passed, false);
  assert.ok(seen.length >= 2, 'should send initial and at least one progress report');
  assert.equal(seen[0].searchParams.get('playingTime'), '0');
  assert.equal(seen[0].searchParams.get('isdrag'), '3');
  assert.ok(seen.slice(1).every((u) => u.searchParams.get('isdrag') === '0'));
});
