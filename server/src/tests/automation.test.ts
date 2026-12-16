import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-auto-test-'));
const { parseQuizQuestions } = await import('../services/automation.ts');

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
