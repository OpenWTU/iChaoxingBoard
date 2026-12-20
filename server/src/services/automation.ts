import { all, get, run, logActivity, resolveStaleAutomationJobs, resolveOlderManualJobs } from '../db.ts';
import type { CourseRow, TaskRow } from '../types.ts';
import { getChaoxingClient } from './session.ts';
import { AuthError, ChaoxingClient, ChaoxingError, VerificationRequiredError, verificationKind, invalidateHttpResponseCache } from '../chaoxing/client.ts';
import type { ChapterJob, ParsedCourse } from '../chaoxing/parsers.ts';
import { classifyQuestionType, cleanText, parseDeadline } from '../chaoxing/parsers.ts';
import { decodeFontText } from '../chaoxing/fontDecoder.ts';
import * as cheerio from 'cheerio';
import { vault } from '../vault.ts';
import { nowIso } from '../time.ts';
import { notifyInApp } from './notifier.ts';
import { buildAutoPlan } from './planner.ts';
import type { AiTraceContext } from './ai/trace.ts';
import type { AiConfig, AiQuestion as ParsedQuestion } from './ai/types.ts';
import { askAi } from './ai/ask.ts';
import { reviewDraftWithPro } from './ai/review.ts';
import { answerQuestion, answerQuestionDetailed, normalizeAnswer } from './ai/answer.ts';
import { extractImageUrls } from '../chaoxing/images.ts';
import { ManualRequired, AwaitingSubmit } from './errors.ts';
import { chapterOutcome, describeChapterSummary, planChapterPoints, summarizeChapterPoints, type ChapterPointResult } from './chapterProgress.ts';
import { clearPointStates, loadPointStates, savePointState } from './chapterResume.ts';
import { playVideoInBrowser } from './browserVideo.ts';
import { playVideoDirect } from './directVideo.ts';
import { answerVideoQuiz } from './videoQuiz.ts';
import { hasInteractiveVideoMetadata } from './videoPageRuntime.ts';
import { getAutomationConcurrency, getVideoConcurrency, mapVideoLimit } from './videoScheduler.ts';
import { noteRateLimit, isRatePaused } from './rateControl.ts';
import { cancelAndroidVideosForJob, isAndroidShell, playVideoOnAndroid, type AndroidVideoResult } from './androidVideo.ts';
import { processExam } from './exam.ts';
import { createVerificationSession } from './verification.ts';
export { askAi, reviewDraftWithPro };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface AutomationJob {
  id: number; task_id: string | null; kind: string; title: string; status: string;
  progress: number; message: string; log: string; created_at: string; started_at: string | null; finished_at: string | null;
}

let workerTimer: NodeJS.Timeout | null = null;
let activeWorkers = 0;
const jobAborts = new Map<number, AbortController>();

/** 取消正在执行的 automation job 的 AbortSignal（Android 另外会取消请求队列）。 */
export function abortAutomationJob(jobId: number): boolean {
  const controller = jobAborts.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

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

async function processVideo(client: ChaoxingClient, course: CourseRow, job: ChapterJob, jobId: number, signal?: AbortSignal, taskId?: string): Promise<void> {
  if (signal?.aborted) throw new Error('视频任务已取消');
  if (!job.objectid) throw new ManualRequired('视频任务缺少 objectid');
  const otherInfo = job.otherinfo || String((job.raw as any)?.otherInfo || (job.raw as any)?.otherinfo || '');
  const rawKnowledge = String((job.raw as any)?.knowledgeId || (job.raw as any)?.knowledgeid || (job.raw as any)?.knowledge_id || '').trim();
  const pointId = rawKnowledge || otherInfo.match(/nodeId_([^-_\s]+)/)?.[1] || '';
  if (!pointId) throw new ManualRequired('视频任务缺少章节知识点 ID');
  const speed = Number(process.env.STUDY_VIDEO_SPEED || 1) || 1;
  const mode = String(process.env.STUDY_VIDEO_MODE || 'auto').toLowerCase();
  const interactive = hasInteractiveVideoMetadata(job.raw) || hasInteractiveVideoMetadata(job.otherinfo);
  const forceDirect = process.env.STUDY_VIDEO_FORCE_DIRECT === '1';
  const canDirect = !interactive || forceDirect;
  if (interactive && !forceDirect) {
    appendLog(jobId, '检测到视频互动题/时间轴元数据，跳过 direct 快路径，使用页面真实播放');
  }
  const onVideoQuiz = (quiz: Parameters<typeof answerVideoQuiz>[0]) => answerVideoQuiz(quiz, client, { jobId });
  let directError = '';
  let result: AndroidVideoResult & { duration: number; playedTo: number };

  if (canDirect && mode !== 'browser' && mode !== 'android-webview') {
    appendLog(jobId, `直接协议上报视频进度（${mode === 'direct' ? '仅 direct' : 'direct 优先'}）`);
    try {
      const direct = await playVideoDirect({
        client, course, job, speed, signal, ...(taskId ? { taskId } : {}),
        onProgress: (percent) => jobProgress(jobId, 20 + Math.round(percent * 0.75)),
        onLog: (line) => appendLog(jobId, line),
      });
      if (direct.passed) {
        appendLog(jobId, `直接协议上报通过（${Math.round(direct.playedTo)}/${Math.round(direct.duration)} 秒）`);
        return;
      }
      directError = direct.message;
      appendLog(jobId, `直接协议未通过：${direct.message}`);
      if (mode === 'direct') throw new Error(direct.message);
    } catch (error) {
      if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
      if (mode === 'direct') throw error;
      directError = (error as Error).message;
      appendLog(jobId, `直接协议失败，切换兜底：${directError}`);
    }
  }

  if (mode === 'android-webview' || (mode === 'auto' && isAndroidShell())) {
    appendLog(jobId, '使用应用内浏览器真实播放视频（Android WebView，由页面播放器原生上报进度）');
    result = await playVideoOnAndroid({
      cookies: client.jar.toJSON(),
      course: { sourceId: String(course.source_id), classId: String(course.class_id), cpi: String(course.cpi || '') },
      knowledgeId: pointId,
      objectId: String(job.objectid),
      title: job.name || '视频任务',
      speed,
      jobId,
      signal,
      onVideoQuiz,
      onProgress: (percent) => jobProgress(jobId, 20 + Math.round(percent * 0.75)),
      onLog: (line) => appendLog(jobId, line),
    });
  } else {
    appendLog(jobId, '使用无头浏览器真实播放视频（由页面播放器原生上报进度）');
    result = await playVideoInBrowser({
      cookies: client.jar.toJSON(),
      course: { sourceId: String(course.source_id), classId: String(course.class_id), cpi: String(course.cpi || '') },
      knowledgeId: pointId,
      objectId: String(job.objectid),
      speed,
      signal,
      onVideoQuiz,
      onProgress: (percent) => jobProgress(jobId, 20 + Math.round(percent * 0.75)),
      onLog: (line) => appendLog(jobId, line),
    });
  }
  if (result.verification) {
    // 页面兜底落到风控/验证页不是失败：统一转成验证会话，弹窗完成后任务自动续跑。
    noteRateLimit('视频页面触发验证/风控');
    throw new VerificationRequiredError(result.verification.message || '学习通要求完成安全验证，请在弹窗中完成验证', {
      verifyUrl: result.verification.verifyUrl,
      kind: (result.verification.kind as any) || verificationKind(`${result.verification.message} ${result.verification.verifyUrl}`, {}),
    });
  }
  if (!result.passed && result.manual) throw new ManualRequired(result.message);
  if (!result.passed) throw new Error(directError ? `${directError}；兜底失败：${result.message}` : result.message);
  appendLog(jobId, `视频真实播放已通过（观看至 ${Math.round(result.playedTo)}/${Math.round(result.duration)} 秒）`);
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

/** 电子书/教材类任务点：走学习通 job/book 接口，不拿 multimedia/log 或 HTTP 200 当完成。 */
export function buildBookJobUrl(course: CourseRow, job: ChapterJob, now = Date.now()): string {
  const otherInfo = job.otherinfo || String((job.raw as any)?.otherInfo || '');
  const knowledgeId = String((job.raw as any)?.knowledgeId || (job.raw as any)?.knowledgeid || '').trim()
    || otherInfo.match(/nodeId_(.*?)-/)?.[1] || String((job.raw as any)?.property?.knowledgeId || '');
  if (!knowledgeId) throw new ManualRequired('电子书任务缺少知识点 ID');
  const params = new URLSearchParams({
    jobid: job.jobid,
    knowledgeid: knowledgeId,
    courseid: String(course.source_id),
    clazzid: String(course.class_id),
    jtoken: job.jtoken || '',
    _dc: String(now),
  });
  return `https://mooc1.chaoxing.com/mooc-ans/job/book?${params.toString()}`;
}

async function processBook(client: ChaoxingClient, course: CourseRow, job: ChapterJob): Promise<void> {
  const res = await client.request(buildBookJobUrl(course, job), {
    headers: { Referer: 'https://mooc1.chaoxing.com/ananas/modules/book/index.html' },
  });
  const text = cleanText(res.text || '');
  if (res.status >= 400) throw new ManualRequired(`电子书任务提交失败（HTTP ${res.status}）：${text.slice(0, 120)}`);
}

/** 根据讨论题目生成一条简短、贴合题意的回复（C 语言常见讨论题模板 + 通用兜底）。 */
function discussionReplyContent(job: ChapterJob): string {
  const title = cleanText(String(job.name || '')).replace(/[？?。!！\s]+$/g, '');
  const detail = cleanText(String((job.raw as any)?.property?.detail || ''));
  const matchText = `${title} ${detail}`;
  if (/if\s*-?\s*else/i.test(matchText) && /两个\s*if|2\s*个\s*if/i.test(matchText)) {
    return 'if-else 是二选一的分支结构：条件成立执行 if 分支，否则执行 else 分支，两个分支互斥；而连续写两个 if 时，每个 if 都会各自独立判断一次：条件都成立时两个分支都会执行，都不成立时都不执行。以题中代码为例，i 先经 if-else 变为 6，后面的两个独立 if 条件都不成立，所以 i 最终仍为 6。';
  }
  if (/数组/.test(title) && /指针/.test(title)) {
    return '数组名表示一段连续存储空间的首地址，数组元素可以通过下标访问；指针是保存地址的变量，通过解引用访问目标内存。数组名在多数表达式中会退化为指向首元素的指针，但数组本身不是指针，sizeof 数组得到整个数组的字节数，而 sizeof 指针得到指针大小。';
  }
  if (/return|返回值/.test(title)) {
    return '函数通过 return 把结果返回给调用者，return 语句执行后函数立即结束；没有返回值的函数用 void 声明。返回值的类型应与函数声明的返回类型一致，主函数 main 通常返回 0 表示程序正常结束。';
  }
  if (/循环|while|for/.test(title)) {
    return '循环语句要保证循环条件最终能变为假，否则会形成死循环；while 先判断条件再执行循环体，do-while 至少执行一次循环体，for 把初始化、条件判断和迭代放在一起，适合次数明确的循环。';
  }
  if (/函数|参数/.test(title)) {
    return '函数把一段可复用的逻辑封装起来，通过参数接收数据、通过返回值返回结果。C 语言中实参与形参按值传递，形参是实参的副本；如果需要在函数内修改调用方的变量，应传入变量的地址（指针）。';
  }
  const topic = title ? `“${title}”` : '这个问题';
  return `关于${topic}，我的理解是：${detail ? '结合题目给出的代码和条件，' : ''}应按照程序实际执行流程逐步分析，注意条件是否成立、分支是否执行以及变量在每一步后的取值变化，最终结论以程序的运行结果为准。`;
}

/**
 * 讨论/主题讨论任务（insertbbs）：打开主题讨论页并回复一次，回复后学习通把该任务点标记完成。
 * 页面流程参考学习通模块：bbscircle/chapter 跳 groupweb 主题，POST addReplys 提交回复。
 */
async function processDiscussion(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>, jobId?: number): Promise<void> {
  const topicId = String(job.mid || (job.raw as any)?.property?.mid || '').trim();
  if (!topicId) throw new ManualRequired('讨论任务缺少主题 ID');
  const knowledgeId = job.otherinfo?.match(/nodeId_(.*?)-/)?.[1] || String(defaults.knowledgeid || '');
  const query = new URLSearchParams({
    mtopicid: topicId, jobid: job.jobid || '', isPortal: 'false', knowledgeid: knowledgeId,
    ut: 's', clazzId: course.class_id, courseid: course.source_id,
    isJob: job.job === false ? 'false' : 'true',
  });
  if (job.enc) query.set('enc', job.enc);
  const chapterUrl = `https://mooc1.chaoxing.com/mooc-ans/bbscircle/chapter?${query.toString()}`;
  const studyReferer = `https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudy?chapterId=${knowledgeId}&courseId=${course.source_id}&clazzid=${course.class_id}&cpi=${course.cpi || ''}`;
  const finishedRe = /id=["']isFinished["'][^>]*value=["']true["']/i;
  const first = await client.request(chapterUrl, { headers: { Referer: studyReferer } });
  if (finishedRe.test(first.text)) {
    if (jobId) appendLog(jobId, '讨论题此前已完成');
    return;
  }
  const dataMatch = first.text.match(/id=["']topicMainDiv["'][^>]*\sdata=["']([^"']+)["']/i);
  if (!dataMatch) throw new ManualRequired('未解析到讨论主题地址（主题讨论入口异常）');
  const topicUrl = dataMatch[1].replace(/&amp;/g, '&');
  let topicUuid = '';
  let bbsid = '';
  try {
    const m = new URL(topicUrl).pathname.match(/\/bbs\/([^/]+)\/([^/]+)\/replysList/i);
    if (m) { bbsid = m[1]; topicUuid = m[2]; }
  } catch { /* 下面统一报错 */ }
  if (!bbsid || !topicUuid) throw new ManualRequired('讨论主题链接无法识别');

  const topicRes = await client.request(topicUrl, { headers: { Referer: chapterUrl }, cache: 'bypass' });
  const urlToken = topicRes.text.match(/urlToken\s*:\s*['"]([a-f0-9]+)['"]/i)?.[1] || '';
  if (!urlToken) throw new ManualRequired('讨论页缺少 urlToken，可能登录态已变化');
  const content = discussionReplyContent(job);
  // 与页面 $.post 完全一致：topic_content 由前端 encodeURIComponent 后放进表单。
  const form = new URLSearchParams({
    courseId: course.source_id, classId: course.class_id, replyId: '-1',
    topic_content: encodeURIComponent(content), urlToken, bbsid,
  });
  const postUrl = `https://groupweb.chaoxing.com/pc/invitation/${encodeURIComponent(topicUuid)}/addReplys`;
  const postRes = await client.request(postUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://groupweb.chaoxing.com',
      Referer: topicUrl,
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: form.toString(),
  });
  let data: any = null;
  try { data = JSON.parse(postRes.text); } catch { /* 非 JSON */ }
  if (postRes.status >= 400 || data?.status === false || data?.status === 0) {
    throw new ManualRequired(`讨论回复提交失败：${cleanText(String(data?.msg || postRes.text || '空响应')).slice(0, 100)}`);
  }
  if (jobId) appendLog(jobId, '讨论题回复已提交，正在确认学习通完成状态');
  // 回复后学习通一般立即把任务点标为完成；短暂回查 isFinished，未即时更新则交给章节最终完成校验。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const check = await client.request(chapterUrl, { headers: { Referer: studyReferer }, cache: 'bypass' });
      if (finishedRe.test(check.text)) { if (jobId) appendLog(jobId, '讨论题已被学习通确认完成'); return; }
    } catch (error) {
      if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
    }
    await sleep(900);
  }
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

export function parseQuizQuestions(html: string, opts: { allowSubmitted?: boolean } = {}): { form: Record<string, string>; questions: ParsedQuestion[]; answers: Record<string, string>; reviewState: 'open' | 'failed' | 'submitted' } {
  const $ = cheerio.load(html);
  const hasSecretFont = /id=["']cxSecretStyle["']/i.test(html);
  const decode = (value: string) => hasSecretFont ? decodeFontText(html, value).text : value;
  const form = $('form').first();
  if (!form.length) throw new ManualRequired('未找到答题表单');

  // 已提交的测验页会直接展示“我的答案 / 正确答案 / 得分”。未及格时学习通允许重做，
  // allowSubmitted 模式下继续解析题目并重新作答（对应“未达到及格线，请重做”）。
  const reviewAnswers = form.find('.correctAnswerBx .answerCon, .myAnswerBx .answerCon')
    .filter((_, el) => cleanText($(el).text()).length > 0).length;
  const failedReview = /未达到及格线|未达到通过标准|未通过|请重做/.test(html);
  const reviewState: 'open' | 'failed' | 'submitted' = reviewAnswers > 0 ? (failedReview ? 'failed' : 'submitted') : 'open';
  if (reviewAnswers > 0 && !opts.allowSubmitted) {
    throw new ManualRequired('该测验已提交并显示答案，学习通不允许在这里重复提交；请在原页面查看成绩或等待教师开放重做');
  }
  // 选项显示字母 → 真实提交值（随机选项时 li 里 .num_option 的 data 才是服务端要的值）。
  const readOptions = (liNodes: any, images?: string[]): { texts: string[]; values: string[] } => {
    const texts: string[] = [];
    const values: string[] = [];
    liNodes.each((__: number, li: any) => {
      const liNode = $(li);
      // 注意：学习通 li 的 aria-label 前缀可能是随机化前的原始字母（如显示 A、aria-label="B int选择"），
      // 不能用 aria-label 作为选项文本，否则 AI 会把原始字母当成显示字母而选错。使用可见文本并去掉显示标签。
      const rawText = decode(cleanText(liNode.text()));
      const t = rawText.replace(/^\s*[A-Za-z]\s*[、.．:：)）]?\s+/, '').trim() || rawText;
      if (images) for (const imageUrl of extractImageUrls($, liNode)) images.push(imageUrl);
      if (!t) return;
      const num = liNode.find('.num_option, .num_option_dx').first();
      let value = String(num.attr('data') || '').trim();
      if (!value) {
        const label = cleanText(num.text()).trim();
        value = /^[A-Za-z]$/.test(label) ? label.toUpperCase() : String.fromCharCode(65 + texts.length);
      }
      texts.push(t);
      values.push(value);
    });
    return { texts, values };
  };

  const fields: Record<string, string> = {};
  form.find('input[name]').each((_, el) => {
    const name = $(el).attr('name') || '';
    // 只排除每题答案字段 answer<数字>/answertype<数字>；answerId/answerwqbid 等隐藏字段要保留。
    if (name && !/^answer\d+$/.test(name) && !/^answertype/.test(name) && name !== 'answerwqbid') {
      fields[name] = $(el).attr('value') || '';
    }
  });
  const answers: Record<string, string> = {};
  const questions: ParsedQuestion[] = [];
  const typeMap: Record<string, ParsedQuestion['type']> = { '0': 'single', '1': 'multiple', '2': 'completion', '3': 'judgement', '4': 'shortanswer' };
  const typeToCode: Record<string, string> = { single: '0', multiple: '1', completion: '2', judgement: '3', shortanswer: '4', unknown: '' };
  const detectType = (label: string, classText: string, code: string): ParsedQuestion['type'] => {
    const byLabel = classifyQuestionType(label, code);
    if (byLabel !== 'unknown') return byLabel;
    if (typeMap[code]) return typeMap[code];
    if (/ans-[a-z]+/.test(classText)) return 'single';
    return 'unknown';
  };

  let nodes = form.find('div.TiMu.singleQuesId') as ReturnType<typeof form.find>;
  if (!nodes.length) nodes = form.find('div.singleQuesId') as ReturnType<typeof form.find>;
  // 新版章节测验（work.html）可能把题目放在 .aiArea 内的 .TiMu.newTiMu，不再带 singleQuesId。
  if (!nodes.length) {
    nodes = form.find('div.TiMu').filter((_, el) => $(el).find('.Zy_TItle').length > 0) as ReturnType<typeof form.find>;
  }
  // 阅读理解/共用题干页面用 .questionLi 承载，外层没有 .TiMu/.Zy_TItle。
  if (!nodes.length) {
    nodes = form.find('div.questionLi, .questionLi') as ReturnType<typeof form.find>;
  }
  nodes.each((_, el) => {
    const node = $(el);
    // 阅读理解/共用题干类复合题：外层只放共用题干，真正小题在 .mark_read > .mark_item。
    // 不展开会把多个小题压成一道，答案也只落到第一个小题上。
    const readingItems = node.find('.mark_read > .mark_item').length
      ? node.find('.mark_read > .mark_item')
      : node.find('.mark_read .mark_item');
    if (readingItems.length > 0) {
      const sharedStemEl = node.find('.mark_name').first();
      const sharedStem = decode(cleanText(sharedStemEl.text()))
        .replace(/^\s*[［\[（【(]\s*阅读理解\s*题?\s*[］\]）】)]\s*/, '');
      const sharedImages = extractImageUrls($, sharedStemEl);
      readingItems.each((subIndex, subEl) => {
        const subNode = $(subEl);
        const stemEl = subNode.find('.mark_name').first().length ? subNode.find('.mark_name').first() : subNode;
        const subLabel = decode(cleanText(subNode.find('.newZy_TItle, .colorShallow').first().text()));
        const subStem = decode(cleanText(stemEl.text())).replace(/^\s*[（(]\s*\d{1,3}\s*[)）]\s*/, '');
        const answerInput = subNode.find('input[name*="answer"], input[id*="answer"]').first();
        const rawName = String(answerInput.attr('name') || answerInput.attr('id') || '');
        const id = String(subNode.attr('data') || rawName.replace(/^answer/, '') || `${node.attr('data') || 'reading'}-${subIndex + 1}`);
        if (!id) return;
        const readOpts = readOptions(subNode.find('ul li'), sharedImages);
        const options = readOpts.texts;
        const optionValues = readOpts.values;
        const title = [sharedStem, subStem].filter(Boolean).join(' ') || `第 ${questions.length + 1} 题（图片题）`;
        const type = detectType(subLabel || title, String(subNode.attr('class') || ''), '');
        const typeCode = typeToCode[type] || '';
        const images = [...new Set(sharedImages)];
        questions.push({ id, type, title, options, optionValues, ...(images.length ? { images: images.slice(0, 8) } : {}), parentId: String(node.attr('data') || node.find('input[name*="answer"]').first().attr('name') || 'reading'), subQuestionIndex: subIndex, sharedStem });
        if (typeCode) answers[`answertype${id}`] = typeCode;
        if (!(`answer${id}` in answers)) answers[`answer${id}`] = '';
      });
      return;
    }
    const isNewLayout = node.hasClass('TiMu');
    const id = node.attr('data') || node.find('.TiMu').attr('data') || '';
    let typeCode = isNewLayout ? '' : (node.find('div.TiMu').attr('data') || '');
    const titleEl = node.find('div.Zy_TItle').first();
    const label = decode(cleanText(titleEl.find('.colorShallow, .newZy_TItle').first().text()));
    if (!isNewLayout && !typeCode) typeCode = node.find('div.TiMu').attr('data') || '';
    const rawTitle = decode(cleanText(titleEl.text()));
    const sectionLabel = decode(cleanText(node.closest('.aiArea').find('.newTestType').first().text()));
    const images = extractImageUrls($, titleEl);
    const title = rawTitle || (images.length ? `第 ${questions.length + 1} 题（图片题）` : '');
    const type = detectType(label || sectionLabel || title, String(node.attr('class') || ''), typeCode);
    if (!typeCode) typeCode = typeToCode[type] || '';
    const readOpts = readOptions(node.find('ul li'), images);
    const options = readOpts.texts;
    const optionValues = readOpts.values;
    if (!id) return;
    questions.push({ id, type, title, options, optionValues, ...(images.length ? { images: [...new Set(images)].slice(0, 8) } : {}) });
    node.find('input[name*="answer"], textarea[name*="answer"], select[name*="answer"]').each((__, input) => {
      const name = $(input).attr('name') || '';
      if (name.includes(id) && !(name in answers)) answers[name] = $(input).attr('value') || '';
    });
    if (typeCode) answers[`answertype${id}`] = typeCode;
    if (!(`answer${id}` in answers)) answers[`answer${id}`] = '';
  });
  fields.answerwqbid = questions.map((q) => `${q.id},`).join('');
  return { form: fields, questions, answers, reviewState };
}

function escapeHtmlText(text: string): string {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** AI 返回的是选项数组位置字母（A/B/...）；学习通随机选项时需映射回真实提交值（span data）。 */
function mapQuizOptionAnswer(question: ParsedQuestion, answer: string): string {
  const text = String(answer || '').trim();
  if (!text) return '';
  if (question.type === 'judgement' || question.type === 'completion' || question.type === 'shortanswer' || question.type === 'unknown') return text;
  const values = (question as any).optionValues as string[] | undefined;
  if (!values || !values.length) return text;
  const letters = text.toUpperCase().match(/[A-Z]/g) || [];
  const mapped = letters.map((letter) => values[letter.charCodeAt(0) - 65] || '').filter(Boolean);
  if (!mapped.length) return text;
  return question.type === 'multiple' ? [...new Set(mapped)].sort().join('') : mapped[0];
}

async function processQuiz(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>, jobId: number): Promise<void> {
  const workId = job.jobid.replace(/^work-/, '');
  const params = new URLSearchParams({
    api: '1', workId, jobid: job.jobid, originJobId: job.jobid, needRedirect: 'true', skipHeader: 'true',
    knowledgeid: String(defaults.knowledgeid || ''), ktoken: String(defaults.ktoken || ''), cpi: String(defaults.cpi || course.cpi || ''),
    ut: 's', clazzId: course.class_id, type: '', enc: job.enc || '', mooc2: '1', courseid: course.source_id,
  });
  const workUrl = `https://mooc1.chaoxing.com/mooc-ans/api/work?${params.toString()}`;
  const referer = 'https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudy';
  const autoSubmit = Boolean(vault.get<AiConfig>('ai', {}).autoSubmit);
  const pointId = job.otherinfo?.match(/nodeId_(.*?)-/)?.[1] || String(defaults.knowledgeid || '');
  const parsedCourse: any = { courseId: course.source_id, classId: course.class_id, cpi: course.cpi || '', name: course.name, teacher: course.teacher || '', enc: course.enc || '', coverUrl: course.cover_url || '' };
  const maxAttempts = autoSubmit ? Math.max(1, Math.min(5, Number(process.env.STUDY_QUIZ_RETRY_ATTEMPTS) || 3)) : 1;
  let pageRes = await client.request(workUrl, { headers: { Referer: referer }, cache: 'bypass' });
  if (/教师未创建完成该测验/.test(pageRes.text)) throw new ManualRequired('教师尚未创建完成该测验');

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      await sleep(1200);
      pageRes = await client.request(workUrl + '&_=' + Date.now(), { headers: { Referer: referer }, cache: 'bypass' });
    }
    let parsed: ReturnType<typeof parseQuizQuestions>;
    try {
      parsed = parseQuizQuestions(pageRes.text, { allowSubmitted: true });
    } catch (error) {
      if (error instanceof ManualRequired) throw error;
      throw new ManualRequired(`测验页面解析失败：${(error as Error).message}`);
    }
    if (parsed.reviewState === 'submitted') {
      // 不是“未达到及格线，请重做”的已提交状态：可能等待批阅/已通过但章节尚未刷新。
      let passed = false;
      for (let wait = 0; wait < 3 && !passed; wait++) {
        if (wait) await sleep(1200);
        try { passed = Boolean((await client.fetchCoursePoints(parsedCourse, { fresh: true })).find((p: any) => p.id === pointId)?.completed); }
        catch (error) { if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error; }
      }
      if (passed) { appendLog(jobId, '章节测验已通过'); return; }
      throw new ManualRequired('测验已提交，等待教师批阅或等待学习通确认通过');
    }
    if (parsed.questions.length === 0) throw new ManualRequired('未解析到题目');
    appendLog(jobId, attempt === 1 ? `测验含 ${parsed.questions.length} 道题，正在请求 AI 作答` : `第 ${attempt} 次重做：测验含 ${parsed.questions.length} 道题，正在请求 AI 作答`);
    const aiAnswers: Record<string, string> = {};
    for (let qi = 0; qi < parsed.questions.length; qi++) {
      const question = parsed.questions[qi];
      const detailed = await answerQuestionDetailed({ ...question, index: qi + 1 }, client, { jobId });
      aiAnswers[question.id] = detailed.answer;
      appendLog(jobId, `第 ${qi + 1} 题 AI 采样 ${detailed.sampleCount} 次，${detailed.answer ? `置信度 ${Math.round(detailed.confidence * 100)}%` : '未形成一致答案'}`);
    }
    const submit: Record<string, string> = { ...parsed.form, ...parsed.answers };
    for (const q of parsed.questions) {
      const ans = aiAnswers[q.id];
      if (ans === undefined || ans.trim() === '' || /^(unknown|无法识别|无法判断|看不清)$/i.test(ans.trim())) {
        throw new ManualRequired('AI 未能给出完整答案（可能是图片题无法识别或模型不支持图片），已停止提交');
      }
      if (q.type === 'completion') {
        // 填空题真实页面是 UEditor：字段 answerEditor<qid><空序号>，值为富文本 HTML（真站抓包确认）。
        const size = Math.max(1, Math.min(20, Number(submit[`tiankongsize${q.id}`] || 1)));
        const parts = ans.split(/\n|\||;|；|\uFF5C/).map((v) => v.trim()).filter(Boolean);
        for (let j = 1; j <= size; j++) {
          const part = parts[j - 1] ?? (size === 1 ? ans.trim() : '');
          if (!part) throw new ManualRequired(`填空题第 ${j} 空 AI 未给出答案，已停止提交`);
          submit[`answerEditor${q.id}${j}`] = `<p>${escapeHtmlText(part)}</p>`;
        }
        delete submit[`answer${q.id}`];
      } else if (q.type === 'shortanswer') {
        submit[`answer${q.id}`] = `<p>${escapeHtmlText(ans.trim()).replace(/\n/g, '<br/>')}</p>`;
      } else {
        submit[`answer${q.id}`] = mapQuizOptionAnswer(q, ans).trim();
      }
    }
    const page$ = cheerio.load(pageRes.text);
    const formAction = String(page$('form').first().attr('action') || '');
    if (!formAction) throw new ManualRequired('未找到测验提交地址（form action 缺失）');
    let submitUrl: URL;
    try { submitUrl = new URL(formAction, pageRes.finalUrl); } catch { throw new ManualRequired('测验提交地址格式异常'); }
    // 交卷前校验与页面 btnBlueSubmit → validateTimeNew 一致（status=1 账号异常）。
    try {
      const vq = new URLSearchParams({ classId: course.class_id, courseId: course.source_id, knowledgeId: String(defaults.knowledgeid || ''), cpi: String(defaults.cpi || course.cpi || '') });
      const vr = await client.request(`https://mooc1.chaoxing.com/mooc-ans/work/validate?${vq.toString()}`, { headers: { Referer: pageRes.finalUrl }, cache: 'bypass' });
      let vj: any = null; try { vj = JSON.parse(vr.text); } catch { /* ignore */ }
      if (Number(vj?.status) === 1) throw new ManualRequired('交卷前校验提示账号异常（work/validate status=1），请检查登录态');
    } catch (error) {
      if (error instanceof ManualRequired || error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
    }
    if (autoSubmit) {
      // 正式交卷：<form action="addStudentWorkNewWeb?..."> + formType=post&saveStatus=1&version=N，pyFlag=''。
      submitUrl.searchParams.set('formType', 'post');
      submitUrl.searchParams.set('saveStatus', '1');
      submitUrl.searchParams.set('version', String(Number(submitUrl.searchParams.get('version') || 0) + 1));
      submit.pyFlag = '';
      submit.enc = submit.enc || '';
      if (!submit.answerId && submit.workAnswerId) submit.answerId = submit.workAnswerId;
    } else {
      const draft = new URL('https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNew');
      draft.searchParams.set('_classId', course.class_id);
      draft.searchParams.set('courseid', course.source_id);
      draft.searchParams.set('token', String(submit.enc_work || ''));
      draft.searchParams.set('totalQuestionNum', String(submit.totalQuestionNum || ''));
      draft.searchParams.set('ua', 'pc');
      draft.searchParams.set('formType', 'post');
      draft.searchParams.set('saveStatus', '1');
      draft.searchParams.set('version', '1');
      draft.searchParams.set('tempsave', '1');
      submitUrl = draft;
      submit.pyFlag = '1';
    }
    const res = await client.request(submitUrl.toString(), {
      method: 'POST', body: new URLSearchParams(submit),
      headers: { Referer: pageRes.finalUrl, 'X-Requested-With': 'XMLHttpRequest', Origin: 'https://mooc1.chaoxing.com', 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    let json: any = {};
    try { json = JSON.parse(res.text); } catch { /* ignore */ }
    if (!json.status) {
      const msg = String(json.msg || '').slice(0, 120);
      if (/已过期/.test(msg)) throw new ManualRequired('测验已过期，跳过');
      throw new ManualRequired(`测验${autoSubmit ? '交卷' : '保存'}未确认：${msg || '返回格式异常'}`);
    }
    if (!autoSubmit) {
      appendLog(jobId, '章节测验答案已保存为草稿（未提交）');
      throw new AwaitingSubmit('章节测验答案已全部保存为草稿，尚未提交；请打开学习通核对后手动提交');
    }
    appendLog(jobId, `章节测验已交卷（第 ${attempt} 次），正在回查结果`);
    let passed = false;
    for (let wait = 0; wait < 3 && !passed; wait++) {
      await sleep(1500);
      try {
        passed = Boolean((await client.fetchCoursePoints(parsedCourse, { fresh: true })).find((p: any) => p.id === pointId)?.completed);
        if (passed) { appendLog(jobId, '章节测验已通过，学习通确认章节完成'); return; }
      } catch (error) {
        if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
      }
    }
    if (attempt >= maxAttempts) throw new ManualRequired(`测验已提交 ${attempt} 次仍未达到及格线，已停止自动重做`);
    appendLog(jobId, `测验未通过及格线，准备第 ${attempt + 1} 次重做`);
  }
}

interface HomeworkQuestion {
  index: number;
  total: number;
  qid: string;
  qtype: 'single' | 'multiple' | 'judgement' | 'completion' | 'shortanswer';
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

export function parseHomeworkPage(html: string, opts: { totalFallback?: number } = {}): HomeworkQuestion {
  const $ = cheerio.load(html);
  const formEl = $('#submitTest');
  if (!formEl.length) throw new ManualRequired('作业页没有找到作答表单');
  const qtypeCode = String($('#questionDataType').first().attr('value') || '');
  const qtypeLabel = cleanText($('.Zy_TItle .newZy_TItle, .Zy_TItle .colorShallow, .questionType').first().text());
  const detected = classifyQuestionType(qtypeLabel, qtypeCode);
  const supportedHomeworkTypes = ['single', 'multiple', 'judgement', 'completion', 'shortanswer'] as const;
  if (!supportedHomeworkTypes.includes(detected as any)) {
    throw new ManualRequired(`第 ${Number($('#index').first().attr('value') || 0) + 1} 题是暂不支持的题型（type=${qtypeCode || detected}），需要人工作答`);
  }
  const qtype = detected as HomeworkQuestion['qtype'];
  const qid = String($('#questionId').first().attr('value') || '');
  const index = Number($('#index').first().attr('value') || 0);
  const countText = cleanText($('.spancard b').first().text());
  const m = countText.match(/(\d+)\s*\/\s*(\d+)/);
  // 部分作业模板（如手机端单题/段落翻译作业）没有 .spancard 的 n/N 标记，
  // 用作业详情页“共包含N道题目”作为总题数兜底。
  const total = m ? Number(m[2]) : Math.max(0, Number(opts.totalFallback) || 0);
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
  const isTextQuestion = qtype === 'completion' || qtype === 'shortanswer';
  if (!isTextQuestion && options.length < 2) throw new ManualRequired('未解析到作业选项');
  const title = rawTitle || (images.length ? `第 ${index + 1} 题（图片题）` : '');
  const answerInput = formEl.find('.answerInput').first();
  const answerField = String(answerInput.attr('name') || answerInput.attr('id') || '');
  if (!answerField) throw new ManualRequired('未找到当前题的答案字段');
  const savedAnswer = String(answerInput.attr('value') || answerInput.val() || '').trim();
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

export function isValidHomeworkAnswer(qtype: HomeworkQuestion['qtype'], answer: string): boolean {
  const value = String(answer ?? '').trim();
  if (!value) return false;
  if (qtype === 'judgement') return ['true', 'false'].includes(value);
  // 多选题的提示词允许“确认只有一个正确选项时返回单个字母”，校验必须与提示词一致；
  // 否则 AI 合法返回 A 时会被误判为“无法匹配选项”。多字母仍按去重排序后的字符串保存。
  if (qtype === 'multiple') return /^[A-Z]+$/.test(value) && value.length >= 1;
  if (qtype === 'single') return /^[A-Z]$/.test(value);
  return true;
}

/** 客观题答案归一化：优先按字母解析；若模型返回了完整选项正文，再按选项文本反查字母。 */
export function normalizeObjectiveAnswer(answer: string, q: HomeworkQuestion): string {
  const allowed = q.options.map((option) => option.letter).filter(Boolean);
  const direct = normalizeAnswer(answer, q.qtype, allowed);
  if (direct) return direct;
  if (q.qtype !== 'single' && q.qtype !== 'multiple') return '';
  const raw = cleanText(answer).replace(/\s+/g, '').toLowerCase();
  if (!raw) return '';
  const stripPrefix = (text: string) => cleanText(text).replace(/^[A-Za-z][、.．:：\s]*/, '').replace(/\s+/g, '').toLowerCase();
  const matched = q.options.filter((option) => {
    const text = stripPrefix(option.text || '');
    return text.length >= 2 && (raw === text || raw.includes(text) || text.includes(raw));
  }).map((option) => option.letter.toUpperCase());
  if (!matched.length) return '';
  return q.qtype === 'multiple' ? [...new Set(matched)].sort().join('') : matched[0];
}

function homeworkTotalFromDetail(detailHtml: string): number {
  const text = cleanText(cheerio.load(detailHtml)('body').text());
  const match = text.match(/共包含\s*(\d+)\s*道题目/);
  return match ? Number(match[1]) : 0;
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
  const totalFallback = homeworkTotalFromDetail(detail.text);
  const startUrl = new URL(`https://mooc1-api.chaoxing.com/mooc-ans${rawPath.replace(/&amp;/g, '&')}`);
  startUrl.searchParams.set('index', '0');
  let page = await client.request(startUrl.toString());
  let first: HomeworkQuestion;
  try { first = parseHomeworkPage(page.text, { totalFallback }); }
  catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`解析作业页失败：${(err as Error).message}`); }
  // 学习通会记住上次打开到第几题。入口若仍从中途开始，显式带 index=0 重新打开，确保从第一题完整作答。
  if (first.index !== 0) {
    page = await client.request(homeworkNextUrl(first.work, 0));
    try { first = parseHomeworkPage(page.text, { totalFallback }); }
    catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`重新打开第 1 题失败：${(err as Error).message}`); }
    if (first.index !== 0) throw new ManualRequired(`作业入口仍停在第 ${first.index + 1} 题，未能回到第 1 题，需要人工从第 1 题开始`);
  }
  const autoSubmit = Boolean(vault.get<AiConfig>('ai', {}).autoSubmit);
  appendLog(job.id, `共 ${first.total} 题，开始逐题 AI 作答（${autoSubmit ? '最后一题自动提交' : '全部只保存草稿，不提交'}）`);
  for (let step = 0; step < first.total; step++) {
    let q: HomeworkQuestion;
    try { q = parseHomeworkPage(page.text, { totalFallback }); }
    catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`第 ${step + 1} 题解析失败`); }
    if (q.index !== step) throw new ManualRequired(`题目顺序异常：期望第 ${step + 1} 题，页面显示第 ${q.index + 1} 题`);
    appendLog(job.id, `第 ${step + 1}/${q.total} 题：${q.title.slice(0, 40)}`);
    const savedNormalized = q.savedAnswer ? normalizeObjectiveAnswer(q.savedAnswer, q) : '';
    const savedValid = isValidHomeworkAnswer(q.qtype, savedNormalized);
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
      answer = await answerQuestion(aiQuestion, client, ctx, q.options.map((o) => o.letter));
      if (q.qtype === 'multiple' && answer.length < expectedMin) {
        appendLog(job.id, `第 ${step + 1} 题是多选题，AI 复核后只得到 ${answer || '空'}（按合法答案保存，请手动核对）`);
      }
    }
    if (!isValidHomeworkAnswer(q.qtype, answer)) {
      if (q.qtype === 'multiple') throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配选项（已重试逐项核对多选）`);
      if (q.qtype === 'single') throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配选项`);
      if (q.qtype === 'judgement') throw new ManualRequired(`第 ${step + 1} 题 AI 答案无法匹配判断题选项`);
      throw new ManualRequired(`第 ${step + 1} 题 AI 未返回有效答案`);
    }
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
  const totalFallback = homeworkTotalFromDetail(detail.text);
  const startUrl = new URL(`https://mooc1-api.chaoxing.com/mooc-ans${rawPath.replace(/&amp;/g, '&')}`);
  startUrl.searchParams.set('index', '0');
  let page = await client.request(startUrl.toString());
  let first: HomeworkQuestion;
  try { first = parseHomeworkPage(page.text, { totalFallback }); }
  catch (err) { if (err instanceof ManualRequired) throw err; throw new ManualRequired(`解析作业页失败：${(err as Error).message}`); }
  if (first.index !== 0) {
    page = await client.request(homeworkNextUrl(first.work, 0));
    first = parseHomeworkPage(page.text, { totalFallback });
    if (first.index !== 0) throw new ManualRequired(`作业入口仍停在第 ${first.index + 1} 题，未能回到第 1 题`);
  }
  return { startUrl, page, first, totalFallback };
}

/**
 * 检查已有草稿：先顺序读出每道题的草稿答案（不调用 AI），再让 AI 独立复查，
 * 最后只把有变化的答案写回草稿，始终保持未提交状态。
 */
async function checkHomeworkDraft(client: ChaoxingClient, task: TaskRow, job: AutomationJob): Promise<void> {
  const { startUrl, page: openedPage, first, totalFallback } = await openHomeworkStart(client, task);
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
      q = parseHomeworkPage(page.text, { totalFallback });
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
  const writeTotalFallback = reopened.totalFallback || totalFallback;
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
      wq = parseHomeworkPage(writePage.text, { totalFallback: writeTotalFallback });
    } else {
      appendLog(job.id, `第 ${wq.total} 题草稿已保存（未提交）`);
    }
  }
  throw new AwaitingSubmit(`草稿检查完成：共 ${first.total} 题，修正 ${changed} 题，保留 ${kept} 题，无法判断 ${uncertain} 题${blank ? `，仍有 ${blank} 题空白` : ''}；答案已写回草稿，尚未提交，请打开学习通核对后手动提交`);
}

/** 用户点击“提交”后，把逐题草稿走完并执行最后一次正式提交（不重新调用 AI）。 */
async function submitHomeworkDraft(client: ChaoxingClient, task: TaskRow, job: AutomationJob): Promise<void> {
  const { page: openedPage, first, totalFallback } = await openHomeworkStart(client, task);
  appendLog(job.id, `准备提交已有草稿：共 ${first.total} 题`);
  let page = openedPage;
  let q = first;
  for (let step = 0; step < first.total; step++) {
    if (q.index !== step) throw new ManualRequired(`提交草稿顺序异常：期望第 ${step + 1} 题，页面显示第 ${q.index + 1} 题`);
    const saved = q.savedAnswer ? normalizeObjectiveAnswer(q.savedAnswer, q) : '';
    if (!isValidHomeworkAnswer(q.qtype, saved)) throw new ManualRequired(`第 ${step + 1} 题草稿答案为空或无法识别，已停止提交；请先检查草稿`);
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
      q = parseHomeworkPage(page.text, { totalFallback });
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
    if (error instanceof VerificationRequiredError) throw error;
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
  const signal = jobAborts.get(job.id)?.signal;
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
        const check = await client.fetchCoursePoints(parsedCourse, { fresh: true });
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
  // 断点续跑：上次成功的任务点直接跳过；若记录显示全部成功但章节仍未完成，则视为过期全部重跑。
  const previousStates = loadPointStates(task.id);
  const planned = planChapterPoints(
    jobs.map((item) => ({ key: String(item.jobid || `${item.type}:${item.name}`), label: `${item.type} · ${item.name}` })),
    previousStates,
    false,
  );
  const skipped = planned.filter((item) => item.skip).length;
  if (skipped > 0) appendLog(job.id, `断点续跑：跳过 ${skipped} 个上次已成功的任务点`);
  let processed = 0;
  const results: ChapterPointResult[] = [];
  const pendingItems = jobs.map((chapterJob) => {
    const label = `${chapterJob.type} · ${chapterJob.name}`;
    const key = String(chapterJob.jobid || `${chapterJob.type}:${chapterJob.name}`);
    const plan = planned.find((item) => item.key === key);
    return { chapterJob, label, key, skip: Boolean(plan?.skip) };
  });
  for (const item of pendingItems) {
    if (!item.skip) continue;
    results.push({ key: item.key, label: item.label, outcome: 'done' });
    savePointState(task.id, { key: item.key, label: item.label, outcome: 'done' });
    processed++;
    jobProgress(job.id, 15 + Math.round((processed / jobs.length) * 75));
  }
  const executePoint = async (item: (typeof pendingItems)[number]): Promise<ChapterPointResult> => {
    const { chapterJob, label, key } = item;
    appendLog(job.id, `开始处理 ${label}`);
    let result: ChapterPointResult;
    try {
      if (chapterJob.job === false) {
        appendLog(job.id, `非任务点附件，跳过：${label}`);
        result = { key, label, outcome: 'done' };
        savePointState(task.id, result);
      } else if (chapterJob.type === 'video' || chapterJob.type === 'audio') {
        await processVideo(client, course, chapterJob, job.id, signal, task.id);
      } else if (chapterJob.type === 'document') {
        await processDocument(client, course, chapterJob);
      } else if (chapterJob.type === 'book') {
        await processBook(client, course, chapterJob);
      } else if (chapterJob.type === 'discussion') {
        await processDiscussion(client, course, chapterJob, defaults, job.id);
      } else if (chapterJob.type === 'read') {
        await processRead(client, course, chapterJob, defaults);
      } else if (chapterJob.type === 'live') {
        await processLive(client, course, chapterJob);
      } else if (chapterJob.type === 'work') {
        await processQuiz(client, course, chapterJob, defaults, job.id);
      } else {
        throw new ManualRequired(`暂不支持的任务点类型：${label}`);
      }
      result = { key, label, outcome: 'done' };
      savePointState(task.id, result);
    } catch (error) {
      if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
      if (error instanceof ManualRequired) {
        result = { key, label, outcome: 'manual', message: error.message };
        appendLog(job.id, `转人工：${label} — ${error.message}`);
      } else if (error instanceof AwaitingSubmit) {
        result = { key, label, outcome: 'awaiting', message: error.message };
        appendLog(job.id, `等待手动提交：${label} — ${error.message}`);
      } else {
        // 单个任务点失败不再中断整章：记录后继续，失败项在结尾给出可重试提示。
        result = { key, label, outcome: 'failed', message: (error as Error).message };
        appendLog(job.id, `失败（可重试）：${label} — ${(error as Error).message}`);
      }
      savePointState(task.id, result);
    } finally {
      processed++;
      jobProgress(job.id, 15 + Math.round((processed / jobs.length) * 75));
    }
    return result;
  };

  const runnable = pendingItems.filter((item) => !item.skip);
  const videoItems = runnable.filter((item) => item.chapterJob.type === 'video' || item.chapterJob.type === 'audio');
  const otherItems = runnable.filter((item) => item.chapterJob.type !== 'video' && item.chapterJob.type !== 'audio');
  if (videoItems.length > 1) {
    appendLog(job.id, `视频任务点并行执行：${videoItems.length} 个，并发上限 ${getVideoConcurrency()}`);
  }
  const videoResults = await mapVideoLimit(videoItems, (item) => executePoint(item));
  results.push(...videoResults);
  for (const item of otherItems) results.push(await executePoint(item));
  // 重新读取章节完成状态
  const points = await client.fetchCoursePoints(parsedCourse, { fresh: true });
  const point = points.find((p) => p.id === pointId);
  if (point?.completed) {
    appendLog(job.id, '学习通已确认章节完成');
    clearPointStates(task.id);
    return;
  }
  const summary = summarizeChapterPoints(results);
  const outcome = chapterOutcome(summary);
  const detail = describeChapterSummary(summary).slice(0, 260);
  if (outcome === 'done') {
    // 仅阅读/图片等没有 jobid 的任务点，readv2 不会直接落库完成；真站“1.2 程序结构”实测踩到。
    // 和空页面章节一样补一次 studentstudyAjax 并回查完成状态，避免不必要地转人工。
    if (await completeEmptyChapter()) {
      appendLog(job.id, '学习通已确认章节完成（studentstudyAjax 补确认）');
      clearPointStates(task.id);
      return;
    }
    throw new ManualRequired(`任务点已执行，但学习通尚未标记章节完成：${detail}；请稍后刷新或手动检查`);
  }
  if (outcome === 'awaiting') throw new AwaitingSubmit(detail);
  if (outcome === 'retryable') throw new Error(detail);
  throw new ManualRequired(`已处理其余任务点；${detail}`);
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
  if (task.kind === 'exam') {
    await processExam(client, task, {
      jobId: job.id,
      log: (line) => appendLog(job.id, line),
      progress: (value) => jobProgress(job.id, value),
    });
    return;
  }
  if (task.kind === 'activity' || task.kind === 'live') throw new ManualRequired('课堂活动/直播签到需要实时令牌，已转人工处理');
  throw new ManualRequired('该类型暂未配置自动处理器');
}

async function processQueuedJob(job: AutomationJob): Promise<void> {
  const controller = new AbortController();
  jobAborts.set(job.id, controller);
  try {
    try {
      const client = await getChaoxingClient();
      await processJob(job, client);
      const stateNow = get<{ status: string }>('SELECT status FROM automation_jobs WHERE id = ?', job.id);
      if (stateNow?.status === 'cancelled') { appendLog(job.id, '任务已被用户取消'); return; }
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
      const stateNow = get<{ status: string }>('SELECT status FROM automation_jobs WHERE id = ?', job.id);
      if (stateNow?.status === 'cancelled') { appendLog(job.id, '任务已取消，后台播放结果已忽略'); return; }
      if (error instanceof VerificationRequiredError) {
        // 风控验证不是失败：保留任务为等待验证，前端弹窗输入验证码后自动重新入队。
        createVerificationSession(job.id, job.task_id, error);
        run("UPDATE automation_jobs SET status = 'waiting_verification', message = ?, finished_at = NULL WHERE id = ?", '等待验证码验证：请在弹窗中完成验证', job.id);
        appendLog(job.id, `等待验证码验证：${error.message}`);
        notifyInApp('warning', '需要完成验证码验证', `${job.title}：请在弹窗中输入学习通验证码，提交后任务会自动继续`, job.task_id, 'automation');
        return;
      }
      const rateLimited = error instanceof ChaoxingError && (error.code === 'rate_limited' || error.code === 'temporarily_unavailable');
      if (rateLimited) {
        const attemptRow = get<{ attempts: number }>('SELECT attempts FROM automation_jobs WHERE id = ?', job.id);
        if ((attemptRow?.attempts || 0) < 3) {
          noteRateLimit('自动化任务遇到限流/繁忙', { retryAfterMs: error.retryAfterMs });
          const delay = Math.max(3000, Math.min(60_000, error.retryAfterMs ?? 12_000));
          run("UPDATE automation_jobs SET status = 'queued', message = ?, started_at = NULL, finished_at = NULL WHERE id = ?", '遇到限流，稍后自动重试', job.id);
          appendLog(job.id, `遇到限流，已降低并发并将在 ${Math.round(delay / 1000)} 秒后重试`);
          setTimeout(() => { kickAutomationWorker(); }, delay);
          return;
        }
      }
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
  } finally {
    jobAborts.delete(job.id);
    // 任务状态可能已变化：失效与课程进度相关的缓存（保留课表/排名等低频缓存），下次按需重新拉取。
    invalidateHttpResponseCache([
      /studentcourse/i, /knowledge\/cards/i, /backclazzdata/i, /ananas\/status/i, /stucoursemiddle/i,
    ]);
  }
}

async function drainQueue(): Promise<void> {
  if (isRatePaused()) return;
  const concurrency = getAutomationConcurrency();
  // 按活动 worker 数补位：之前用布尔 working 标志，只要还有一个任务在跑，新入队的任务
  // 就不会被空闲槽位接走（真机批量入队后只跑 1 个）。现在每个任务结束都会立刻补下一个。
  while (activeWorkers < concurrency) {
    const job = all<AutomationJob>("SELECT * FROM automation_jobs WHERE status = 'queued' ORDER BY id LIMIT 1")[0];
    if (!job) return;
    // 选择与抢占在同一个同步 tick 内完成，不会被重复领取。
    run("UPDATE automation_jobs SET status = 'running', started_at = ?, message = ?, attempts = attempts + 1 WHERE id = ?", nowIso(), '执行中', job.id);
    appendLog(job.id, '开始执行');
    activeWorkers++;
    void processQueuedJob(job)
      .catch((error) => { console.error('[automation] 任务执行异常', error); })
      .finally(() => {
        activeWorkers = Math.max(0, activeWorkers - 1);
        setTimeout(() => { void drainQueue().catch((e) => console.error('[automation]', e)); }, 0);
      });
  }
}

function getSettingBool(key: string, fallback: boolean): boolean {
  const row = get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try { return Boolean(JSON.parse(row.value)); } catch { return fallback; }
}

/** 是否有排队/执行中/等待验证的任务（自动同步应在这些时段让路，避免叠加请求触发风控）。 */
export function hasActiveAutomation(): boolean {
  const row = get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_jobs WHERE status IN ('queued', 'running', 'waiting_verification')");
  return Number(row?.n || 0) > 0;
}

export function kickAutomationWorker(): void {
  setTimeout(() => { void drainQueue().catch((e) => console.error('[automation]', e)); }, 50);
}

export function startAutomationLoop(intervalMs = 5000): void {
  if (workerTimer) return;
  // 上一次进程退出时仍在 running 的任务不会有人继续执行：服务启动时重新排队。
  try {
    const interrupted = all<{ id: number; title: string }>("SELECT id, title FROM automation_jobs WHERE status = 'running'");
    if (interrupted.length) {
      run("UPDATE automation_jobs SET status = 'queued', message = ?, started_at = NULL WHERE status = 'running'", '服务重启，重新排队');
      for (const job of interrupted) appendLog(job.id, '服务重启，任务重新入队');
    }
  } catch (error) {
    console.error('[automation] 恢复遗留 running 任务失败', error);
  }
  workerTimer = setInterval(() => { void drainQueue().catch((e) => console.error('[automation]', e)); }, intervalMs);
  kickAutomationWorker();
}

export function stopAutomationLoop(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}
