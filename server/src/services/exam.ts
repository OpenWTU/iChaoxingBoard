import * as cheerio from 'cheerio';
import { get } from '../db.ts';
import type { CourseRow, TaskRow } from '../types.ts';
import type { ChaoxingClient } from '../chaoxing/client.ts';
import { classifyQuestionType, cleanText } from '../chaoxing/parsers.ts';
import { decodeFontText } from '../chaoxing/fontDecoder.ts';
import { extractImageUrls } from '../chaoxing/images.ts';
import { vault } from '../vault.ts';
import { AwaitingSubmit, ManualRequired } from './errors.ts';
import { answerQuestion } from './ai/answer.ts';
import type { AiConfig, AiQuestion, AiQuestionType } from './ai/types.ts';

const EXAM_BASE = 'https://mooc1.chaoxing.com';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ExamQuestionPage {
  pageUrl: string;
  fields: Array<[string, string]>;
  fd: Record<string, string>;
  qid: string;
  qtypeCode: string;
  typeName: string;
  stem: string;
  options: Array<{ value: string; text: string }>;
  images: string[];
  total: number;
  remainTime: string;
  encLastUpdateTime: string;
  enc: string;
}

export interface ExamSession {
  courseId: string;
  classId: string;
  examId: string;
  cpi: string;
  openc: string;
  lu: string;
  rt: string;
  enc: string;
  referer: string;
  enterAt: number;
}

interface ExamNotes {
  answerId: string;
  jumpTpl: string;
  captchaCheck: string;
  captchaId: string;
}

function decodeExamText(html: string, value: string): string {
  const secret = /id=["']cxSecretStyle["']/i.test(html);
  return secret ? decodeFontText(html, value).text : value;
}

export function parseExamNotes(html: string): ExamNotes | null {
  const $ = cheerio.load(html);
  const value = (id: string) => String($(`#${id}`).attr('value') || '');
  const answerId = value('answerId');
  const button = $('#startBtn').first();
  const jumpTpl = String(button.attr('data') || button.attr('href') || '');
  if (!answerId || !jumpTpl) return null;
  return {
    answerId,
    jumpTpl,
    captchaCheck: value('captchaCheck') || '0',
    captchaId: value('captchaCaptchaId') || '',
  };
}

export function parseExamQuestionPage(html: string, pageUrl: string): ExamQuestionPage | null {
  const $ = cheerio.load(html);
  const form = $('form#submitTest').first();
  if (!form.length) return null;
  const fields: Array<[string, string]> = [];
  form.find('input[name]').each((_, element) => {
    const input = $(element);
    fields.push([String(input.attr('name')), String(input.attr('value') || '')]);
  });
  const fd: Record<string, string> = Object.fromEntries(fields);
  const qid = fd.questionId || '';
  if (!qid) return null;

  const stem = decodeExamText(html, cleanText($('h3.mark_name').first().text()));
  const options: Array<{ value: string; text: string }> = [];
  $('span[data][qid]').each((_, element) => {
    const span = $(element);
    const value = String(span.attr('data') || '');
    if (!value) return;
    let option = span.nextAll('div.answer_p').first();
    if (!option.length) option = span.parent().nextAll('div.answer_p').first();
    if (!option.length) option = span.closest('li').find('div.answer_p').first();
    if (!option.length) option = span.parent().find('div.answer_p').first();
    let text = cleanText(option.text());
    if (!text) text = cleanText(span.text());
    options.push({ value, text: decodeExamText(html, text) });
  });
  const totalMatch = html.match(/题量\s*[:：]\s*(\d+)/);
  const total = Number(totalMatch?.[1] || 0);

  return {
    pageUrl,
    fields,
    fd,
    qid,
    qtypeCode: fd[`type${qid}`] || '',
    typeName: fd[`typeName${qid}`] || '',
    stem,
    options,
    images: extractImageUrls($, form),
    total,
    remainTime: fd.remainTime || '',
    encLastUpdateTime: fd.encLastUpdateTime || '',
    enc: fd.enc || '',
  };
}

export function examQuestionType(page: ExamQuestionPage): AiQuestionType {
  const values = page.options.map((option) => option.value.toLowerCase());
  const detected = classifyQuestionType(page.typeName, page.qtypeCode);
  if (detected !== 'unknown') return detected;
  if (values.includes('true') || values.includes('false')) return 'judgement';
  return 'single';
}

export function examOptionsForAi(page: ExamQuestionPage, type: AiQuestionType): string[] {
  if (type === 'completion' || type === 'shortanswer') return [];
  return page.options.map((option, index) => {
    const label = String.fromCharCode(65 + index);
    const fallback = option.value === 'true' ? '对' : option.value === 'false' ? '错' : option.value;
    return `${label}、${option.text || fallback}`;
  });
}

export function answerToExamValue(page: ExamQuestionPage, type: AiQuestionType, answer: string): string {
  if (type === 'judgement') {
    const raw = answer === 'true' ? 'true' : answer === 'false' ? 'false' : answer;
    if (page.options.some((option) => option.value === raw)) return raw;
    const match = page.options.find((option) => option.value.toLowerCase() === raw.toLowerCase());
    if (match) return match.value;
    const byText = raw === 'true'
      ? page.options.find((option) => /^(对|正确|是|√|true)$/i.test(option.text.trim()) || /^(true|对|正确)$/i.test(option.value.trim()))
      : page.options.find((option) => /^(错|错误|否|×|false)$/i.test(option.text.trim()) || /^(false|错|错误)$/i.test(option.value.trim()));
    return byText?.value || raw;
  }
  if (type === 'completion' || type === 'shortanswer') return answer;
  const selected: string[] = [];
  for (const letter of answer.toUpperCase().split('')) {
    const option = page.options[letter.charCodeAt(0) - 65];
    if (option) selected.push(option.value);
  }
  return type === 'multiple' ? selected.sort().join('') : (selected[0] || '');
}

function examCheckUrl(courseId: string, classId: string, examId: string, cpi: string, answerId: string): string {
  return `${EXAM_BASE}/exam-ans/exam/test/examcheck?${new URLSearchParams({
    view: 'json', answerId, examId, classId, courseId, cpi,
    code: '', sdlkey: '', facekey: '', captchavalidate: '', _signcode: '',
  }).toString()}`;
}

async function fetchExamQuestion(client: ChaoxingClient, session: ExamSession, start: number): Promise<ExamQuestionPage | null> {
  const url = `${EXAM_BASE}/exam-ans/exam/test/reVersionTestStartNew?${new URLSearchParams({
    keyboardDisplayRequiresUserAction: '1', getTheNextQuestion: '1', courseId: session.courseId,
    classId: session.classId, tId: session.examId, p: '1', start: String(start),
    remainTimeParam: session.rt, relationAnswerLastUpdateTime: session.lu, enc: session.enc,
    monitorStatus: '0', monitorOp: '-1', examsystem: '0', qbanksystem: '0', qbankbackurl: '',
    cpi: session.cpi, openc: session.openc, newMooc: 'true', webSnapshotMonitor: '0',
  }).toString()}`;
  const res = await client.request(url, { headers: { Referer: session.referer } });
  const page = parseExamQuestionPage(res.text, url);
  if (page) session.referer = url;
  return page;
}

async function saveExamPage(
  client: ChaoxingClient,
  session: ExamSession,
  page: ExamQuestionPage,
  tempSave: boolean,
  answer?: string,
): Promise<{ status: string; message: string; submitted: boolean; raw: any }> {
  const url = `${EXAM_BASE}/exam-ans/exam/test/reVersionSubmitTestNew?${new URLSearchParams({
    classId: page.fd.classId || session.classId,
    courseId: page.fd.courseId || session.courseId,
    testPaperId: page.fd.testPaperId || session.examId,
    testUserRelationId: page.fd.testUserRelationId || '',
    cpi: page.fd.cpi || session.cpi,
    tempSave: tempSave ? 'true' : 'false',
    pos: '',
    version: '1',
  }).toString()}`;
  const body = new URLSearchParams();
  for (const [key, original] of page.fields) {
    let value = original;
    if (key === 'tempSave') value = tempSave ? 'true' : 'false';
    if (answer !== undefined && (key === `answer${page.qid}` || key === `answers${page.qid}`)) value = answer;
    body.append(key, value);
  }
  if (answer !== undefined) {
    const answerKey = page.fields.some(([key]) => key === `answer${page.qid}`) ? `answer${page.qid}` : `answers${page.qid}`;
    if (!page.fields.some(([key]) => key === answerKey)) body.append(answerKey, answer);
  }
  const res = await client.request(url, {
    method: 'POST', body,
    headers: {
      Referer: page.pageUrl, 'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
  });
  let json: any = {};
  try { json = JSON.parse(res.text); } catch { /* handled below */ }
  const status = String(json.status || '');
  const message = String(json.msg || res.text.slice(0, 180));
  if (status === 'success') {
    const parts = String(json.data || '').split('|');
    if (parts.length === 3) {
      session.lu = parts[0];
      session.rt = parts[1];
      session.enc = parts[2];
    }
  }
  const submitted = ['submitted', 'forceSubmitted'].includes(status) || /提交成功/.test(message);
  return { status, message, submitted, raw: json };
}

async function submitExam(client: ChaoxingClient, session: ExamSession, page: ExamQuestionPage, index: number, log: (line: string) => void): Promise<void> {
  let current = page;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await saveExamPage(client, session, current, false);
    if (result.submitted) { log('考试已交卷'); return; }
    if (/10\s*分钟/.test(result.message)) {
      const wait = Math.max(60_000, 605_000 - (Date.now() - session.enterAt));
      log(`服务端限制进入考试 10 分钟内禁止交卷，等待 ${Math.ceil(wait / 1000)} 秒`);
      await sleep(wait);
      const refreshed = await fetchExamQuestion(client, session, Math.max(0, index - 1));
      if (refreshed) current = refreshed;
      continue;
    }
    throw new ManualRequired(`交卷未成功：${result.message || result.status || '未知响应'}`);
  }
  throw new ManualRequired('交卷重试后仍未成功，请在学习通原页面确认');
}

export interface ExamHooks {
  jobId?: number;
  log: (line: string) => void;
  progress: (value: number) => void;
}

/**
 * 考试自动作答：
 * entry -> 解析题面（支持密室字体解密/图片收集）-> 统一 AI 作答 ->
 * 逐题保存 -> 全部题目完成并确认交卷。
 */
export async function processExam(client: ChaoxingClient, task: TaskRow, hooks: ExamHooks): Promise<void> {
  let url: URL;
  try {
    url = new URL(task.url || task.detail_url || '');
  } catch {
    throw new ManualRequired('考试任务链接缺失或格式无效，请在学习通原页面进入');
  }
  const course = task.course_id ? get<CourseRow>('SELECT * FROM courses WHERE id = ?', task.course_id) : undefined;
  const courseId = url.searchParams.get('courseId') || course?.source_id || '';
  const classId = url.searchParams.get('classId') || url.searchParams.get('clazzId') || course?.class_id || '';
  const examId = url.searchParams.get('taskrefId') || url.searchParams.get('examId') || task.source_id.replace(/^exam:/, '');
  const cpi = url.searchParams.get('cpi') || course?.cpi || '';
  if (!courseId || !classId || !examId) throw new ManualRequired('考试任务缺少 courseId / classId / examId 参数');
  const now = Date.now();
  if (task.start_at && new Date(task.start_at).getTime() > now) throw new ManualRequired(`考试尚未开始（开始时间 ${task.start_at}）`);
  if (task.deadline && new Date(task.deadline).getTime() < now) throw new ManualRequired('考试已截止');

  hooks.log('打开考试入口，读取考试说明');
  hooks.progress(4);
  const notesUrl = `${EXAM_BASE}/exam-ans/exam/test/examcode/examnotes?${new URLSearchParams({
    courseId, classId, examId, cpi,
  }).toString()}`;
  const notesRes = await client.request(notesUrl);
  const notes = parseExamNotes(notesRes.text);
  if (!notes) {
    const message = cleanText(notesRes.text).slice(0, 160);
    throw new ManualRequired(`考试入口不可进入：${message || '未找到 startBtn/answerId'}`);
  }
  if (notes.captchaCheck === '1') {
    throw new ManualRequired(`考试入口需要滑块验证码（captchaId=${notes.captchaId}），当前无法自动过验，请在原页面完成验证后重试`);
  }

  const check = await client.request(examCheckUrl(courseId, classId, examId, cpi, notes.answerId), {
    headers: { Referer: notesUrl, 'X-Requested-With': 'XMLHttpRequest' },
  });
  let checkJson: any = {};
  try { checkJson = JSON.parse(check.text); } catch { /* handled below */ }
  if (!checkJson.status || !checkJson.enc) {
    throw new ManualRequired(`考试入口校验失败：${String(checkJson.msg || cleanText(check.text).slice(0, 160) || '未知响应')}`);
  }
  const jumpUrl = new URL(notes.jumpTpl, notesUrl);
  const jumpHost = jumpUrl.hostname.toLowerCase();
  if (jumpUrl.protocol !== 'https:' || (jumpHost !== 'chaoxing.com' && !jumpHost.endsWith('.chaoxing.com'))) {
    throw new ManualRequired('考试跳转地址不在受信任的学习通域名内，已拦截');
  }
  const enc = String(checkJson.enc);
  // 页面里的 enc=? 占位符在实际地址中是查询参数，直接覆盖加密参数。
  jumpUrl.searchParams.set('enc', enc);
  const enterAt = Date.now();
  const firstRes = await client.request(jumpUrl.toString(), { headers: { Referer: notesUrl } });
  const first = parseExamQuestionPage(firstRes.text, jumpUrl.toString());
  if (!first) throw new ManualRequired('考试答题页解析失败：未找到题目表单');
  const session: ExamSession = {
    courseId, classId, examId, cpi, openc: jumpUrl.searchParams.get('openc') || '',
    lu: first.encLastUpdateTime, rt: first.remainTime, enc: first.enc, referer: jumpUrl.toString(), enterAt,
  };
  hooks.log(`考试已进入，共 ${first.total || '?'} 题，剩余 ${first.remainTime || '?'} 秒`);

  const autoSubmit = Boolean(vault.get<AiConfig>('ai', {}).autoSubmit);
  let page: ExamQuestionPage | null = first;
  let index = 0;
  let lastPage: ExamQuestionPage | null = null;
  while (page) {
    if (index > 500) throw new ManualRequired('考试题目数量异常，已停止');
    index++;
    const type = examQuestionType(page);
    const options = examOptionsForAi(page, type);
    const allowedValues = type === 'judgement'
      ? ['true', 'false']
      : type === 'completion' || type === 'shortanswer'
        ? []
        : page.options.map((_, i) => String.fromCharCode(65 + i));
    const aiQuestion: AiQuestion = {
      id: page.qid, traceId: page.qid, index, type,
      title: page.stem || `第 ${index} 题（考试）`,
      options, images: page.images,
    };
    hooks.log(`第 ${index}/${first.total || '?'} 题：${page.stem.slice(0, 60)}`);
    const answer = await answerQuestion(aiQuestion, client, { jobId: hooks.jobId, taskId: task.id, taskTitle: task.title }, allowedValues);
    if (!answer) throw new ManualRequired(`第 ${index} 题 AI 未能给出答案，已停止自动作答`);
    const examAnswer = answerToExamValue(page, type, answer);
    let saved: { status: string; message: string; submitted: boolean } | null = null;
    for (let retry = 0; retry < 3; retry++) {
      const result = await saveExamPage(client, session, page, true, examAnswer);
      saved = result;
      if (result.status === 'success') break;
      if (/时间已用完|已提交/.test(result.message)) throw new ManualRequired(`第 ${index} 题保存失败：${result.message}`);
      if (retry < 2) await sleep(1500);
    }
    if (!saved || saved.status !== 'success') {
      throw new ManualRequired(`第 ${index} 题答案保存失败：${saved?.message || '未知响应'}`);
    }
    lastPage = page;
    hooks.progress(Math.min(85, Math.round((index / Math.max(first.total, index)) * 80) + 5));
    if (first.total && index >= first.total) break;
    await sleep(850);
    page = await fetchExamQuestion(client, session, index);
    if (!page) {
      if (first.total) throw new ManualRequired(`第 ${index + 1} 题拉取失败，已停止，答案仍保留在学习通草稿中`);
      break;
    }
  }
  if (!lastPage) throw new ManualRequired('考试没有可提交的题目');
  if (!autoSubmit) {
    throw new AwaitingSubmit('考试答案已逐题保存为草稿，等待手动交卷（可在设置开启允许 AI 自动提交后重试）');
  }
  hooks.log('全部题目作答完成，正在交卷');
  await submitExam(client, session, lastPage, index, hooks.log);
  hooks.progress(100);
  hooks.log(`考试完成：共作答 ${index} 题并已交卷`);
}
