import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerToExamValue, examOptionsForAi, examQuestionType,
  parseExamNotes, parseExamQuestionPage,
} from '../services/exam.ts';

test('parseExamNotes 读取考试说明页入口参数', () => {
  const html = `<html><body>
    <input id="answerId" value="170961214" />
    <input id="captchaCheck" value="0" />
    <button id="startBtn" data="/exam-ans/exam/test/reVersionTestStartNew?courseId=1&classId=2&tId=3&openc=xyz&enc=?">开始考试</button>
  </body></html>`;
  const notes = parseExamNotes(html);
  assert.deepEqual(notes, {
    answerId: '170961214',
    jumpTpl: '/exam-ans/exam/test/reVersionTestStartNew?courseId=1&classId=2&tId=3&openc=xyz&enc=?',
    captchaCheck: '0',
    captchaId: '',
  });
  assert.equal(parseExamNotes('<div>考试尚未开始</div>'), null);
});

test('parseExamNotes 识别考试滑块验证码标记', () => {
  const notes = parseExamNotes(`<input id="answerId" value="88" />
    <input id="captchaCheck" value="1" />
    <input id="captchaCaptchaId" value="captcha-1" />
    <a id="startBtn" href="/exam/start?openc=o&enc=?">开始</a>`);
  assert.equal(notes?.captchaCheck, '1');
  assert.equal(notes?.captchaId, 'captcha-1');
  assert.equal(notes?.jumpTpl, '/exam/start?openc=o&enc=?');
});

test('parseExamQuestionPage 提取题面、选项、表单字段与题量', () => {
  const html = `<html><body>
    <div>题量：2</div>
    <form id="submitTest">
      <input name="questionId" value="Q1" />
      <input name="typeQ1" value="0" />
      <input name="typeNameQ1" value="单选题" />
      <input name="remainTime" value="3600" />
      <input name="encLastUpdateTime" value="123" />
      <input name="enc" value="abc" />
      <input name="answerQ1" value="" />
      <h3 class="mark_name">1 + 1 = ?</h3>
      <span data="A" qid="Q1"></span><div class="answer_p">1</div>
      <span data="B" qid="Q1"></span><div class="answer_p">2</div>
    </form>
  </body></html>`;
  const page = parseExamQuestionPage(html, 'https://mooc1.chaoxing.com/exam/start');
  assert.ok(page);
  assert.equal(page.qid, 'Q1');
  assert.equal(page.typeName, '单选题');
  assert.equal(page.stem, '1 + 1 = ?');
  assert.deepEqual(page.options, [{ value: 'A', text: '1' }, { value: 'B', text: '2' }]);
  assert.equal(page.total, 2);
  assert.equal(page.remainTime, '3600');
  assert.equal(page.encLastUpdateTime, '123');
  assert.equal(page.enc, 'abc');
  assert.equal(page.fd.questionId, 'Q1');
  assert.equal(examQuestionType(page), 'single');
  assert.deepEqual(examOptionsForAi(page, 'single'), ['A、1', 'B、2']);
  assert.equal(answerToExamValue(page, 'single', 'B'), 'B');
});

test('判断题与多选题答案映射回学习通选项值', () => {
  const judge = parseExamQuestionPage(`<form id="submitTest">
    <input name="questionId" value="J1" /><input name="typeNameJ1" value="判断题" />
    <h3 class="mark_name">这是一个判断题</h3>
    <span data="true" qid="J1"></span><div class="answer_p">对</div>
    <span data="false" qid="J1"></span><div class="answer_p">错</div>
  </form>`, 'https://mooc1.chaoxing.com/exam/start');
  assert.ok(judge);
  assert.equal(examQuestionType(judge), 'judgement');
  assert.deepEqual(examOptionsForAi(judge, 'judgement'), ['A、对', 'B、错']);
  assert.equal(answerToExamValue(judge, 'judgement', 'true'), 'true');
  assert.equal(answerToExamValue(judge, 'judgement', 'false'), 'false');

  const multiple = parseExamQuestionPage(`<form id="submitTest">
    <input name="questionId" value="M1" /><input name="typeNameM1" value="多选题" />
    <h3 class="mark_name">多选题</h3>
    <span data="A" qid="M1"></span><div class="answer_p">甲</div>
    <span data="B" qid="M1"></span><div class="answer_p">乙</div>
    <span data="C" qid="M1"></span><div class="answer_p">丙</div>
  </form>`, 'https://mooc1.chaoxing.com/exam/start');
  assert.ok(multiple);
  assert.equal(examQuestionType(multiple), 'multiple');
  assert.equal(answerToExamValue(multiple, 'multiple', 'CAB'), 'ABC');
});
