import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, logActivity, resolveStaleAutomationJobs, resolveOlderManualJobs } from '../db.ts';
import type { CourseRow, TaskRow } from '../types.ts';
import { DATA_DIR } from '../config.ts';
import { getChaoxingClient } from './session.ts';
import { ChaoxingClient } from '../chaoxing/client.ts';
import type { ChapterJob, ParsedCourse } from '../chaoxing/parsers.ts';
import { cleanText, parseDeadline } from '../chaoxing/parsers.ts';
import { decodeFontText } from '../chaoxing/fontDecoder.ts';
import * as cheerio from 'cheerio';
import { vault } from '../vault.ts';
import { nowIso } from '../time.ts';
import { notifyInApp } from './notifier.ts';
import { buildAutoPlan } from './planner.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class ManualRequired extends Error {
  constructor(message: string) { super(message); this.name = 'ManualRequired'; }
}

class AwaitingSubmit extends Error {
  constructor(message: string) { super(message); this.name = 'AwaitingSubmit'; }
}

interface AiConfig { enabled?: boolean; endpoint?: string; apiKey?: string; model?: string; autoSubmit?: boolean; thinking?: boolean }

export interface AutomationJob {
  id: number; task_id: string | null; kind: string; title: string; status: string;
  progress: number; message: string; log: string; created_at: string; started_at: string | null; finished_at: string | null;
}

let workerTimer: NodeJS.Timeout | null = null;
let working = false;

export function enqueueTask(taskId: string, kind = 'chapter', title?: string): number {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  const result = run(
    'INSERT INTO automation_jobs(task_id, kind, title, status, message, log, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    taskId, kind, title || task?.title || '自动处理任务', 'queued', '等待执行', '', nowIso(),
  );
  kickAutomationWorker();
  return Number(result.lastInsertRowid);
}

export function enqueueAllChapters(courseId?: string): number {
  const tasks = courseId
    ? all<TaskRow>("SELECT * FROM tasks WHERE kind = 'chapter' AND active = 1 AND completed = 0 AND ignored = 0 AND course_id = ?", courseId)
    : all<TaskRow>("SELECT * FROM tasks WHERE kind = 'chapter' AND active = 1 AND completed = 0 AND ignored = 0");
  let count = 0;
  for (const task of tasks) {
    const existing = get<{ id: number }>("SELECT id FROM automation_jobs WHERE task_id = ? AND status IN ('queued','running')", task.id);
    if (existing) continue;
    run('INSERT INTO automation_jobs(task_id, kind, title, status, message, log, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      task.id, 'chapter', task.title, 'queued', '等待执行', '', nowIso());
    count++;
  }
  kickAutomationWorker();
  return count;
}

function appendLog(jobId: number, line: string): void {
  const job = get<AutomationJob>('SELECT * FROM automation_jobs WHERE id = ?', jobId);
  if (!job) return;
  const log = `${job.log || ''}${job.log ? '\n' : ''}[${new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}] ${line}`;
  run('UPDATE automation_jobs SET log = ?, message = ? WHERE id = ?', log.slice(-20000), line.slice(0, 180), jobId);
}

function jobProgress(jobId: number, progress: number): void {
  run('UPDATE automation_jobs SET progress = ? WHERE id = ?', Math.max(0, Math.min(100, Math.round(progress))), jobId);
}

function courseToParsed(course: CourseRow): ParsedCourse {
  return { courseId: course.source_id, classId: course.class_id, name: course.name, teacher: course.teacher, cpi: course.cpi, enc: course.enc, coverUrl: course.cover_url };
}

function getVideoHeaders(video: boolean): Record<string, string> {
  return {
    Referer: 'https://mooc1.chaoxing.com/ananas/modules/video/index.html',
    Origin: 'https://mooc1.chaoxing.com',
    ...(video ? {} : {}),
  };
}

function md5(text: string): string { return crypto.createHash('md5').update(text).digest('hex'); }

async function processVideo(client: ChaoxingClient, course: CourseRow, job: ChapterJob, jobId: number): Promise<void> {
  if (!job.objectid) throw new ManualRequired('视频任务缺少 objectid');
  const fid = client.jar.get('fid') || '';
  const infoRes = await client.request(`https://mooc1.chaoxing.com/ananas/status/${job.objectid}?k=${encodeURIComponent(fid)}&flag=normal`, { headers: getVideoHeaders(true) });
  let info: any;
  try { info = JSON.parse(infoRes.text); } catch { throw new ManualRequired('视频状态接口返回异常'); }
  if (info.status !== 'success') throw new ManualRequired(`视频状态不可用：${info.status || '未知'}`);
  const duration = Math.max(1, Number(info.duration) || 0);
  let dtoken = String(info.dtoken || '');
  let playTime = Math.min(duration, Math.floor(Number((job.raw as any)?.playTime || 0) / 1000));
  const cpi = course.cpi || '';
  const otherInfo = job.otherinfo || String((job.raw as any)?.otherInfo || '');
  const dtype = job.type === 'audio' ? 'Audio' : 'Video';
  const logProgress = async (seconds: number, _dtype = dtype): Promise<boolean> => {
    const uid = client.uid;
    const enc = md5(`[${course.class_id}][${uid}][${job.jobid}][${job.objectid}][${seconds * 1000}][d_yHJ!$pdA~5][${duration * 1000}][0_${duration}]`);
    const params = new URLSearchParams({
      clazzId: course.class_id, playingTime: String(seconds), duration: String(duration),
      clipTime: `0_${duration}`, objectId: String(job.objectid), otherInfo,
      courseId: course.source_id, jobid: String(job.jobid), userid: uid, isdrag: '3', view: 'pc',
      enc, dtype, rt: '1', _t: String(Date.now()),
    });
    const res = await client.request(`https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/${encodeURIComponent(cpi)}/${encodeURIComponent(dtoken)}?${params.toString()}`, { headers: getVideoHeaders(true) });
    try {
      const json = JSON.parse(res.text);
      return Boolean(json.isPassed || json.pass === true);
    } catch { return false; }
  };
  // 先尝试直接上报完整时长，很多任务会立即通过
  if (await logProgress(duration)) return;
  const speed = 2;
  const reportEvery = 45;
  let waited = 0;
  while (playTime < duration) {
    playTime = Math.min(duration, playTime + reportEvery);
    jobProgress(jobId, 20 + Math.floor((playTime / duration) * 75));
    if (await logProgress(playTime)) return;
    waited += reportEvery;
    if (waited > 30 * 60 && playTime < duration) {
      // 视频通常能一次通过；服务端拒绝直接完成后，退回真实时间模拟会让任务占用数小时。
      throw new ManualRequired('视频服务端未确认完成，已停止本次自动学习，稍后重试或手动播放');
    }
    await sleep(Math.min(15_000, Math.max(1500, (reportEvery * 1000) / speed)));
  }
  if (!(await logProgress(duration))) throw new ManualRequired('视频进度上报后仍未通过');
}

async function processDocument(client: ChaoxingClient, course: CourseRow, job: ChapterJob): Promise<void> {
  const m = (job.otherinfo || '').match(/nodeId_(.*?)-/);
  const knowledgeId = m?.[1] || '';
  const params = new URLSearchParams({
    jobid: job.jobid, knowledgeid: knowledgeId, courseid: course.source_id,
    clazzid: course.class_id, jtoken: job.jtoken || '', _dc: String(Date.now()),
  });
  const res = await client.request(`https://mooc1.chaoxing.com/ananas/job/document?${params.toString()}`);
  if (res.status >= 400) throw new ManualRequired(`文档任务提交失败（HTTP ${res.status}）`);
}

async function processRead(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>): Promise<void> {
  const params = new URLSearchParams({
    jobid: job.jobid, knowledgeid: String(defaults.knowledgeid || ''),
    jtoken: job.jtoken || '', courseid: course.source_id, clazzid: course.class_id,
  });
  const res = await client.request(`https://mooc1.chaoxing.com/ananas/job/readv2?${params.toString()}`);
  if (res.status >= 400) throw new ManualRequired(`阅读任务提交失败（HTTP ${res.status}）`);
}

async function processLive(client: ChaoxingClient, course: CourseRow, job: ChapterJob): Promise<void> {
  const prop = (job.raw as any)?.property || {};
  const streamName = prop.streamName || '';
  const vdoid = prop.vdoid || '';
  if (!streamName || !vdoid || !client.uid) throw new ManualRequired('直播任务参数不完整');
  const url = `https://zhibo.chaoxing.com/saveTimePc?streamName=${encodeURIComponent(streamName)}&vdoid=${encodeURIComponent(vdoid)}&userId=${encodeURIComponent(client.uid)}&isStart=0&t=${Date.now()}&courseId=${encodeURIComponent(course.source_id)}`;
  const res = await client.request(url, { headers: { Referer: 'https://mooc1.chaoxing.com/ananas/modules/live/index.html?v=2022-1214-1139' } });
  if (res.text.trim() !== '@success') throw new ManualRequired('直播时长提交未确认，请手动确认直播状态');
}

interface ParsedQuestion {
  id: string; type: 'single' | 'multiple' | 'judgement' | 'completion' | 'shortanswer' | 'unknown';
  title: string; options: string[]; images?: string[]; draftAnswer?: string; candidateAnswer?: string;
  index?: number; traceId?: string;
}

const IMAGE_BASE_URL = 'https://mooc1.chaoxing.com/mooc-ans/';

function normalizeImageUrl(src: string): string | null {
  const raw = src.trim();
  if (!raw || /^javascript:/i.test(raw)) return null;
  if (/^data:image\/(?:svg\+xml|image\/svg\+xml)/i.test(raw)) return null;
  if (raw.startsWith('data:image/')) return raw;
  if (/^data:/i.test(raw)) return null;
  try {
    const url = raw.startsWith('//') ? `https:${raw}` : new URL(raw, IMAGE_BASE_URL).toString();
    return /^https?:\/\//i.test(url) ? url : null;
  } catch { return null; }
}

/** 提取题干/选项里的内容图片；只收图片地址，真正下载与转 base64 在调用多模态接口时进行。 */
function extractImageUrls($: cheerio.CheerioAPI, root: any): string[] {
  const out = new Set<string>();
  $(root).find('img').each((_, el) => {
    const img = $(el);
    const width = Number(img.attr('width') || 0);
    const height = Number(img.attr('height') || 0);
    if ((width && width <= 16) || (height && height <= 16)) return;
    const src = img.attr('data-src') || img.attr('data-original') || img.attr('src') || '';
    const url = normalizeImageUrl(src);
    if (url) out.add(url);
  });
  // 少数题目用 div 的背景图放公式或图片
  $(root).find('[style*="url("]').each((_, el) => {
    const style = $(el).attr('style') || '';
    for (const match of style.matchAll(/url\(["']?([^"')]+)["']?\)/gi)) {
      const url = normalizeImageUrl(match[1]);
      if (url) out.add(url);
    }
  });
  return [...out].slice(0, 8);
}

export function parseQuizQuestions(html: string): { form: Record<string, string>; questions: ParsedQuestion[]; answers: Record<string, string> } {
  const $ = cheerio.load(html);
  const hasSecretFont = /id=["']cxSecretStyle["']/i.test(html);
  const decode = (value: string) => hasSecretFont ? decodeFontText(html, value).text : value;
  const form = $('form').first();
  if (!form.length) throw new ManualRequired('未找到答题表单');

  // 已提交的测验页会直接展示“我的答案 / 正确答案 / 得分”，此时不再重复提交。
  const reviewAnswers = form.find('.correctAnswerBx .answerCon, .myAnswerBx .answerCon')
    .filter((_, el) => cleanText($(el).text()).length > 0).length;
  if (reviewAnswers > 0) {
    throw new ManualRequired('该测验已提交并显示答案，学习通不允许在这里重复提交；请在原页面查看成绩或等待教师开放重做');
  }

  const fields: Record<string, string> = {};
  form.find('input[name]').each((_, el) => {
    const name = $(el).attr('name') || '';
    if (name && !name.includes('answer')) fields[name] = $(el).attr('value') || '';
  });
  const answers: Record<string, string> = {};
  const questions: ParsedQuestion[] = [];
  const typeMap: Record<string, ParsedQuestion['type']> = { '0': 'single', '1': 'multiple', '2': 'completion', '3': 'judgement', '4': 'shortanswer' };
  const typeToCode: Record<string, string> = { single: '0', multiple: '1', completion: '2', judgement: '3', shortanswer: '4', unknown: '' };
  const detectType = (label: string, classText: string, code: string): ParsedQuestion['type'] => {
    if (/多选/.test(label)) return 'multiple';
    if (/单选/.test(label)) return 'single';
    if (/判断/.test(label)) return 'judgement';
    if (/填空/.test(label)) return 'completion';
    if (/简答|问答|程序题|编程题/.test(label)) return 'shortanswer';
    if (typeMap[code]) return typeMap[code];
    if (/ans-[a-z]+/.test(classText)) return 'single';
    return 'unknown';
  };

  let nodes = form.find('div.TiMu.singleQuesId') as ReturnType<typeof form.find>;
  if (!nodes.length) nodes = form.find('div.singleQuesId') as ReturnType<typeof form.find>;
  nodes.each((_, el) => {
    const node = $(el);
    const isNewLayout = node.hasClass('TiMu');
    const id = node.attr('data') || node.find('.TiMu').attr('data') || '';
    let typeCode = isNewLayout ? '' : (node.find('div.TiMu').attr('data') || '');
    const titleEl = node.find('div.Zy_TItle').first();
    const label = decode(cleanText(titleEl.find('.colorShallow, .newZy_TItle').first().text()));
    if (!isNewLayout && !typeCode) typeCode = node.find('div.TiMu').attr('data') || '';
    const rawTitle = decode(cleanText(titleEl.text()));
    const images = extractImageUrls($, titleEl);
    const title = rawTitle || (images.length ? `第 ${questions.length + 1} 题（图片题）` : '');
    const type = detectType(label || title, String(node.attr('class') || ''), typeCode);
    if (!typeCode) typeCode = typeToCode[type] || '';
    const options: string[] = [];
    node.find('ul li').each((__, li) => {
      const liNode = $(li);
      const t = decode(cleanText(liNode.attr('aria-label') || liNode.text()));
      if (t) options.push(t);
      for (const imageUrl of extractImageUrls($, liNode)) images.push(imageUrl);
    });
    options.sort();
    if (!id) return;
    questions.push({ id, type, title, options, ...(images.length ? { images: [...new Set(images)].slice(0, 8) } : {}) });
    node.find('input[name*="answer"], textarea[name*="answer"], select[name*="answer"]').each((__, input) => {
      const name = $(input).attr('name') || '';
      if (name.includes(id) && !(name in answers)) answers[name] = $(input).attr('value') || '';
    });
    if (typeCode) answers[`answertype${id}`] = typeCode;
    if (!(`answer${id}` in answers)) answers[`answer${id}`] = '';
  });
  fields.answerwqbid = questions.map((q) => `${q.id},`).join('');
  return { form: fields, questions, answers };
}

async function questionImageToDataUrl(client: ChaoxingClient | undefined, url: string): Promise<string> {
  if (url.startsWith('data:image/')) {
    if (!/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(url)) throw new Error('图片格式不支持');
    if (url.length > 5.5 * 1024 * 1024) throw new Error('图片过大（>4MB）');
    return url;
  }
  if (!client) throw new Error('缺少可下载图片的登录会话');
  const image = await client.fetchBinary(url);
  if (image.buffer.length > 4 * 1024 * 1024) throw new Error('图片过大（>4MB）');
  if (!/^image\/(?:png|jpeg|jpg|webp|gif|bmp)/i.test(image.contentType)) throw new Error('图片格式不支持');
  const mime = image.contentType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : image.contentType;
  return `data:${mime};base64,${image.buffer.toString('base64')}`;
}

function messageText(data: any): string {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part: any) => typeof part === 'string' ? part : part?.text || '').join('');
  return '';
}

export interface AiTraceContext { jobId?: number; taskId?: string | null; taskTitle?: string; modelOverride?: string }

function saveAiTraceImage(dataUrl: string): string {
  const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) return '';
  const rawType = match[1].toLowerCase();
  const ext = rawType === 'jpeg' ? 'jpg' : rawType === 'svg+xml' ? 'svg' : rawType;
  const buffer = Buffer.from(match[2], 'base64');
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const dir = path.join(DATA_DIR, 'ai-traces', 'media');
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${sha}.${ext}`;
  const absolute = path.join(dir, filename);
  if (!fs.existsSync(absolute)) fs.writeFileSync(absolute, buffer);
  return `ai-traces/media/${filename}`;
}

function insertAiTrace(row: {
  job_id: number | null; task_id: string | null; task_title: string; mode: string; question_index: number | null;
  question_id: string | null; question_type: string; question_title: string; options_json: string; images_json: string;
  draft_answer: string | null; answer: string | null; raw_answer: string | null; model: string; reasoning: string; content: string;
  request_json: string; response_json: string; usage_json: string; finish_reason: string | null; error: string | null;
  created_at: string; duration_ms: number;
}): void {
  try {
    run(`INSERT INTO ai_traces(job_id, task_id, task_title, mode, question_index, question_id, question_type, question_title,
        options_json, images_json, draft_answer, answer, raw_answer, model, reasoning, content, request_json, response_json,
        usage_json, finish_reason, error, created_at, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.job_id, row.task_id, row.task_title, row.mode, row.question_index, row.question_id, row.question_type, row.question_title,
      row.options_json, row.images_json, row.draft_answer, row.answer, row.raw_answer, row.model, row.reasoning, row.content,
      row.request_json, row.response_json, row.usage_json, row.finish_reason, row.error, row.created_at, row.duration_ms);
  } catch (error) {
    console.error('[ai-trace] 写入失败', (error as Error).message);
  }
}

const MATH_ANSWER_RULES = '只输出一个 JSON 对象，不要 markdown，格式为 {"answers":[{"id":"题目id","answer":"答案"}]}。单选题返回单字母；多选题必须逐项检查每个选项，返回所有正确选项的大写字母并按字母顺序拼接（例如 ABD），不能找到一个正确选项就停止；若确认只有一个选项正确，也要逐项排除其余选项后再返回单个字母。判断题返回 true 或 false，填空题/简答题返回简洁答案文本。题目和选项可能是图片，图片按 imageIndexes 提供，请仔细识别题干、选项与公式。单选题要核对每个选项；判断题要严格核对定义、条件、反例以及“一个/所有/存在/+C”等限定，若题目表述比教材严格结论更强或遗漏必要限定，应判错；特别注意“原函数/不定积分/通解”是整体概念，若题目只说成某一个代表元而未加“一个”或未写“+C”，应按错误判断。无法识别时 answer 返回空字符串，禁止猜测。';

export async function askAi(questions: ParsedQuestion[], client?: ChaoxingClient, mode: 'answer' | 'review' | 'transcribe' | 'verify' | 'arbitrate' | 'multiple' = 'answer', traceCtx?: AiTraceContext): Promise<Record<string, string>> {
  const cfg = vault.get<AiConfig>('ai', {});
  if (!cfg.enabled || !cfg.apiKey || !cfg.endpoint) throw new ManualRequired('自动答题需要 AI，但尚未配置 AI 接口');
  const endpoint = cfg.endpoint.replace(/\/+$/, '');
  const model = traceCtx?.modelOverride || cfg.model || 'deepseek-chat';
  const useThinking = true; // 做题/转录/复查统一强制开启 DeepSeek 思考模式
  let traceTaskId = traceCtx?.taskId ?? null;
  let traceTaskTitle = traceCtx?.taskTitle ?? '';
  if (!traceTaskId && traceCtx?.jobId) {
    const traceJob = get<{ task_id: string | null; title: string }>('SELECT task_id, title FROM automation_jobs WHERE id = ?', traceCtx.jobId);
    if (traceJob) { traceTaskId = traceJob.task_id; traceTaskTitle = traceTaskTitle || traceJob.title; }
  }
  const out: Record<string, string> = {};

  // 图片题按单题发送，避免多题多图时图片与题目错位；纯文本题仍然合批，减少请求次数。
  const groups: ParsedQuestion[][] = [];
  let textBatch: ParsedQuestion[] = [];
  for (const q of questions) {
    if (q.images?.length) {
      if (textBatch.length) { groups.push(textBatch); textBatch = []; }
      groups.push([q]);
    } else {
      textBatch.push(q);
    }
  }
  if (textBatch.length) groups.push(textBatch);

  for (const group of groups) {
    const startedAt = Date.now();
    const imageDataUrls: string[] = [];
    const imageFiles: string[] = [];
    const traceImagesByQid: Record<string, Array<{ url: string; file: string }>> = {};
    const payloadQuestions: Array<Record<string, any>> = [];
    for (const q of group) {
      const loaded: string[] = [];
      const questionTraceImages: Array<{ url: string; file: string }> = [];
      let failed = 0;
      for (const url of (q.images || []).slice(0, 6)) {
        try {
          const dataUrl = await questionImageToDataUrl(client, url);
          const file = saveAiTraceImage(dataUrl);
          loaded.push(dataUrl);
          imageFiles.push(file);
          if (file) questionTraceImages.push({ url, file });
        }
        catch { failed++; }
      }
      if ((q.images || []).length && loaded.length === 0) {
        throw new ManualRequired('题目含图片，但图片下载失败或格式/大小不支持，需要人工查看原题');
      }
      traceImagesByQid[q.id] = questionTraceImages;
      const imageIndexes = loaded.map((_, i) => imageDataUrls.length + i);
      imageDataUrls.push(...loaded);
      payloadQuestions.push({
        id: q.id, type: q.type, title: q.title || '（图片题）',
        options: q.options.length ? q.options : ['（选项以图片为准）'],
        ...((mode === 'review' || mode === 'arbitrate') && q.draftAnswer !== undefined ? { draftAnswer: q.draftAnswer } : {}),
        ...(mode === 'arbitrate' && q.candidateAnswer !== undefined ? { candidateAnswer: q.candidateAnswer } : {}),
        ...(q.images?.length ? { imageIndexes, ...(failed ? { imageLoadFailed: failed } : {}) } : {}),
      });
    }
    const userText = JSON.stringify(payloadQuestions)
      + (imageDataUrls.length ? `\n\n已附带 ${imageDataUrls.length} 张题目图片，图片按 imageIndexes 的顺序排列（第一张编号为 0）。请查看图片里的题干、选项和公式后再作答。` : '');
    const userContent: any = imageDataUrls.length
      ? [{ type: 'text', text: userText }, ...imageDataUrls.map((url) => ({ type: 'image_url', image_url: { url, detail: 'high' } }))]
      : userText;
    const basePayload = {
      model, temperature: 0.1,
      ...(useThinking ? { thinking: { type: 'enabled' } } : {}),
      messages: [
        {
          role: 'system',
          content: mode === 'transcribe'
            ? '你是严谨的题目转录助手。请逐字读取题目图片，把题干和所有选项完整转录成文本；数学公式必须用 LaTeX 精确表示（行内 $...$、独立公式 $$...$$），积分上下限、根号、分式、上下标、矩阵、分段函数、不等号、定义域等符号不能省略；选项必须按 A/B/C/D 逐项写出。只输出一个 JSON 对象，不要 markdown，格式为 {"answers":[{"id":"题目id","answer":"完整转录文本"}]}。看不清的部分标记 [无法辨认]，禁止猜测。'
            : mode === 'verify'
            ? `你是独立复核专家。请完全独立作答，不要假设、猜测或迎合任何已有答案。${MATH_ANSWER_RULES}`
            : mode === 'arbitrate'
            ? `你是独立裁决专家。程序发现你的独立答案 candidateAnswer 与草稿 draftAnswer 不一致。请重新严格推导题目并判断哪个正确；如果两个都错，给出你认为正确的答案。草稿或候选答案都可能是错的，不得为了迎合任何一方而改变推导。${MATH_ANSWER_RULES}`
            : mode === 'multiple'
            ? `你是多选题复核专家。本题是多选题，必须逐项验证 A、B、C、D 每个选项，返回所有正确选项，不能因为找到一个正确选项就停止；若确认只有一个正确选项，必须逐项排除其余选项后再返回。${MATH_ANSWER_RULES}`
            : mode === 'review'
            ? `你是学习通课程测验与作业的草稿检查助手。请先完全不看 draftAnswer，独立重新思考每道题并给出你的答案；然后核对草稿：只有独立答案与草稿不同且你有充分把握证明草稿错误时才修改，否则保留草稿；草稿为空则填入你的答案。${MATH_ANSWER_RULES}`
            : `你是高等数学等大学课程的严谨解题助手。请先充分思考再作答。${MATH_ANSWER_RULES}`,
        },
        { role: 'user', content: userContent },
      ],
    };
    const callApi = (withJsonFormat: boolean) => fetch(`${endpoint}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ ...basePayload, ...(withJsonFormat ? { response_format: { type: 'json_object' } } : {}) }),
      signal: AbortSignal.timeout(120_000),
    });
    // DeepSeek/OpenAI 兼容接口的强制 JSON 模式；不支持的第三方接口回退到普通 JSON 提示。
    let usedJsonFormat = true;
    let res = await callApi(true);
    let errorDetail = '';
    if (!res.ok) {
      try { errorDetail = (await res.text()).replace(/\s+/g, ' ').slice(0, 180); } catch { /* ignore */ }
      if (res.status === 400) {
        const retry = await callApi(false);
        if (retry.ok) {
          res = retry;
          usedJsonFormat = false;
        } else {
          let retryDetail = '';
          try { retryDetail = (await retry.text()).replace(/\s+/g, ' ').slice(0, 180); } catch { /* ignore */ }
          res = retry;
          errorDetail = `${errorDetail}${retryDetail ? ` / 无 JSON 模式重试：${retryDetail}` : ''}`;
        }
      }
    }
    if (!res.ok) {
      if (imageDataUrls.length) throw new ManualRequired(`图片题需要多模态 AI 模型，当前接口返回 HTTP ${res.status}${errorDetail ? `：${errorDetail}` : ''}。请把 AI 模型换成支持图片输入的版本（如 deepseek-flash、gpt-4o、qwen-vl 等）`);
      throw new ManualRequired(`AI 答题接口返回 HTTP ${res.status}${errorDetail ? `：${errorDetail}` : ''}`);
    }
    const data: any = await res.json();
    const rawMessage = data?.choices?.[0]?.message || {};
    const rawContent = messageText(data);
    const text = rawContent.replace(/```json|```/gi, '').trim();
    const reasoning = typeof rawMessage.reasoning_content === 'string' ? rawMessage.reasoning_content : '';
    const finishReason = data?.choices?.[0]?.finish_reason ?? null;
    const usage = data?.usage || {};
    const modelUsed = String(data?.model || model);
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch {
      const m = text.match(/\[[\s\S]*\]/) || text.match(/\{[\s\S]*\}/);
      if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
    }
    if (parsed && !Array.isArray(parsed)) {
      if (Array.isArray(parsed.answers)) parsed = parsed.answers;
      else if (parsed.answers && typeof parsed.answers === 'object') parsed = Object.entries(parsed.answers).map(([id, answer]) => ({ id, answer }));
      else if (parsed.id && parsed.answer !== undefined) parsed = [parsed];
    }
    const parseError = Array.isArray(parsed) ? null : `AI 返回内容不是可解析的 JSON 对象：${text.slice(0, 160).replace(/\s+/g, ' ')}`;
    const parsedItems: any[] = Array.isArray(parsed) ? parsed : [];
    const answerById = new Map<string, string>();
    for (const item of parsedItems) if (item?.id && item?.answer !== undefined) answerById.set(String(item.id), String(item.answer));

    const fileByDataUrl = new Map(imageDataUrls.map((url, i) => [url, imageFiles[i] || '']));
    const traceMessages = basePayload.messages.map((message: any) => {
      if (typeof message.content === 'string') return message;
      return {
        ...message,
        content: message.content.map((part: any) => part.type === 'image_url'
          ? { ...part, image_url: { ...part.image_url, url: `local:${fileByDataUrl.get(part.image_url?.url) || ''}` } }
          : part),
      };
    });
    const traceRequest = {
      model, temperature: 0.1, ...(useThinking ? { thinking: { type: 'enabled' } } : {}),
      ...(usedJsonFormat ? { response_format: { type: 'json_object' } } : {}), messages: traceMessages,
    };
    const traceResponse = {
      model: modelUsed, finish_reason: finishReason,
      message: { role: rawMessage.role || 'assistant', content: rawMessage.content ?? null, reasoning_content: reasoning },
      usage,
    };
    const durationMs = Date.now() - startedAt;
    for (const question of group) {
      insertAiTrace({
        job_id: traceCtx?.jobId ?? null, task_id: traceTaskId, task_title: traceTaskTitle, mode,
        question_index: question.index ?? null, question_id: question.traceId || question.id,
        question_type: question.type, question_title: question.title, options_json: JSON.stringify(question.options),
        images_json: JSON.stringify(traceImagesByQid[question.id] || []), draft_answer: question.draftAnswer ?? null,
        answer: answerById.get(question.id) ?? null, raw_answer: answerById.get(question.id) ?? null,
        model: modelUsed, reasoning, content: rawContent, request_json: JSON.stringify(traceRequest),
        response_json: JSON.stringify(traceResponse), usage_json: JSON.stringify(usage),
        finish_reason: finishReason, error: parseError, created_at: nowIso(), duration_ms: durationMs,
      });
    }
    if (!Array.isArray(parsed)) {
      // 复查阶段某一道题格式异常时不影响其他题，保留该题草稿由用户核对。
      if (mode === 'review') continue;
      throw new ManualRequired(parseError || 'AI 返回的答案不是可解析的 JSON 数组');
    }
    for (const item of parsedItems) if (item?.id && item?.answer !== undefined) out[String(item.id)] = String(item.answer);
  }
  return out;
}

function transcriptionFingerprint(question: ParsedQuestion): string {
  return crypto.createHash('sha256').update(JSON.stringify({
    type: question.type, title: question.title, options: question.options, images: question.images || [],
  })).digest('hex');
}

function normalizeReviewAnswer(answer: string | undefined, question: ParsedQuestion): string {
  const raw = String(answer ?? '').trim();
  if (!raw) return '';
  if (question.type === 'judgement') {
    if (/^(true|对|正确|是|√|1|a)(?:[。.,，、\s]|$)/i.test(raw)) return 'true';
    if (/^(false|错|错误|否|×|0|b)(?:[。.,，、\s]|$)/i.test(raw)) return 'false';
    return '';
  }
  const allowed = new Set<string>();
  for (const option of question.options) {
    const match = /^([A-Z])[、.．:：\s]/.exec(option);
    if (match) allowed.add(match[1]);
  }
  if (!allowed.size) for (let i = 0; i < question.options.length; i++) allowed.add(String.fromCharCode(65 + i));
  const letters = (raw.toUpperCase().match(/[A-Z]/g) || []).filter((letter) => allowed.has(letter));
  if (question.type === 'multiple') return [...new Set(letters)].sort().join('');
  return letters[0] || '';
}

/**
 * 手动检查答案（Pro）：
 * 1. 图片题先用 flash 读图转录为 LaTeX 文本，并按 task/question/图片指纹缓存，后续复用；
 * 2. Pro 先盲答（不传草稿答案），程序比较 Pro 独立结果与草稿；
 * 3. 只有不一致的题才第二次调用 Pro 进行裁决修改。
 * 注意：ai_transcriptions 只缓存“图片转题目文字”，不缓存答案；每次检查都会重新调用 Pro，
 * 不会从 ai_traces 或历史检查结果里取答案复用。
 */
export async function reviewDraftWithPro(questions: ParsedQuestion[], client: ChaoxingClient | undefined, traceCtx?: AiTraceContext): Promise<Record<string, string>> {
  const cfg = vault.get<AiConfig>('ai', {});
  const flashModel = cfg.model || 'deepseek-flash';
  const proModel = 'deepseek-v4-pro';
  let traceTaskId = traceCtx?.taskId ?? null;
  let traceTaskTitle = traceCtx?.taskTitle ?? '';
  if (!traceTaskId && traceCtx?.jobId) {
    const traceJob = get<{ task_id: string | null; title: string }>('SELECT task_id, title FROM automation_jobs WHERE id = ?', traceCtx.jobId);
    if (traceJob) { traceTaskId = traceJob.task_id; traceTaskTitle = traceTaskTitle || traceJob.title; }
  }
  const cacheScope = traceTaskId || (traceCtx?.jobId ? `job:${traceCtx.jobId}` : null);
  const result: Record<string, string> = {};

  for (const question of questions) {
    let proQuestion: ParsedQuestion = question;
    if (question.images?.length) {
      const questionCacheId = question.traceId || question.id;
      const fingerprint = transcriptionFingerprint(question);
      const cached = cacheScope
        ? get<{ transcription: string; model?: string }>(
          'SELECT transcription, model FROM ai_transcriptions WHERE task_id = ? AND question_id = ? AND image_fingerprint = ?',
          cacheScope, questionCacheId, fingerprint)
        : undefined;
      let transcription = cached?.transcription?.trim() || '';
      if (transcription) {
        insertAiTrace({
          job_id: traceCtx?.jobId ?? null, task_id: traceTaskId, task_title: traceTaskTitle, mode: 'transcribe_cache',
          question_index: question.index ?? null, question_id: questionCacheId, question_type: question.type,
          question_title: question.title, options_json: JSON.stringify(question.options),
          images_json: JSON.stringify((question.images || []).map((url) => ({ url, file: '' }))),
          draft_answer: null, answer: transcription, raw_answer: transcription, model: 'cache',
          reasoning: '', content: transcription, request_json: JSON.stringify({ cached: true, fingerprint, images: question.images || [] }),
          response_json: JSON.stringify({ transcription }), usage_json: '{}', finish_reason: 'cache', error: null,
          created_at: nowIso(), duration_ms: 0,
        });
      } else {
        const transcribed = await askAi([{
          id: question.id, type: question.type, title: question.title, options: question.options,
          images: question.images, index: question.index, traceId: question.traceId,
        }], client, 'transcribe', { ...traceCtx, modelOverride: flashModel });
        transcription = String(transcribed[question.id] || '').trim();
        if (!transcription) throw new ManualRequired(`第 ${question.index ?? '?'} 题图片转录失败，无法交给 Pro 检查`);
        if (cacheScope) {
          const now = nowIso();
          run(`INSERT INTO ai_transcriptions(task_id, question_id, image_fingerprint, transcription, model, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(task_id, question_id, image_fingerprint) DO UPDATE SET
              transcription = excluded.transcription, model = excluded.model, updated_at = excluded.updated_at`,
            cacheScope, questionCacheId, fingerprint, transcription, flashModel, now, now);
        }
      }
      const hasImageOptions = question.options.some((option) => option.includes('[图片选项]'));
      const options = hasImageOptions
        ? question.options.map((_, index) => `${String.fromCharCode(65 + index)}、选项内容见转录文本`)
        : question.options;
      proQuestion = {
        ...question,
        title: `【图片题转录】第 ${question.index ?? '?'} 题：${transcription}`,
        options,
        images: undefined,
      };
    }

    // 第一轮：Pro 盲答，不传入 flash 的草稿答案，避免锚定。
    const { draftAnswer: _draftAnswer, candidateAnswer: _candidateAnswer, ...blindQuestion } = proQuestion;
    const verified = await askAi([blindQuestion], client, 'verify', { ...traceCtx, modelOverride: proModel });
    const verifyRaw = String(verified[question.id] ?? '');
    const draftNorm = normalizeReviewAnswer(question.draftAnswer, question);
    const verifyNorm = normalizeReviewAnswer(verifyRaw, question);
    if (verifyNorm && verifyNorm === draftNorm) {
      result[question.id] = verifyRaw || question.draftAnswer || '';
      continue;
    }
    if (!draftNorm && verifyNorm) {
      result[question.id] = verifyRaw;
      continue;
    }
    // 第二轮：仅对结果不一致或 Pro 未能给出有效答案的题，交给 Pro 结合两个候选裁决修改。
    const arbitrated = await askAi([{
      ...proQuestion,
      draftAnswer: question.draftAnswer ?? '',
      candidateAnswer: verifyRaw,
    }], client, 'arbitrate', { ...traceCtx, modelOverride: proModel });
    result[question.id] = String(arbitrated[question.id] ?? verifyRaw ?? question.draftAnswer ?? '');
  }
  return result;
}

async function processQuiz(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>, jobId: number): Promise<void> {
  const workId = job.jobid.replace(/^work-/, '');
  const params = new URLSearchParams({
    api: '1', workId, jobid: job.jobid, originJobId: job.jobid, needRedirect: 'true', skipHeader: 'true',
    knowledgeid: String(defaults.knowledgeid || ''), ktoken: String(defaults.ktoken || ''), cpi: String(defaults.cpi || course.cpi || ''),
    ut: 's', clazzId: course.class_id, type: '', enc: job.enc || '', mooc2: '1', courseid: course.source_id,
  });
  const pageRes = await client.request(`https://mooc1.chaoxing.com/mooc-ans/api/work?${params.toString()}`, { headers: { Referer: 'https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudy' } });
  if (/教师未创建完成该测验/.test(pageRes.text)) throw new ManualRequired('教师尚未创建完成该测验');
  const autoSubmit = Boolean(vault.get<AiConfig>('ai', {}).autoSubmit);
  try {
    const parsed = parseQuizQuestions(pageRes.text);
    if (parsed.questions.length === 0) throw new ManualRequired('未解析到题目');
    appendLog(jobId, `测验含 ${parsed.questions.length} 道题，正在请求 AI 作答`);
    const aiAnswers = await askAi(parsed.questions.map((question, index) => ({ ...question, index: index + 1 })), client, 'answer', { jobId });
    const submit: Record<string, string> = { ...parsed.form, ...parsed.answers };
    for (const q of parsed.questions) {
      const ans = aiAnswers[q.id];
      if (ans === undefined || ans.trim() === '' || /^(unknown|无法识别|无法判断|看不清)$/i.test(ans.trim())) {
        throw new ManualRequired('AI 未能给出完整答案（可能是图片题无法识别或模型不支持图片），已停止提交');
      }
      submit[`answer${q.id}`] = ans.trim();
    }
    // 学习通 addStudentWorkNew：pyFlag="1" 保存草稿，pyFlag="" 正式提交。
    submit.pyFlag = autoSubmit ? '' : '1';
    const res = await client.request('https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNew', {
      method: 'POST', body: new URLSearchParams(submit),
      headers: { Referer: pageRes.finalUrl, 'X-Requested-With': 'XMLHttpRequest', Origin: 'https://mooc1.chaoxing.com' },
    });
    let json: any = {};
    try { json = JSON.parse(res.text); } catch { /* ignore */ }
    if (!json.status) {
      const msg = String(json.msg || '').slice(0, 120);
      if (/已过期/.test(msg)) throw new ManualRequired('测验已过期，跳过');
      throw new ManualRequired(`测验保存未确认：${msg || '返回格式异常'}`);
    }
    if (!autoSubmit) {
      appendLog(jobId, '章节测验答案已保存为草稿（未提交）');
      throw new AwaitingSubmit('章节测验答案已全部保存为草稿，尚未提交；请打开学习通核对后手动提交');
    }
    appendLog(jobId, '章节测验已提交');
  } catch (error) {
    if (error instanceof ManualRequired || error instanceof AwaitingSubmit) throw error;
    throw new ManualRequired(`章节测验处理失败：${(error as Error).message}`);
  }
}

interface HomeworkQuestion {
  index: number;
  total: number;
  qid: string;
  qtype: 'single' | 'multiple' | 'judgement';
  title: string;
  images: string[];
  savedAnswer: string;
  options: Array<{ letter: string; text: string; value?: string }>;
  answerField: string;
  form: Record<string, string>;
  work: { courseId: string; classId: string; workId: string; workAnswerId: string; knowledgeid: string; enc: string };
}

function inputValue(html: string, id: string): string {
  const $ = cheerio.load(html);
  return String($(`#${id}`).first().attr('value') || '');
}

export function parseHomeworkPage(html: string): HomeworkQuestion {
  const $ = cheerio.load(html);
  const formEl = $('#submitTest');
  if (!formEl.length) throw new ManualRequired('作业页没有找到作答表单');
  const qtypeCode = String($('#questionDataType').first().attr('value') || '');
  let qtype: HomeworkQuestion['qtype'];
  if (qtypeCode === '0') qtype = 'single';
  else if (qtypeCode === '1') qtype = 'multiple';
  else if (qtypeCode === '3') qtype = 'judgement';
  else throw new ManualRequired(`第 ${Number($('#index').first().attr('value') || 0) + 1} 题是暂不支持的题型（type=${qtypeCode || '未知'}），需要人工作答`);
  const qid = String($('#questionId').first().attr('value') || '');
  const index = Number($('#index').first().attr('value') || 0);
  const countText = cleanText($('.spancard b').first().text());
  const m = countText.match(/(\d+)\s*\/\s*(\d+)/);
  const total = m ? Number(m[2]) : 0;
  if (!qid || !total) throw new ManualRequired('无法识别当前作业的题号或总题数');
  const titleEl = $('.timuStyle').first();
  const rawTitle = cleanText(titleEl.text());
  const images = extractImageUrls($, titleEl);
  const options: HomeworkQuestion['options'] = [];
  $('.Answer').each((_, el) => {
    const n = $(el);
    if (qtype === 'judgement') {
      const marker = n.find('.check').first();
      const value = String(marker.attr('data') || '').toLowerCase();
      if (value !== 'true' && value !== 'false') return;
      const letter = String(marker.text() || '').trim().toUpperCase() || (value === 'true' ? 'A' : 'B');
      const text = cleanText(n.text()).replace(new RegExp(`^${letter}\\s*`), '').trim();
      options.push({ letter, text, value });
    } else {
      const marker = qtype === 'multiple' ? n.find('.dxcheck').first() : n.find('.choose').first();
      const letter = String(marker.attr('orichoice') || '').toUpperCase();
      if (!letter) return;
      const text = cleanText(n.text()).replace(new RegExp(`^${letter}\\s*`), '').trim();
      options.push({ letter, text });
    }
    for (const imageUrl of extractImageUrls($, n)) images.push(imageUrl);
  });
  if (options.length < 2) throw new ManualRequired('未解析到作业选项');
  const title = rawTitle || (images.length ? `第 ${index + 1} 题（图片题）` : '');
  const answerField = String(formEl.find('.answerInput').first().attr('name') || formEl.find('.answerInput').first().attr('id') || '');
  if (!answerField) throw new ManualRequired('未找到当前题的答案字段');
  const savedAnswer = String(formEl.find('.answerInput').first().attr('value') || '').trim();
  const form: Record<string, string> = {};
  formEl.find('input[name]').each((_, el) => {
    const name = $(el).attr('name') || '';
    if (!name || name === answerField) return;
    form[name] = String($(el).attr('value') || '');
  });
  const work = {
    courseId: String($('#courseId').first().attr('value') || ''),
    classId: String($('#classId').first().attr('value') || ''),
    workId: String($('#workRelationId').first().attr('value') || ''),
    workAnswerId: String($('#workRelationAnswerId').first().attr('value') || ''),
    knowledgeid: String($('#knowledgeid').first().attr('value') || ''),
    enc: String($('#enc').first().attr('value') || ''),
  };
  return { index, total, qid, qtype, title, images: [...new Set(images)].slice(0, 8), savedAnswer, options, answerField, form, work };
}

function homeworkNextUrl(work: HomeworkQuestion['work'], index: number): string {
  const qs = new URLSearchParams({
    courseId: work.courseId, classId: work.classId, workId: work.workId, workAnswerId: work.workAnswerId,
    knowledgeid: work.knowledgeid, enc: work.enc, mooc: '1', source: '0', index: String(index),
    keyboardDisplayRequiresUserAction: '1',
  });
  return `https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?${qs.toString()}`;
}

export function normalizeObjectiveAnswer(answer: string, q: HomeworkQuestion): string {
  if (q.qtype === 'judgement') {
    const value = String(answer || '').trim().toLowerCase();
    if (/^(true|对|正确|是|√|1|a)(?:[。.,，、\s]|$)/i.test(value)) return 'true';
    if (/^(false|错|错误|否|×|0|b)(?:[。.,，、\s]|$)/i.test(value)) return 'false';
    return '';
  }
  const allowed = new Set(q.options.map((o) => o.letter));
  const letters = [...new Set(String(answer || '').toUpperCase().match(/[A-H]/g) || [])].filter((l) => allowed.has(l)).sort();
  if (q.qtype === 'single') return letters[0] || '';
  return letters.join('');
}

/**
 * 独立作业：学习通手机端逐题作答页。
 * 每题 AI 作答 → tempSave 保存 → 用返回的 answerId 跳到下一题；最后一题 tempSave=false 正式提交。
 * 遇到非客观题、提交验证码、次数限制或已提交状态时停止，交给人工。
 */
async function processHomework(client: ChaoxingClient, task: TaskRow, job: AutomationJob): Promise<void> {
  const detailUrl = task.url || task.detail_url;
  if (!detailUrl) throw new ManualRequired('作业缺少详情入口');
  appendLog(job.id, '打开作业详情，寻找逐题作答入口');
  const detail = await client.request(detailUrl);
  const rawPath = detail.text.match(/['"](\/work\/phone\/doHomeWork\?[^'"]+)['"]/)?.[1];
  if (!rawPath) throw new ManualRequired('该任务不是逐题作业页（可能是分组任务或特殊作业），需要人工处理');
  const startUrl = new URL(`https://mooc1-api.chaoxing.com/mooc-ans${rawPath.replace(/&amp;/g, '&')}`);
  startUrl.searchParams.set('index', '0');
  let page = await client.request(startUrl.toString());
  let first: HomeworkQuestion;
  try { first = parseHomeworkPage(page.text); }
  catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`解析作业页失败：${(err as Error).message}`); }
  // 学习通会记住上次打开到第几题。入口若仍从中途开始，显式带 index=0 重新打开，确保从第一题完整作答。
  if (first.index !== 0) {
    page = await client.request(homeworkNextUrl(first.work, 0));
    try { first = parseHomeworkPage(page.text); }
    catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`重新打开第 1 题失败：${(err as Error).message}`); }
    if (first.index !== 0) throw new ManualRequired(`作业入口仍停在第 ${first.index + 1} 题，未能回到第 1 题，需要人工从第 1 题开始`);
  }
  const autoSubmit = Boolean(vault.get<AiConfig>('ai', {}).autoSubmit);
  appendLog(job.id, `共 ${first.total} 题，开始逐题 AI 作答（${autoSubmit ? '最后一题自动提交' : '全部只保存草稿，不提交'}）`);
  for (let step = 0; step < first.total; step++) {
    let q: HomeworkQuestion;
    try { q = parseHomeworkPage(page.text); }
    catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`第 ${step + 1} 题解析失败`); }
    if (q.index !== step) throw new ManualRequired(`题目顺序异常：期望第 ${step + 1} 题，页面显示第 ${q.index + 1} 题`);
    appendLog(job.id, `第 ${step + 1}/${q.total} 题：${q.title.slice(0, 40)}`);
    const savedNormalized = q.savedAnswer ? normalizeObjectiveAnswer(q.savedAnswer, q) : '';
    const savedValid = q.qtype === 'judgement'
      ? ['true', 'false'].includes(savedNormalized)
      : q.qtype === 'multiple' ? savedNormalized.length >= 2 : savedNormalized.length === 1;
    let answer = savedValid ? savedNormalized : '';
    const expectedMin = q.qtype === 'multiple' ? 2 : 1;
    if (savedValid) {
      appendLog(job.id, `第 ${step + 1} 题已有草稿答案，直接复用（不调用 AI）`);
    } else {
      const aiQuestion = {
        id: 'current', traceId: q.qid, index: step + 1, type: q.qtype, title: q.title,
        options: q.options.map((o) => `${o.letter}、${o.text || '[图片选项]'}`),
        ...(q.images.length ? { images: q.images } : {}),
      };
      const ctx = { jobId: job.id, taskId: task.id, taskTitle: task.title };
      const answerMap = await askAi([aiQuestion], client, q.qtype === 'multiple' ? 'multiple' : 'answer', ctx);
      answer = normalizeObjectiveAnswer(answerMap.current || '', q);
      if (q.qtype === 'multiple' && answer.length < expectedMin) {
        appendLog(job.id, `第 ${step + 1} 题是多选题，首次只得到 ${answer || '空'}；自动重新逐项核对 A/B/C/D 全部选项`);
        const retryMap = await askAi([aiQuestion], client, 'multiple', ctx);
        const retryAnswer = normalizeObjectiveAnswer(retryMap.current || '', q);
        if (retryAnswer.length >= expectedMin) {
          answer = retryAnswer;
        } else if (retryAnswer.length === 1) {
          answer = retryAnswer;
          appendLog(job.id, `第 ${step + 1} 题复核后仍只返回 ${retryAnswer}，先按该答案保存草稿，可用“检查答案”再次核对`);
        } else if (answer.length === 1) {
          appendLog(job.id, `第 ${step + 1} 题复核未得到有效答案，保留首次答案 ${answer} 作为草稿，请检查`);
        }
      }
    }
    if (q.qtype === 'multiple' && answer.length === 0) throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配选项（已重试逐项核对多选）`);
    if (q.qtype === 'single' && answer.length !== 1) throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配选项`);
    if (q.qtype === 'judgement' && !['true', 'false'].includes(answer)) throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配判断题选项`);
    const isLast = step === q.total - 1;
    const shouldSubmit = isLast && autoSubmit;
    const tempSave = shouldSubmit ? 'false' : 'true';
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(q.form)) form.set(k, v);
    form.set(q.answerField, answer);
    form.set('tempSave', tempSave);
    const submitUrl = `https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=${tempSave}`;
    const submitted = await client.request(submitUrl, {
      method: 'POST', body: form,
      headers: {
        Referer: page.finalUrl, Origin: 'https://mooc1-api.chaoxing.com',
        'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
    });
    let json: any = {};
    try { json = JSON.parse(submitted.text); } catch { /* handled below */ }
    if (!json.status) {
      const msg = String(json.msg || parsedErrorMessage(submitted.text) || '接口未返回成功');
      if (/验证码|验证|次数|已提交|已截止|时间已结束|过期/.test(msg)) throw new ManualRequired(`第 ${step + 1} 题提交需要人工接管：${msg}`);
      throw new ManualRequired(`第 ${step + 1} 题保存失败：${msg}`);
    }
    jobProgress(job.id, 5 + Math.round(((step + 1) / q.total) * 85));
    if (isLast) {
      if (shouldSubmit) {
        appendLog(job.id, `第 ${q.total} 题答案已提交`);
        break;
      }
      appendLog(job.id, `第 ${q.total} 题答案已保存（草稿，未提交）`);
      throw new AwaitingSubmit(`全部 ${q.total} 题答案已保存为草稿，尚未提交；请打开学习通核对后手动提交`);
    }
    q.work.workAnswerId = String(json.answerId || q.work.workAnswerId || '');
    if (!q.work.workAnswerId) throw new ManualRequired('学习通未返回作答记录 ID，无法继续下一题');
    await sleep(650);
    page = await client.request(homeworkNextUrl(q.work, step + 1));
  }
  appendLog(job.id, '全部题目已提交');
}

/** 打开逐题作业的第一题；草稿已存在时学习通会回填 answerInput。 */
async function openHomeworkStart(client: ChaoxingClient, task: TaskRow) {
  const detailUrl = task.url || task.detail_url;
  if (!detailUrl) throw new ManualRequired('作业缺少详情入口');
  const detail = await client.request(detailUrl);
  const rawPath = detail.text.match(/['"](\/work\/phone\/doHomeWork\?[^'"]+)['"]/)?.[1];
  if (!rawPath) throw new ManualRequired('该任务不是逐题作业页（可能是分组任务或特殊作业），需要人工处理');
  const startUrl = new URL(`https://mooc1-api.chaoxing.com/mooc-ans${rawPath.replace(/&amp;/g, '&')}`);
  startUrl.searchParams.set('index', '0');
  let page = await client.request(startUrl.toString());
  let first: HomeworkQuestion;
  try { first = parseHomeworkPage(page.text); }
  catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`解析作业页失败：${(err as Error).message}`); }
  if (first.index !== 0) {
    page = await client.request(homeworkNextUrl(first.work, 0));
    first = parseHomeworkPage(page.text);
    if (first.index !== 0) throw new ManualRequired(`作业入口仍停在第 ${first.index + 1} 题，未能回到第 1 题`);
  }
  return { startUrl, page, first };
}

/**
 * 检查已有草稿：先顺序读出每道题的草稿答案（不调用 AI），再让 AI 独立复查，
 * 最后只把有变化的答案写回草稿，始终保持未提交状态。
 */
async function checkHomeworkDraft(client: ChaoxingClient, task: TaskRow, job: AutomationJob): Promise<void> {
  const { startUrl, page: openedPage, first } = await openHomeworkStart(client, task);
  const savePage = async (pageUrl: string, q: HomeworkQuestion, answer: string) => {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(q.form)) form.set(k, v);
    form.set(q.answerField, answer);
    form.set('tempSave', 'true');
    const res = await client.request('https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=true', {
      method: 'POST', body: form,
      headers: {
        Referer: pageUrl, Origin: 'https://mooc1-api.chaoxing.com',
        'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
    });
    let json: any = {};
    try { json = JSON.parse(res.text); } catch { /* handled below */ }
    if (!json.status) throw new ManualRequired(`保存草稿失败：${String(json.msg || parsedErrorMessage(res.text)).slice(0, 160)}`);
    return json;
  };

  appendLog(job.id, '开始读取已有草稿（不重新调用 AI 作答）');
  const questions: HomeworkQuestion[] = [];
  let page = openedPage;
  let q = first;
  for (let step = 0; step < first.total; step++) {
    if (q.index !== step) throw new ManualRequired(`读取草稿顺序异常：期望第 ${step + 1} 题，页面显示第 ${q.index + 1} 题`);
    questions.push({ ...q });
    const saved = q.savedAnswer ? normalizeObjectiveAnswer(q.savedAnswer, q) : '';
    const json = await savePage(page.finalUrl, q, saved || q.savedAnswer || '');
    jobProgress(job.id, 10 + Math.round(((step + 1) / first.total) * 25));
    if (step < first.total - 1) {
      q.work.workAnswerId = String(json.answerId || q.work.workAnswerId || '');
      if (!q.work.workAnswerId) throw new ManualRequired('学习通未返回作答记录 ID，无法读取后续草稿');
      await sleep(650);
      page = await client.request(homeworkNextUrl(q.work, step + 1));
      q = parseHomeworkPage(page.text);
    }
  }
  appendLog(job.id, `已读取 ${questions.length} 题草稿，正在逐题复查`);
  appendLog(job.id, '检查将重新调用 Pro 独立作答（不复用历史答案），仅允许复用图片转写缓存');
  jobProgress(job.id, 40);
  const reviewed = await reviewDraftWithPro(questions.map((item) => ({
    id: item.qid, traceId: item.qid, index: item.index + 1, type: item.qtype, title: item.title,
    options: item.options.map((o) => `${o.letter}、${o.text || '[图片选项]'}`),
    ...(item.images.length ? { images: item.images } : {}),
    draftAnswer: item.savedAnswer,
  })), client, { jobId: job.id, taskId: task.id, taskTitle: task.title });

  const corrected = new Map<string, string>();
  let changed = 0, kept = 0, uncertain = 0, blank = 0;
  for (const item of questions) {
    const draft = item.savedAnswer ? normalizeObjectiveAnswer(item.savedAnswer, item) : '';
    const proposal = reviewed[item.qid] !== undefined ? normalizeObjectiveAnswer(reviewed[item.qid], item) : '';
    let finalAnswer = draft;
    if (proposal && proposal !== draft) {
      finalAnswer = proposal; changed++;
      appendLog(job.id, `第 ${item.index + 1} 题：草稿 ${draft || '空'} → 修正为 ${proposal}`);
    } else if (proposal) {
      kept++;
      appendLog(job.id, `第 ${item.index + 1} 题：复查通过，保留草稿 ${draft || proposal}`);
    } else {
      uncertain++;
      appendLog(job.id, `第 ${item.index + 1} 题：AI 未能给出答案，保留草稿 ${draft || '（空）'}`);
    }
    if (!finalAnswer) blank++;
    corrected.set(item.qid, finalAnswer);
  }

  appendLog(job.id, `复查完成：修正 ${changed} 题，保留 ${kept} 题，无法判断 ${uncertain} 题；正在写回草稿`);
  // 必须重新走一次作业详情入口，学习通会重置到第 1 题；直接复用旧 URL 可能仍停在最后一题。
  const reopened = await openHomeworkStart(client, task);
  let writePage = reopened.page;
  let wq = reopened.first;
  for (let step = 0; step < first.total; step++) {
    if (wq.index !== step) throw new ManualRequired(`写回草稿顺序异常：期望第 ${step + 1} 题，页面显示第 ${wq.index + 1} 题`);
    const answer = corrected.get(wq.qid) || '';
    const json = await savePage(writePage.finalUrl, wq, answer);
    jobProgress(job.id, 55 + Math.round(((step + 1) / first.total) * 40));
    if (step < first.total - 1) {
      wq.work.workAnswerId = String(json.answerId || wq.work.workAnswerId || '');
      if (!wq.work.workAnswerId) throw new ManualRequired('学习通未返回作答记录 ID，无法写回后续草稿');
      await sleep(650);
      writePage = await client.request(homeworkNextUrl(wq.work, step + 1));
      wq = parseHomeworkPage(writePage.text);
    } else {
      appendLog(job.id, `第 ${wq.total} 题草稿已保存（未提交）`);
    }
  }
  throw new AwaitingSubmit(`草稿检查完成：共 ${first.total} 题，修正 ${changed} 题，保留 ${kept} 题，无法判断 ${uncertain} 题${blank ? `，仍有 ${blank} 题空白` : ''}；答案已写回草稿，尚未提交，请打开学习通核对后手动提交`);
}

/** 用户点击“提交”后，把逐题草稿走完并执行最后一次正式提交（不重新调用 AI）。 */
async function submitHomeworkDraft(client: ChaoxingClient, task: TaskRow, job: AutomationJob): Promise<void> {
  const { page: openedPage, first } = await openHomeworkStart(client, task);
  appendLog(job.id, `准备提交已有草稿：共 ${first.total} 题`);
  let page = openedPage;
  let q = first;
  for (let step = 0; step < first.total; step++) {
    if (q.index !== step) throw new ManualRequired(`提交草稿顺序异常：期望第 ${step + 1} 题，页面显示第 ${q.index + 1} 题`);
    const saved = q.savedAnswer ? normalizeObjectiveAnswer(q.savedAnswer, q) : '';
    const valid = q.qtype === 'judgement'
      ? ['true', 'false'].includes(saved)
      : q.qtype === 'multiple' ? saved.length >= 2 : saved.length === 1;
    if (!valid) throw new ManualRequired(`第 ${step + 1} 题草稿答案为空或无法识别，已停止提交；请先检查草稿`);
    const isLast = step === first.total - 1;
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(q.form)) form.set(k, v);
    form.set(q.answerField, saved);
    form.set('tempSave', isLast ? 'false' : 'true');
    const res = await client.request(`https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=${isLast ? 'false' : 'true'}`, {
      method: 'POST', body: form,
      headers: {
        Referer: page.finalUrl, Origin: 'https://mooc1-api.chaoxing.com',
        'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
    });
    let json: any = {};
    try { json = JSON.parse(res.text); } catch { /* handled below */ }
    if (!json.status) throw new ManualRequired(`第 ${step + 1} 题提交失败：${String(json.msg || parsedErrorMessage(res.text)).slice(0, 160)}`);
    jobProgress(job.id, 5 + Math.round(((step + 1) / first.total) * 90));
    if (!isLast) {
      q.work.workAnswerId = String(json.answerId || q.work.workAnswerId || '');
      if (!q.work.workAnswerId) throw new ManualRequired('学习通未返回作答记录 ID，无法继续提交');
      await sleep(650);
      page = await client.request(homeworkNextUrl(q.work, step + 1));
      q = parseHomeworkPage(page.text);
    } else {
      appendLog(job.id, `作业已正式提交（${first.total} 题）`);
    }
  }
}

/** UI 的“提交”按钮：同步使用当前草稿直接交卷，不排到后台队列，也不重新调用 AI。 */
export async function submitHomeworkDirect(taskId: string): Promise<{ jobId: number; message: string }> {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new ManualRequired('任务不存在');
  if (task.kind !== 'homework') throw new ManualRequired('只有作业支持直接提交');
  if (task.completed) throw new ManualRequired('这份作业已经提交或完成，无需重复提交');
  const conflict = get<{ id: number }>("SELECT id FROM automation_jobs WHERE task_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1", taskId);
  if (conflict) throw new ManualRequired('该作业正在自动处理中，请等待当前任务结束后再提交');
  const client = await getChaoxingClient();
  const now = nowIso();
  const inserted = run(
    "INSERT INTO automation_jobs(task_id, kind, title, status, progress, message, log, created_at, started_at, attempts) VALUES (?, 'homework_submit', ?, 'running', 0, '直接提交中', '', ?, ?, 1)",
    task.id, task.title, now, now,
  );
  const jobId = Number(inserted.lastInsertRowid);
  const job = get<AutomationJob>('SELECT * FROM automation_jobs WHERE id = ?', jobId)!;
  appendLog(jobId, '直接提交：使用当前草稿，不重新调用 AI');
  try {
    await submitHomeworkDraft(client, task, job);
    const doneAt = nowIso();
    run("UPDATE tasks SET completed = 1, completed_at = ?, completion_source = 'automation', active = 0 WHERE id = ?", doneAt, task.id);
    run("UPDATE automation_jobs SET status = 'completed', progress = 100, message = ?, finished_at = ? WHERE id = ?", '已提交', doneAt, jobId);
    resolveStaleAutomationJobs(task.id, jobId, '作业已提交，历史提示自动关闭');
    appendLog(jobId, '任务完成');
    notifyInApp('success', '作业已提交', task.title, task.id, 'automation');
    if (getSettingBool('autoPlanEnabled', true)) { try { buildAutoPlan({ trigger: '作业提交后重排' }); } catch { /* ignore */ } }
    return { jobId, message: '作业已提交' };
  } catch (error) {
    const manual = error instanceof ManualRequired;
    const message = (error as Error).message.slice(0, 300);
    run('UPDATE automation_jobs SET status = ?, message = ?, finished_at = ? WHERE id = ?', manual ? 'manual_required' : 'failed', message, nowIso(), jobId);
    appendLog(jobId, `${manual ? '提交未完成' : '提交失败'}：${message}`);
    if (manual) resolveOlderManualJobs(task.id, jobId);
    notifyInApp(manual ? 'warning' : 'error', manual ? '提交需要处理' : '提交失败', `${task.title}：${message}`, task.id, 'automation');
    throw error;
  }
}

function parsedErrorMessage(html: string): string {
  const text = cleanText(html);
  return text.slice(0, 120);
}

async function runChapterJob(job: AutomationJob, client: ChaoxingClient): Promise<void> {
  const task = get<TaskRow>('SELECT * FROM tasks WHERE id = ?', job.task_id);
  if (!task) throw new ManualRequired('任务不存在');
  if (!task.course_id) throw new ManualRequired('任务缺少课程信息');
  const course = get<CourseRow>('SELECT * FROM courses WHERE id = ?', task.course_id);
  if (!course) throw new ManualRequired('课程不存在，请先同步课程');
  let pointId = '';
  try { pointId = String(JSON.parse(task.raw || '{}')?.id || ''); } catch { /* ignore */ }
  if (!pointId) {
    const m = task.source_id.match(/^chapter:[^:]+:(.*)$/);
    pointId = m?.[1] || '';
  }
  if (!pointId) throw new ManualRequired('章节任务缺少知识点 ID');
  const parsedCourse = courseToParsed(course);
  jobProgress(job.id, 10);
  const { jobs, defaults, notOpen, emptyPage } = await client.fetchChapterJobs(parsedCourse, pointId);
  if (notOpen) throw new ManualRequired('章节尚未开放');
  // 学习通有些任务点没有附件（教师端空页面/仅挂任务点），需要调用 studentstudyAjax 才能把章节标记完成。
  const completeEmptyChapter = async (): Promise<boolean> => {
    const ajaxUrl = 'https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudyAjax?' + new URLSearchParams({
      courseId: course.source_id, clazzid: course.class_id, chapterId: pointId, cpi: course.cpi || '',
      verificationcode: '', mooc2: '1', microTopicId: '0', editorPreview: '0',
    }).toString();
    const referer = 'https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudy?' + new URLSearchParams({
      chapterId: pointId, courseId: course.source_id, clazzid: course.class_id, cpi: course.cpi || '', mooc2: '1',
    }).toString();
    // 学习通有时第一次请求只返回“还有任务点未完成”，需要重试才会落库完成状态。
    for (let attempt = 0; attempt < 3; attempt++) {
      await client.request(ajaxUrl, { headers: { Referer: referer } });
      for (const wait of [500, 1000]) {
        await sleep(wait);
        const check = await client.fetchCoursePoints(parsedCourse);
        if (check.find((p) => p.id === pointId)?.completed) return true;
      }
      await sleep(600);
    }
    return false;
  };
  if (emptyPage) {
    if (await completeEmptyChapter()) {
      appendLog(job.id, '空页面章节已确认完成');
      return;
    }
    throw new ManualRequired('空页面章节提交后学习通仍未标记完成，需人工检查');
  }
  if (jobs.length === 0) {
    if (await completeEmptyChapter()) {
      appendLog(job.id, '无附件章节已通过 studentstudyAjax 自动完成');
      return;
    }
    throw new ManualRequired('无附件章节调用 studentstudyAjax 后学习通仍未标记完成，请稍后重试');
  }
  appendLog(job.id, `发现 ${jobs.length} 个待处理任务点`);
  let processed = 0;
  const blockers: string[] = [];
  let awaitingCount = 0;
  let manualCount = 0;
  for (const chapterJob of jobs) {
    const label = `${chapterJob.type} · ${chapterJob.name}`;
    appendLog(job.id, `开始处理 ${label}`);
    try {
      if (chapterJob.type === 'video' || chapterJob.type === 'audio') {
        await processVideo(client, course, chapterJob, job.id);
      } else if (chapterJob.type === 'document') {
        await processDocument(client, course, chapterJob);
      } else if (chapterJob.type === 'read') {
        await processRead(client, course, chapterJob, defaults);
      } else if (chapterJob.type === 'live') {
        await processLive(client, course, chapterJob);
      } else if (chapterJob.type === 'work') {
        await processQuiz(client, course, chapterJob, defaults, job.id);
      } else {
        throw new ManualRequired(`暂不支持的任务点类型：${label}`);
      }
      processed++;
      jobProgress(job.id, 15 + Math.round((processed / jobs.length) * 75));
    } catch (error) {
      if (error instanceof ManualRequired) {
        manualCount++;
        blockers.push(`${label}（${error.message}）`);
        appendLog(job.id, `转人工：${label} — ${error.message}`);
        processed++;
        continue;
      }
      if (error instanceof AwaitingSubmit) {
        awaitingCount++;
        blockers.push(`${label}（${error.message}）`);
        appendLog(job.id, `等待手动提交：${label} — ${error.message}`);
        processed++;
        continue;
      }
      throw error;
    }
  }
  // 重新读取章节完成状态
  const points = await client.fetchCoursePoints(parsedCourse);
  const point = points.find((p) => p.id === pointId);
  if (point?.completed) {
    appendLog(job.id, '学习通已确认章节完成');
    return;
  }
  if (blockers.length > 0) {
    if (awaitingCount > 0 && manualCount === 0) {
      throw new AwaitingSubmit(`答案已保存为草稿，等待手动提交：${blockers.join('；').slice(0, 240)}`);
    }
    throw new ManualRequired(`已处理其余任务点；仍需人工：${blockers.join('；').slice(0, 240)}`);
  }
  if (point && !point.completed) throw new ManualRequired('任务点已执行，但学习通尚未标记为完成，请稍后刷新或手动检查');
}

async function processJob(job: AutomationJob, client: ChaoxingClient): Promise<void> {
  const task = job.task_id ? get<TaskRow>('SELECT * FROM tasks WHERE id = ?', job.task_id) : undefined;
  if (!task) throw new ManualRequired('任务不存在');
  if (job.kind === 'chapter' || task.kind === 'chapter') {
    await runChapterJob(job, client);
    return;
  }
  if (job.kind === 'homework_check') {
    await checkHomeworkDraft(client, task, job);
    return;
  }
  if (job.kind === 'homework_submit') {
    await submitHomeworkDraft(client, task, job);
    return;
  }
  if (job.kind === 'homework' || task.kind === 'homework') {
    await processHomework(client, task, job);
    return;
  }
  if (task.kind === 'exam') throw new ManualRequired('考试自动作答受限于手机端或人脸验证，已转人工处理');
  if (task.kind === 'activity' || task.kind === 'live') throw new ManualRequired('课堂活动/直播签到需要实时令牌，已转人工处理');
  throw new ManualRequired('该类型暂未配置自动处理器');
}

async function drainQueue(): Promise<void> {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const job = all<AutomationJob>("SELECT * FROM automation_jobs WHERE status = 'queued' ORDER BY id LIMIT 1")[0];
      if (!job) break;
      run("UPDATE automation_jobs SET status = 'running', started_at = ?, message = ?, attempts = attempts + 1 WHERE id = ?", nowIso(), '执行中', job.id);
      appendLog(job.id, '开始执行');
      try {
        const client = await getChaoxingClient();
        await processJob(job, client);
        const task = job.task_id ? get<TaskRow>('SELECT * FROM tasks WHERE id = ?', job.task_id) : undefined;
        if (task) {
          run("UPDATE tasks SET completed = 1, completed_at = ?, completion_source = 'automation', active = 0 WHERE id = ?", nowIso(), task.id);
          resolveStaleAutomationJobs(task.id, job.id, '已由后续成功任务解决');
          notifyInApp('success', '自动学习已完成', task.title, task.id, 'automation');
        }
        run("UPDATE automation_jobs SET status = 'completed', progress = 100, message = ?, finished_at = ? WHERE id = ?", '已完成', nowIso(), job.id);
        appendLog(job.id, '任务完成');
        logActivity('automation', `自动处理完成：${job.title}`, { jobId: job.id });
        if (getSettingBool('autoPlanEnabled', true)) { try { buildAutoPlan({ trigger: '任务完成后重排' }); } catch { /* ignore */ } }
      } catch (error) {
        const awaiting = error instanceof AwaitingSubmit;
        const manual = error instanceof ManualRequired;
        const status = awaiting ? 'awaiting_submit' : manual ? 'manual_required' : 'failed';
        const message = (error as Error).message.slice(0, 300);
        run('UPDATE automation_jobs SET status = ?, message = ?, finished_at = ? WHERE id = ?', status, message, nowIso(), job.id);
        appendLog(job.id, `${awaiting ? '等待手动提交' : manual ? '转人工处理' : '执行失败'}：${message}`);
        if (manual && job.task_id) resolveOlderManualJobs(job.task_id, job.id);
        if (awaiting && job.task_id) {
          resolveStaleAutomationJobs(job.task_id, job.id, '已由后续草稿/检查任务更新');
        }
        notifyInApp(
          awaiting ? 'info' : manual ? 'warning' : 'error',
          awaiting ? '答案已保存，等待你手动提交' : manual ? '需要手动处理' : '自动处理失败',
          `${job.title}：${message}`, job.task_id, 'automation',
        );
      }
    }
  } finally {
    working = false;
  }
}

function getSettingBool(key: string, fallback: boolean): boolean {
  const row = get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try { return Boolean(JSON.parse(row.value)); } catch { return fallback; }
}

export function kickAutomationWorker(): void {
  setTimeout(() => { void drainQueue().catch((e) => console.error('[automation]', e)); }, 50);
}

export function startAutomationLoop(intervalMs = 5000): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => { void drainQueue().catch((e) => console.error('[automation]', e)); }, intervalMs);
  kickAutomationWorker();
}

export function stopAutomationLoop(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}
