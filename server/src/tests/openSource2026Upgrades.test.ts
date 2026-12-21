import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STUDY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'study-os-2026-'));

test('CookieJar：按主机隔离 JSESSIONID/route，同时共享核心认证 Cookie', async () => {
  const { CookieJar } = await import('../chaoxing/cookieJar.ts');
  const jar = new CookieJar('UID=10086; uf=token_abc');

  const mkRes = (cookies: string[]) => ({
    headers: { getSetCookie: () => cookies },
  } as unknown as Response);

  jar.addFromResponse(mkRes(['JSESSIONID=api_sess_1; Path=/', 'route=api_route_1; Path=/']), 'https://passport2-api.chaoxing.com/v11/loginregister');
  jar.addFromResponse(mkRes(['JSESSIONID=web_sess_2; Path=/', 'route=web_route_2; Path=/']), 'https://mooc1.chaoxing.com/visit/courses');

  const apiHeader = jar.headerFor('https://passport2-api.chaoxing.com/api/test');
  const webHeader = jar.headerFor('https://mooc1.chaoxing.com/mooc-ans/knowledge/cards');
  const otherHeader = jar.headerFor('https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse');

  assert.match(apiHeader, /UID=10086/);
  assert.match(apiHeader, /JSESSIONID=api_sess_1/);
  assert.doesNotMatch(apiHeader, /web_sess_2/);

  assert.match(webHeader, /UID=10086/);
  assert.match(webHeader, /JSESSIONID=web_sess_2/);
  assert.doesNotMatch(webHeader, /api_sess_1/);

  // 尚未单独下发 JSESSIONID 的主机不会收到其他主机的隔离会话 Cookie
  assert.match(otherHeader, /UID=10086/);
  assert.doesNotMatch(otherHeader, /JSESSIONID=/);
});

test('chapterHandlers：校验任务点完成响应并执行 2026 /mooc-ans/job/* 优先与 404 回退', async () => {
  const { isJobCompletionAccepted, processDocument, processHyperlink } = await import('../services/chapterHandlers.ts');

  assert.equal(isJobCompletionAccepted(200, '{"status":true}').ok, true);
  assert.equal(isJobCompletionAccepted(200, 'false').ok, false);
  assert.equal(isJobCompletionAccepted(200, '{"status":false,"msg":"invalid"}').ok, false);
  assert.equal(isJobCompletionAccepted(200, '{"isPassed":"false"}').ok, false);
  assert.equal(isJobCompletionAccepted(403, 'Forbidden').ok, false);

  const calls: string[] = [];
  const fakeClient: any = {
    async request(url: string) {
      calls.push(url);
      if (url.includes('/mooc-ans/job/document')) {
        return { status: 404, finalUrl: url, text: 'Not Found', headers: new Headers() };
      }
      return { status: 200, finalUrl: url, text: '{"status":true}', headers: new Headers() };
    },
  };
  const course: any = { source_id: 'c1', class_id: 'cl1', cpi: '99' };
  const docJob: any = { type: 'document', jobid: 'j1', otherinfo: 'nodeId_123-cpi_99', jtoken: 'jt1', raw: {} };
  await processDocument(fakeClient, course, docJob);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /\/mooc-ans\/job\/document/);
  assert.match(calls[1], /\/ananas\/job\/document/);

  // hyperlink 任务点直接走 /mooc-ans/job/readv2 成功时不触发旧路径
  calls.length = 0;
  const linkJob: any = { type: 'hyperlink', jobid: 'j2', otherinfo: 'nodeId_456-cpi_99', jtoken: 'jt2', raw: {} };
  await processHyperlink(fakeClient, course, linkJob, {});
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/mooc-ans\/job\/readv2/);
});

test('parsers：识别 hyperlink 任务点并标记 hasMArg 供提前终止卡片探测', async () => {
  const { parseChapterCards } = await import('../chaoxing/parsers.ts');
  const htmlWithLink = `<script>mArg = {"defaults":{"knowledgeid":"10"},"attachments":[
    {"jobid":"hl-1","type":"hyperlink","isPassed":false,"property":{"title":"外部资料链接","module":"inserthyperlink"}}
  ]};</script>`;
  const r1 = parseChapterCards(htmlWithLink);
  assert.equal(r1.hasMArg, true);
  assert.equal(r1.jobs.length, 1);
  assert.equal(r1.jobs[0].type, 'hyperlink');

  const emptyTab = '<html><body><script>mArg = "";</script></body></html>';
  const r2 = parseChapterCards(emptyTab);
  assert.equal(r2.hasMArg, false);
  assert.equal(r2.jobs.length, 0);
});

test('fontDecoder & examPaper：部首规范化、多形态 @font-face 提取与试卷解析', async () => {
  const { normalizeRadicals, extractSecretFontBase64 } = await import('../chaoxing/fontDecoder.ts');
  const { extractExamPaper } = await import('../services/examPaper.ts');
  const { lookupConfirmedAnswer } = await import('../services/answerMemory.ts');

  assert.equal(normalizeRadicals('胸⻣与⻝堂'), '胸骨与食堂');
  const cssHtml = `<style>@font-face{font-family:'font-cxsecret';src:url(data:font/ttf;base64,QUJDRA==) format('truetype');}</style>`;
  assert.equal(extractSecretFontBase64(cssHtml), 'QUJDRA==');

  const examHtml = `<div class="TiMu" data="q-2026">
    <div class="newTestType">单选题</div>
    <div class="mark_name">下列属于胸⻣结构的是？</div>
    <ul class="Zy_ulTop"><li>A. 胸骨柄</li><li>B. 股骨</li></ul>
    <div class="mark_answer"><span class="colorGreen">A</span></div>
  </div>`;
  const parsed = extractExamPaper(examHtml, { rememberPlatformAnswers: true });
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].stem, '下列属于胸骨结构的是？');
  assert.equal(lookupConfirmedAnswer('下列属于胸骨结构的是？', 'single')?.answer, 'A');
});

test('tikuAdapter & questionBank：四级答题级联与抗选项乱序重映射', async () => {
  const { resolveExternalTikuAnswer } = await import('../services/tikuAdapter.ts');
  const { saveQuestionBank, matchQuestionBank, normalizeBankText } = await import('../services/questionBank.ts');
  const { answerQuestionDetailed } = await import('../services/ai/answer.ts');

  assert.equal(normalizeBankText('（ＡＢＣ）胸⻣！'), 'abc胸骨');
  // 选项被打乱时，按选项正文精确重映射到当前页面字母
  assert.equal(resolveExternalTikuAnswer('北京', 'single', ['上海', '北京', '广州']), 'B');
  assert.equal(resolveExternalTikuAnswer(['北京', '广州'], 'multiple', ['上海', '北京', '广州']), 'BC');
  assert.equal(resolveExternalTikuAnswer('正确', 'judgement', ['对', '错']), 'true');

  // 写入本地题库（存选项正文），验证 answerQuestionDetailed 命中 Tier 2 (bank) 而无需调用 AI
  saveQuestionBank([{
    type: 'single',
    stem: '2026级联测试题：中国的首都是哪座城市？',
    options: ['北京', '上海', '深圳'],
    answer: '北京',
    source: 'test',
  }]);
  const hit = matchQuestionBank('2026级联测试题：中国的首都是哪座城市？', 'single', ['上海', '深圳', '北京']);
  assert.ok(hit);
  assert.equal(hit.answer, 'C');

  const detailed = await answerQuestionDetailed({
    id: 'q-bank-1',
    type: 'single',
    title: '2026级联测试题：中国的首都是哪座城市？',
    options: ['上海', '深圳', '北京'],
  });
  assert.equal(detailed.source, 'bank');
  assert.equal(detailed.answer, 'C');
});

test('videoQuiz：自动解码 GBK/GB18030 与 UTF-8 视频弹题 JSON 字节流', async () => {
  const { decodeChaoxingQuizBytes, parseVideoQuizJsonBytes } = await import('../services/videoQuiz.ts');

  // UTF-8 正常解码
  const utf8Buf = Buffer.from(JSON.stringify({ title: '测试弹题' }), 'utf8');
  assert.equal(parseVideoQuizJsonBytes(utf8Buf).title, '测试弹题');

  // GBK 编码的 "测试" (B2 E2 CA D4) 嵌入 JSON
  const gbkBytes = Buffer.concat([
    Buffer.from('{"title":"', 'ascii'),
    Buffer.from([0xB2, 0xE2, 0xCA, 0xD4]),
    Buffer.from('"}', 'ascii'),
  ]);
  assert.equal(decodeChaoxingQuizBytes(gbkBytes), '{"title":"测试"}');
  assert.equal(parseVideoQuizJsonBytes(gbkBytes).title, '测试');
});

test('checkin：按 2026 activeSort 1-9 精确识别签到类型并强制人工确认', async () => {
  const { buildCheckinPreview } = await import('../services/checkin.ts');
  const previews = buildCheckinPreview({
    data: {
      activeList: [
        { id: 1, nameOne: '签到', status: 1, activeType: 2, activeSort: 1 },
        { id: 2, nameOne: '签到', status: 1, activeType: 2, activeSort: 2 },
        { id: 3, nameOne: '签到', status: 1, activeType: 2, activeSort: 3 },
        { id: 4, nameOne: '签到', status: 1, activeType: 2, activeSort: 4 },
        { id: 5, nameOne: '签到', status: 1, activeType: 2, activeSort: 5 },
        { id: 6, nameOne: '签到', status: 1, activeType: 2, activeSort: 7 },
        { id: 7, nameOne: '签到', status: 1, activeType: 2, activeSort: 9 },
      ],
    },
  });
  assert.deepEqual(
    previews.map((p) => p.kind),
    ['plain', 'captcha', 'photo', 'location', 'face', 'qr', 'code'],
  );
  assert.ok(previews.every((p) => p.requiresManualConfirmation === true));
});

test('ai/images：会话级图片 LRU 缓存避免重复下载同一题目图片', async () => {
  const { questionImageToDataUrl, clearQuestionImageCache, questionImageCacheSize } = await import('../services/ai/images.ts');
  clearQuestionImageCache();
  let fetchCount = 0;
  const fakeClient: any = {
    async fetchBinary() {
      fetchCount++;
      return { buffer: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), contentType: 'image/png' };
    },
  };
  const url = 'https://p.ananas.chaoxing.com/star3/origin/test-lru.png';
  const a = await questionImageToDataUrl(fakeClient, url);
  const b = await questionImageToDataUrl(fakeClient, url);
  assert.equal(a, b);
  assert.equal(fetchCount, 1);
  assert.equal(questionImageCacheSize(), 1);
});
