import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseChapterCards, parseCourseList, parseCoursePoints, parseDeadline, parseExamList,
  parseCurriculum, parseWorkList, mergeTimetable, parseTaskResultFromHtml,
  parseCourseRankingContext, parseCourseRankingResult,
} from '../chaoxing/parsers.ts';

test('parseTaskResultFromHtml 读取已完成作业分数与考试提交时间', () => {
  const work = parseTaskResultFromHtml('<div class="work">100 分 共14题，客观题14道，主观题0道 查看详情 重做</div>');
  assert.equal(work.score, 100);
  assert.equal(work.completedAt, null);
  assert.equal(parseTaskResultFromHtml('<div>作业报告 100 分 一. 单选题 1 2 查看详情</div>').score, 100);
  const exam = parseTaskResultFromHtml('<div>交卷成功 本次成绩 100 分 最终成绩 100 分 姓名：测试 提交时间：2026-10-09 17:37 考试用时：25分钟</div>');
  assert.equal(exam.score, 100);
  assert.equal(exam.completedAt, new Date('2026-10-09T17:37:00+08:00').toISOString());
});

test('课程排名上下文与我的排名明细解析', () => {
  const statPage = `<html><body><div>学生总人数(131)</div>
    <form id="knowledgeform" action="/mooc-ans/moocAnalysis/progressStatisticData" method="get">
      <input name="courseId" value="267801386" /><input name="classId" value="156526007" />
      <input name="cpi" value="563590342" /><input name="openc" value="token" />
    </form></body></html>`;
  const ctx = parseCourseRankingContext(statPage, 'https://mooc1.chaoxing.com/mooc-ans/moocAnalysis/statistics-std?x=1');
  assert.ok(ctx);
  assert.equal(ctx.totalStudents, 131);
  assert.equal(ctx.action, 'https://mooc1.chaoxing.com/mooc-ans/moocAnalysis/progressStatisticData');
  assert.equal(ctx.params.courseId, '267801386');
  const rankingHtml = `<input id="myinfo" value=" 我的排名：1名&nbsp;&nbsp;任务完成数：77/77&nbsp;&nbsp;讨论数：17&nbsp;&nbsp;章节学习次数：9&nbsp;&nbsp;学习天数：3 " />`;
  const ranking = parseCourseRankingResult(rankingHtml, ctx.totalStudents);
  assert.deepEqual(ranking, { rank: 1, total: 131, taskDone: 77, taskTotal: 77, discussions: 17, visits: 9, studyDays: 3 });
});

test('parseDeadline 优先取截止关键字附近的时间', () => {
  const iso = parseDeadline('发布时间：2026-12-10 08:00 截止时间：2026-12-20 23:59');
  assert.equal(iso, new Date('2026-12-20T23:59:00+08:00').toISOString());
});

test('parseDeadline 支持没有年份的月日格式并推断年份', () => {
  const iso = parseDeadline('作业 开始时间：12-11 13:03 截止时间：12-20 13:03', new Date('2026-12-16T10:00:00+08:00'));
  assert.equal(iso, new Date('2026-12-20T13:03:00+08:00').toISOString());
  const nextYear = parseDeadline('截止时间：01-05 09:00', new Date('2026-12-16T10:00:00+08:00'));
  assert.equal(nextYear, new Date('2027-01-05T09:00:00+08:00').toISOString());
});

test('parseCourseList 从 channelList 取课程与班级', () => {
  const courses = parseCourseList({
    channelList: [{
      content: { id: 155, cpi: 999, course: { data: [{ id: 265, name: '军事理论', teacherfactor: '张老师' }] } },
    }],
  });
  assert.equal(courses.length, 1);
  assert.deepEqual({ ...courses[0], coverUrl: undefined }, {
    courseId: '265', classId: '155', name: '军事理论', teacher: '张老师', cpi: '999', enc: '', coverUrl: undefined,
  });
});

test('parseCoursePoints 识别未完成、已完成与锁定章节', () => {
  const html = `
    <div class="chapter_unit"><ul>
      <li><div id="cur101"><a class="clicktitle">1.1 第一节</a><input class="knowledgeJobCount" value="2"><span class="bntHoverTips">2个待完成任务点</span></div></li>
      <li><div id="cur102"><a class="clicktitle">1.2 第二节</a><span class="bntHoverTips">已完成</span></div></li>
      <li><div id="cur103"><a class="clicktitle">1.3 第三节</a><span class="bntHoverTips">需解锁</span></div></li>
    </ul></div>`;
  const points = parseCoursePoints(html);
  assert.equal(points.length, 3);
  assert.equal(points[0].id, '101');
  assert.equal(points[0].jobCount, 2);
  assert.equal(points[0].completed, false);
  assert.equal(points[1].completed, true);
  assert.equal(points[2].locked, true);
});

test('parseChapterCards 跳过空 mArg 赋值，保留未通过任务点', () => {
  const html = `<script>mArg = "";</script><script>mArg = {"defaults":{"knowledgeid":"121","cpi":"99","ktoken":"k"},
    "attachments":[
      {"jobid":"work-1","type":"workid","isPassed":false,"property":{"title":"自测"},"enc":"e"},
      {"jobid":"doc-2","type":"document","isPassed":true,"property":{"title":"已完成文档"}},
      {"jobid":"doc-3","type":"document","isPassed":false,"property":{"title":"待读文档"},"objectId":"o","jtoken":"j"}
    ]};</script>`;
  const res = parseChapterCards(html);
  assert.equal(res.notOpen, false);
  assert.equal(res.jobs.length, 2);
  assert.deepEqual(res.jobs.map((j) => j.type), ['work', 'document']);
  assert.equal(res.defaults.knowledgeid, '121');
});

test('parseWorkList 解析新版作业页的 data 链接与状态', () => {
  const html = `<ul><li onclick="goTask(this);" data="/work/stu-work?workId=12345&courseId=9&classId=8">
    <div role="option"><p>实践作业</p><span class="status">未提交</span><span>《心理健康》</span></div></li></ul>`;
  const list = parseWorkList(html);
  assert.equal(list.length, 1);
  assert.equal(list[0].sourceId, 'work:12345');
  assert.equal(list[0].title, '实践作业');
  assert.equal(list[0].status, '未提交');
  assert.equal(list[0].kind, 'homework');
});

test('parseExamList 解析考试任务与状态', () => {
  const html = `<ul class="ks_list"><li onclick="goTask(this);" data="/exam-ans/exam/phone/task-exam?taskrefId=777&courseId=9&classId=8">
    <dl class="ks_text"><dt>戏剧鉴赏</dt></dl><span class="ks_state">未开始</span></li></ul>`;
  const list = parseExamList(html);
  assert.equal(list.length, 1);
  assert.equal(list[0].sourceId, 'exam:777');
  assert.equal(list[0].title, '戏剧鉴赏');
  assert.equal(list[0].kind, 'exam');
});

test('parseCurriculum 计算节次时间、周次并合并多周', () => {
  const json = { data: { curriculum: {
    maxWeek: 4, currentWeek: 2, lessonTimeConfigArray: ['08:00-08:45', '08:55-09:40', '09:50-10:35', '10:45-11:30'],
  }, lessonArray: [{
    name: '高等数学', teacherName: '李老师', location: 'A101', dayOfWeek: 1,
    beginNumber: 1, length: 2, weeks: 2, lessonId: 'l1', extend: { campus: '主校区' },
  }] } };
  const parsed = parseCurriculum(json, 2);
  assert.equal(parsed.lessons.length, 1);
  assert.equal(parsed.lessons[0].startTime, '08:00');
  assert.equal(parsed.lessons[0].endTime, '09:40');
  const merged = mergeTimetable([...parsed.lessons, { ...parsed.lessons[0], weeks: [1] }, { ...parsed.lessons[0], weeks: [3] }]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].weeks, [1, 2, 3]);
});
