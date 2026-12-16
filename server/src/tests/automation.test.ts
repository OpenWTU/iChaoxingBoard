import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-auto-test-'));
const { parseQuizQuestions, parseHomeworkPage, normalizeObjectiveAnswer } = await import('../services/automation.ts');

test('测验解析：新版 TiMu.singleQuesId 的题型与选项', () => {
  const html = `<form method="post">
    <input type="hidden" name="courseId" value="265" />
    <div class="TiMu newTiMu ans-cc singleQuesId" data="q1">
      <div class="Zy_TItle"><i>1</i><span class="newZy_TItle">【单选题】</span>程序入口是？</div>
      <ul><li>A、init()</li><li>B、main()</li><li>C、start()</li></ul>
    </div>
    <div class="TiMu newTiMu ans-cc singleQuesId" data="q2">
      <div class="Zy_TItle"><i>2</i><span class="newZy_TItle">【多选题】</span>合法注释有？</div>
      <ul><li>A、//</li><li>B、/* */</li><li>C、#</li></ul>
    </div>
    <div class="TiMu newTiMu ans-cc singleQuesId" data="q3">
      <div class="Zy_TItle"><i>3</i><span class="newZy_TItle">【判断题】</span>数组下标从 0 开始。</div>
    </div>
  </form>`;
  const parsed = parseQuizQuestions(html);
  assert.equal(parsed.questions.length, 3);
  assert.equal(parsed.questions[0].type, 'single');
  assert.equal(parsed.questions[1].type, 'multiple');
  assert.equal(parsed.questions[2].type, 'judgement');
  assert.match(parsed.questions[0].options[1], /main/);
  assert.equal(parsed.form.courseId, '265');
  assert.equal(parsed.answers.answertypeq1, '0');
  assert.equal(parsed.answers.answerq1, '');
  assert.equal(parsed.form.answerwqbid, 'q1,q2,q3,');
});

test('已提交并展示答案的测验页不重复提交', () => {
  const html = `<form><div class="TiMu singleQuesId" data="q1"><div class="newAnswerBx"><div class="myAnswerBx"><div class="answerCon">C</div></div><div class="correctAnswerBx"><div class="answerCon">C</div></div></div></div></form>`;
  assert.throws(() => parseQuizQuestions(html), /已提交/);
});

test('独立逐题作业：解析单选题、存储字段并规范化 AI 字母答案', () => {
  const html = `<form id="submitTest">
    <input id="questionId" name="questionId" value="q1" />
    <input id="index" name="index" value="0" />
    <input id="questionDataType" name="questionDataType" value="0" />
    <input id="courseId" name="courseId" value="c1" />
    <input id="classId" name="classId" value="cl1" />
    <input id="workRelationId" name="workRelationId" value="w1" />
    <input id="workRelationAnswerId" name="workRelationAnswerId" value="a1" />
    <input id="knowledgeid" name="knowledgeid" value="k1" />
    <input id="enc" name="enc" value="e1" />
    <input id="tempSave" name="tempSave" value="true" />
    <span class="spancard"><b>1/14</b></span>
    <div class="ans-cc fontLabel"><div class="timuStyle">重庆谈判，国共双方签署的协定是（ ）</div></div>
    <div class="Answer workTextWrap"><span class="choose check" data="answerq1" orichoice="A">A</span>政府与中共代表会谈纪要</div>
    <div class="Answer workTextWrap"><span class="choose check" data="answerq1" orichoice="B">B</span>国共谈判协定</div>
    <div class="Answer workTextWrap"><span class="choose check" data="answerq1" orichoice="C">C</span>重庆谈判纪要</div>
    <input class="answerInput" id="answerq1" name="answerq1" value="" />
  </form>`;
  const q = parseHomeworkPage(html);
  assert.equal(q.total, 14);
  assert.equal(q.index, 0);
  assert.equal(q.qtype, 'single');
  assert.equal(q.title, '重庆谈判，国共双方签署的协定是（ ）');
  assert.deepEqual(q.options.map((o) => o.letter), ['A', 'B', 'C']);
  assert.equal(q.answerField, 'answerq1');
  assert.equal(q.work.workId, 'w1');
  assert.equal(q.form.courseId, 'c1');
  assert.equal(normalizeObjectiveAnswer('B。', q), 'B');
});

test('独立逐题作业：多选题答案去重排序并过滤不存在选项', () => {
  const html = `<form id="submitTest">
    <input id="questionId" value="q2" /><input id="index" value="1" /><input id="questionDataType" value="1" />
    <input id="courseId" value="c1" /><input id="classId" value="cl1" /><input id="workRelationId" value="w1" />
    <input id="workRelationAnswerId" value="a1" /><input id="knowledgeid" value="k1" /><input id="enc" value="e1" />
    <span class="spancard"><b>2/14</b></span>
    <div class="timuStyle">为争取和平建国提出了哪些口号？</div>
    <div class="Answer workTextWrap"><span class="dxcheck" data="answersq2" orichoice="A">A</span>和平</div>
    <div class="Answer workTextWrap"><span class="dxcheck" data="answersq2" orichoice="B">B</span>进步</div>
    <div class="Answer workTextWrap"><span class="dxcheck" data="answersq2" orichoice="C">C</span>民主</div>
    <div class="Answer workTextWrap"><span class="dxcheck" data="answersq2" orichoice="D">D</span>团结</div>
    <input class="answerInput" id="answersq2" name="answersq2" value="" />
  </form>`;
  const q = parseHomeworkPage(html);
  assert.equal(q.qtype, 'multiple');
  assert.equal(q.answerField, 'answersq2');
  assert.equal(normalizeObjectiveAnswer('C、A、X', q), 'AC');
});

test('测验解析：提取题干和选项图片、忽略小图标并生成图片题标题', () => {
  const html = `<form method="post">
    <div class="TiMu newTiMu ans-cc singleQuesId" data="imgq">
      <div class="Zy_TItle"><img src="//p.ananas.chaoxing.com/star3/origin/stem.png" width="420" /><img src="/icon/arrow.png" width="10" /></div>
      <ul>
        <li>A、<img src="//p.ananas.chaoxing.com/star3/origin/optionA.png" /></li>
        <li>B、文本选项</li>
      </ul>
    </div>
  </form>`;
  const parsed = parseQuizQuestions(html);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].type, 'single');
  assert.equal(parsed.questions[0].title, '第 1 题（图片题）');
  assert.deepEqual(parsed.questions[0].images, [
    'https://p.ananas.chaoxing.com/star3/origin/stem.png',
    'https://p.ananas.chaoxing.com/star3/origin/optionA.png',
  ]);
});

test('独立作业：收集题干与选项图片并跳过尺寸过小的图标', () => {
  const html = `<form id="submitTest">
    <input id="questionId" value="q-img" /><input id="index" value="0" /><input id="questionDataType" value="0" />
    <input id="courseId" value="c1" /><input id="classId" value="cl1" /><input id="workRelationId" value="w1" />
    <input id="workRelationAnswerId" value="a1" /><input id="knowledgeid" value="k1" /><input id="enc" value="e1" />
    <span class="spancard"><b>1/1</b></span>
    <div class="timuStyle">看下图回答：<img src="//p.ananas.chaoxing.com/star3/origin/question.png" width="400" /><img src="//s1.chaoxing.com/favicon.ico" width="12" /></div>
    <div class="Answer workTextWrap"><span class="choose check" data="answerq-img" orichoice="A">A</span><img src="//p.ananas.chaoxing.com/star3/origin/a.png" /></div>
    <div class="Answer workTextWrap"><span class="choose check" data="answerq-img" orichoice="B">B</span>文字选项</div>
    <input class="answerInput" id="answerq-img" name="answerq-img" value="" />
  </form>`;
  const q = parseHomeworkPage(html);
  assert.deepEqual(q.images, [
    'https://p.ananas.chaoxing.com/star3/origin/question.png',
    'https://p.ananas.chaoxing.com/star3/origin/a.png',
  ]);
  assert.equal(q.title, '看下图回答：');
});

test('独立作业：解析判断题并规范化 AI 返回的真假答案', () => {
  const html = `<form id="submitTest">
    <input id="questionId" value="q-judge" /><input id="index" value="16" /><input id="questionDataType" value="3" />
    <input id="courseId" value="c1" /><input id="classId" value="cl1" /><input id="workRelationId" value="w1" />
    <input id="workRelationAnswerId" value="a1" /><input id="knowledgeid" value="k1" /><input id="enc" value="e1" />
    <span class="spancard"><b>17/19</b></span>
    <div class="timuStyle">判断下列结论是否正确。<img src="//p.ananas.chaoxing.com/star3/origin/judge.png" /></div>
    <div class="clearfix Answer"><span data="true" class="check fl" aria-label="A.对">A</span><p>对</p></div>
    <div class="clearfix Answer"><span data="false" class="check fl" aria-label="B.错">B</span><p>错</p></div>
    <input class="answerInput" id="answerq-judge" name="answerq-judge" value="" />
  </form>`;
  const q = parseHomeworkPage(html);
  assert.equal(q.qtype, 'judgement');
  assert.deepEqual(q.options.map((o) => [o.letter, o.value]), [['A', 'true'], ['B', 'false']]);
  assert.equal(q.images.length, 1);
  assert.equal(normalizeObjectiveAnswer('正确', q), 'true');
  assert.equal(normalizeObjectiveAnswer('B', q), 'false');
  assert.equal(normalizeObjectiveAnswer('A、对', q), 'true');
});

test('任务成功后旧的人工/取消记录自动归档，不覆盖当前任务', async () => {
  const { run, get, resolveStaleAutomationJobs } = await import('../db.ts');
  const now = new Date().toISOString();
  const insert = (status: string) => Number(run(
    "INSERT INTO automation_jobs(task_id, kind, title, status, message, log, created_at) VALUES ('test-task','chapter','测试章节',?, '旧状态', '', ?)",
    status, now,
  ).lastInsertRowid);
  const oldManual = insert('manual_required');
  const oldCancelled = insert('cancelled');
  const current = insert('running');

  const changes = resolveStaleAutomationJobs('test-task', current, '已由后续成功任务解决');

  assert.equal(changes, 2);
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', oldManual)?.status, 'superseded');
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', oldCancelled)?.status, 'superseded');
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', current)?.status, 'running');
});

test('同一任务只保留最新一条需要人工记录', async () => {
  const { run, get, resolveOlderManualJobs } = await import('../db.ts');
  const now = new Date().toISOString();
  const insert = () => Number(run(
    "INSERT INTO automation_jobs(task_id, kind, title, status, message, log, created_at) VALUES ('test-task-dup','chapter','重复任务','manual_required','需要人工','',?)",
    now,
  ).lastInsertRowid);
  const older = insert();
  const latest = insert();

  const changes = resolveOlderManualJobs('test-task-dup', latest);

  assert.equal(changes, 1);
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', older)?.status, 'superseded');
  assert.equal(get<any>('SELECT status FROM automation_jobs WHERE id = ?', latest)?.status, 'manual_required');
});
