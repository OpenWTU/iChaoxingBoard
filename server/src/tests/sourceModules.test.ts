import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-source-modules-'));

test('课堂签到：位置/二维码/人脸/手势全部标记人工确认，默认不提交', async () => {
  const { buildCheckinPreview, assertManualCheckinConfirmation } = await import('../services/checkin.ts');
  const json = { data: { activeList: [
    { id: '1', nameOne: '位置签到', status: 1, ifOpenAddress: 1 },
    { id: '2', nameOne: '二维码签到', status: 1, qr: 'x' },
    { id: '3', nameOne: '手势签到', status: 1 },
    { id: '4', nameOne: '人脸核验', status: 1 },
  ] } };
  const list = buildCheckinPreview(json);
  assert.deepEqual(list.map((x) => x.kind), ['location', 'qr', 'gesture', 'face']);
  assert.ok(list.every((x) => x.requiresManualConfirmation === true));
  assert.throws(() => assertManualCheckinConfirmation(false, 'location'), /明确确认/);
  assert.doesNotThrow(() => assertManualCheckinConfirmation(true, 'location'));
});

test('考试状态分类：手机 API “未交”必须视为待完成，不得被同步清理隐藏', async () => {
  const { isPendingExam, isCompletedExam } = await import('../services/sync.ts');
  assert.equal(isPendingExam('未交'), true);
  assert.equal(isPendingExam('未提交'), true);
  assert.equal(isPendingExam('考试中'), true);
  assert.equal(isPendingExam(''), true);
  assert.equal(isPendingExam('已完成'), false);
  assert.equal(isPendingExam('已交卷'), false);
  assert.equal(isPendingExam('已批阅'), false);
  assert.equal(isCompletedExam('已交卷'), true);
  assert.equal(isCompletedExam('已交'), true);
  assert.equal(isCompletedExam('待批阅'), true);
  assert.equal(isCompletedExam('未交'), false);
});

test('本地题库：导入导出、选项正文重映射与相似度匹配', async () => {
  const { importQuestionBank, saveQuestionBank, matchQuestionBank, exportQuestionBank, remapChoiceAnswer } = await import('../services/questionBank.ts');
  const items = importQuestionBank({ questions: [
    { type: 'single', stem: '下列哪个是质数？', options: ['4', '7', '9'], answer: 'B', explanation: '7 是质数' },
    { type: 'judgement', stem: '地球是平的。', options: ['对', '错'], answer: 'false' },
    { type: 'single', stem: '', options: ['A'], answer: 'A' },
  ] });
  assert.equal(items.length, 2);
  assert.equal(saveQuestionBank(items), 2);
  assert.equal(exportQuestionBank().length, 2);
  assert.equal(remapChoiceAnswer('B', ['4', '7', '9'], ['7', '4', '9']), 'A');
  const hit = matchQuestionBank('下列哪个是质数', 'single', ['9', '7', '4'], 0.8);
  assert.ok(hit);
  assert.equal(hit.answer, 'B');
  assert.equal(matchQuestionBank('完全不相干的新题目内容', 'single', ['A', 'B']), null);
});

test('整卷预览：提取题面/选项/答案/解析并标记未知题型', async () => {
  const { extractExamPaper } = await import('../services/examPaper.ts');
  const html = `<div class="TiMu" data="q1" data-qtype="0">
    <div class="Zy_TItle"><span class="newZy_TItle">(单选题)</span> 1+1=?</div>
    <ul class="Zy_ulTop"><li>A. 1</li><li>B. 2</li></ul>
    <div class="mark_answer"><span class="colorGreen">B</span><p>解析：2</p></div>
  </div>
  <div class="questionLi" data="q2"><div class="mark_name">奇怪题型</div></div>`;
  const paper = extractExamPaper(html);
  assert.equal(paper.questions.length, 2);
  assert.equal(paper.questions[0].stem, '(单选题) 1+1=?');
  assert.deepEqual(paper.questions[0].options, ['1', '2']);
  assert.equal(paper.questions[0].answer, 'B');
  assert.match(paper.questions[0].explanation || '', /解析/);
  assert.equal(paper.questions[1].unsupported, true);
  assert.equal(paper.unsupportedCount, 1);
});

test('账号租约：同账号互斥、同 owner 可续期、过期可重新获取', async () => {
  const { acquireAccountLease, renewAccountLease, releaseAccountLease, getAccountLease } = await import('../services/accountLeases.ts');
  const { run } = await import('../db.ts');
  assert.equal(acquireAccountLease('acct-a', 'worker-1', 60_000), true);
  assert.equal(acquireAccountLease('acct-a', 'worker-2', 60_000), false);
  assert.equal(acquireAccountLease('acct-a', 'worker-1', 60_000), true);
  assert.equal(renewAccountLease('acct-a', 'worker-2', 60_000), false);
  assert.equal(renewAccountLease('acct-a', 'worker-1', 60_000), true);
  assert.equal(getAccountLease('acct-a')?.ownerId, 'worker-1');
  run('UPDATE account_leases SET expires_at = ? WHERE account_key = ?', Date.now() - 1000, 'acct-a');
  assert.equal(acquireAccountLease('acct-a', 'worker-2', 60_000), true);
  assert.equal(releaseAccountLease('acct-a', 'worker-1'), false);
  assert.equal(releaseAccountLease('acct-a', 'worker-2'), true);
  assert.equal(acquireAccountLease('acct-b', 'worker-1', 60_000), true);
  assert.equal(acquireAccountLease('acct-b', 'worker-2', 60_000), false);
});

test('题型分类扩展：匹配/排序/阅读理解与 cloze', async () => {
  const { classifyQuestionType } = await import('../chaoxing/parsers.ts');
  assert.equal(classifyQuestionType('连线题'), 'matching');
  assert.equal(classifyQuestionType('排序题'), 'ordering');
  assert.equal(classifyQuestionType('阅读理解'), 'reading');
  assert.equal(classifyQuestionType('cloze'), 'cloze');
  assert.equal(classifyQuestionType('完形填空'), 'completion');
});


test('电子书任务：/mooc-ans/job/book 参数来自 job/course/defaults', async () => {
  const { buildBookJobUrl } = await import('../services/automation.ts');
  const url = new URL(buildBookJobUrl(
    { source_id: 'course-1', class_id: 'class-1', cpi: 'cpi-1' } as any,
    { jobid: 'book-9', type: 'book', jobid_placeholder: '', name: '电子书', passed: false, jtoken: 'jt', otherinfo: 'nodeId_k1-rt_1', raw: {} } as any,
    1700000000000,
  ));
  assert.equal(url.pathname, '/mooc-ans/job/book');
  assert.equal(url.searchParams.get('jobid'), 'book-9');
  assert.equal(url.searchParams.get('knowledgeid'), 'k1');
  assert.equal(url.searchParams.get('courseid'), 'course-1');
  assert.equal(url.searchParams.get('clazzid'), 'class-1');
  assert.equal(url.searchParams.get('jtoken'), 'jt');
});
