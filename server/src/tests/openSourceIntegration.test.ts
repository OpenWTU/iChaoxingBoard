import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-open-source-'));

test('videoPageRuntime：提取视频弹题和反爬/人脸拦截页', async () => {
  const { extractVideoQuizFromHtml, detectAntispiderPage, hasInteractiveVideoMetadata } = await import('../services/videoPageRuntime.ts');
  const html = `<div class="ans-videoquiz">
    <div class="ans-videoquiz-title">视频中的这道题应该选什么？</div>
    <ul><li class="ans-videoquiz-opt">A. 选项一</li><li class="ans-videoquiz-opt">B. 选项二</li></ul>
  </div>`;
  const quiz = extractVideoQuizFromHtml(html);
  assert.ok(quiz);
  assert.equal(quiz.stem, '视频中的这道题应该选什么？');
  assert.deepEqual(quiz.options, ['A. 选项一', 'B. 选项二']);
  assert.equal(quiz.multiple, false);
  assert.equal(detectAntispiderPage('https://mooc1.chaoxing.com/antispiderShowVerify', '').blocked, true);
  assert.equal(detectAntispiderPage('https://mooc1.chaoxing.com/course', '操作异常，请输入验证码完成安全验证').blocked, true);
  assert.equal(detectAntispiderPage('https://mooc1.chaoxing.com/course', '正常课程页面').blocked, false);
  assert.equal(hasInteractiveVideoMetadata({ initdatawithviewerV2: '{"quiz":[]}' }), true);
  assert.equal(hasInteractiveVideoMetadata({ title: '普通视频', duration: 120 }), false);
});

test('章任务点：保留 job=false、识别电子书和讨论附件', async () => {
  const { parseChapterCards } = await import('../chaoxing/parsers.ts');
  const html = `<script>mArg = {"defaults":{"knowledgeid":"121","cpi":"99","ktoken":"k"},
    "attachments":[
      {"jobid":"doc-off","type":"document","isPassed":false,"job":false,"property":{"title":"非任务附件"}},
      {"jobid":"book-1","type":"insertbook","isPassed":false,"property":{"title":"电子书"},"objectId":"b1","jtoken":"jt"},
      {"jobid":"bbs-1","type":"bbs","isPassed":false,"property":{"title":"讨论"}},
      {"jobid":"work-1","type":"workid","isPassed":true,"property":{"title":"已完成测验"}}
    ]};</script>`;
  const res = parseChapterCards(html);
  assert.equal(res.jobs.length, 3);
  assert.equal(res.jobs[0].job, false);
  assert.equal(res.jobs[1].type, 'book');
  assert.equal(res.jobs[2].type, 'discussion');
  assert.equal(res.jobs.some((j) => j.jobid === 'work-1'), false);
});

test('directVideo：只有明确声明快进才发 isdrag=4，恢复时间保守取小值', async () => {
  const { buildDirectLogUrl, allowsSinglePacket, resolveVideoStartTime } = await import('../services/directVideo.ts');
  const old = process.env.STUDY_VIDEO_SINGLE_PACKET;
  delete process.env.STUDY_VIDEO_SINGLE_PACKET;
  try {
    const course: any = { source_id: 'c', class_id: 'cl', cpi: 'cpi' };
    const job: any = { jobid: 'j', objectid: 'o', type: 'video', raw: {}, otherinfo: '' };
    assert.equal(allowsSinglePacket(job), false);
    assert.equal(allowsSinglePacket(job, { enableFastForward: true }), true);
    assert.equal(allowsSinglePacket({ ...job, raw: { enableFastForward: 1 } }), true);
    const url = new URL(buildDirectLogUrl({ course, job, uid: 'u', dtoken: 'd', playingTime: 100, duration: 100, isdrag: 4 }));
    assert.equal(url.searchParams.get('isdrag'), '4');
    const normal = new URL(buildDirectLogUrl({ course, job, uid: 'u', dtoken: 'd', playingTime: 100, duration: 100 }));
    assert.equal(normal.searchParams.get('isdrag'), '0');
    assert.equal(resolveVideoStartTime(80, 30, 100), 30);
    assert.equal(resolveVideoStartTime(0, 30, 100), 0);
    assert.equal(resolveVideoStartTime(80, 0, 100), 80);
    assert.equal(resolveVideoStartTime(200, 30, 100), 30);
  } finally {
    if (old === undefined) delete process.env.STUDY_VIDEO_SINGLE_PACKET; else process.env.STUDY_VIDEO_SINGLE_PACKET = old;
  }
});

test('答案记忆：只接受确认来源，投票冲突返回空，视频检查点只前进', async () => {
  const { rememberConfirmedAnswer, lookupConfirmedAnswer, forgetAnswerMemory } = await import('../services/answerMemory.ts');
  const { voteAnswers } = await import('../services/ai/answer.ts');
  const { saveVideoCheckpointMs, getVideoCheckpointMs, clearVideoCheckpoint } = await import('../services/videoCheckpoints.ts');
  assert.equal(rememberConfirmedAnswer('测试题干 A', 'single', 'A', 'ai'), false);
  assert.equal(rememberConfirmedAnswer('测试题干 A', 'single', 'A', 'manual'), true);
  assert.equal(lookupConfirmedAnswer('测试题干 A', 'single')?.answer, 'A');
  forgetAnswerMemory('测试题干 A', 'single');
  assert.equal(lookupConfirmedAnswer('测试题干 A', 'single'), null);
  assert.equal(voteAnswers(['A', 'A', 'B']).answer, 'A');
  assert.equal(voteAnswers(['A', 'B', 'C']).answer, '');
  assert.equal(voteAnswers(['true', 'true', 'false', 'true', 'false']).answer, 'true');
  saveVideoCheckpointMs('task-test', 'obj-test', 5000);
  saveVideoCheckpointMs('task-test', 'obj-test', 2000);
  assert.equal(getVideoCheckpointMs('task-test', 'obj-test'), 5000);
  clearVideoCheckpoint('task-test', 'obj-test');
  assert.equal(getVideoCheckpointMs('task-test', 'obj-test'), 0);
});


test('注入脚本语法检查：页面状态/回填/继续/播放盾/frame 总线均可解析', async () => {
  const runtime = await import('../services/videoPageRuntime.ts');
  const sources = [
    runtime.VIDEO_PAGE_STATE_EXPRESSION,
    runtime.VIDEO_QUIZ_CONTINUE_EXPRESSION,
    runtime.VIDEO_PLAYBACK_SHIELD_SCRIPT,
    runtime.buildVideoQuizApplyExpression('AB'),
    runtime.buildVideoTopBusScript('obj'),
    runtime.buildVideoFrameReporterScript('obj'),
  ];
  for (const source of sources) assert.doesNotThrow(() => new Function(source), source.slice(0, 60));
});
