import { AuthError, ChaoxingClient, VerificationRequiredError } from '../chaoxing/client.ts';
import type { ChapterJob } from '../chaoxing/parsers.ts';
import { cleanText } from '../chaoxing/parsers.ts';
import type { CourseRow } from '../types.ts';
import { vault } from '../vault.ts';
import { askAi } from './ai/ask.ts';
import type { AiConfig } from './ai/types.ts';
import { ManualRequired } from './errors.ts';

/**
 * 章节非视频/非测验任务点处理器（从 automation.ts 拆分重构，并吸收 2026 学习通协议适配）：
 * - document / read：优先走 2026 新路径 /mooc-ans/job/*（旧 /ananas/job/* 在新版返回 403），
 *   仅在 404/405 时回退旧路径；关闭状态变更 GET 的自动重试；校验响应体状态（拒绝 "false"）。
 * - hyperlink：新增超链接/外链类任务点完成处理。
 * - book：校验 JSON 状态并关闭盲目重试。
 * - discussion：优先使用 AI 按讨论题干生成贴合学科的自然回复，AI 未配置或失败时平滑回退模板。
 * - live：移除过期 v=2022-1214-1139 Referer，支持 isStart=1/0 握手及 JSON 响应识别。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function resolveKnowledgeId(job: ChapterJob, defaults: Record<string, any> = {}): string {
  const otherInfo = job.otherinfo || String((job.raw as any)?.otherInfo || '');
  return (
    String((job.raw as any)?.knowledgeId || (job.raw as any)?.knowledgeid || '').trim()
    || otherInfo.match(/nodeId_([^&-]+)/)?.[1]
    || String((job.raw as any)?.property?.knowledgeId || '').trim()
    || String(defaults.knowledgeid || '').trim()
  );
}

/** 校验学习通 job/document、job/book、job/readv2 响应体是否真正成功（吸收 PR #630 拒绝字符串 "false" 规则）。 */
export function isJobCompletionAccepted(status: number, text: string): { ok: boolean; reason?: string } {
  if (status >= 400) return { ok: false, reason: `HTTP ${status}` };
  const trimmed = String(text || '').trim();
  if (!trimmed) return { ok: true };
  if (/^false$/i.test(trimmed)) return { ok: false, reason: '学习通返回 false' };
  try {
    const json = JSON.parse(trimmed);
    if (json === false) return { ok: false, reason: '学习通返回 false' };
    if (json && typeof json === 'object') {
      const st = json.status ?? json.isPassed ?? json.result;
      if (st === false || st === 0 || (typeof st === 'string' && /^(false|0|fail|error)$/i.test(st.trim()))) {
        return { ok: false, reason: cleanText(String(json.msg || json.message || '状态未通过')).slice(0, 120) };
      }
    }
  } catch {
    // 非 JSON 响应（如空白或简单文本）在 HTTP 2xx 且非 "false" 时视为已受理
  }
  return { ok: true };
}

async function submitJobWithFallback(
  client: ChaoxingClient,
  primaryUrl: string,
  legacyUrl: string,
  referer: string,
  label: string,
): Promise<void> {
  let res = await client.request(primaryUrl, {
    headers: { Referer: referer },
    retry: false,
    cache: 'bypass',
  });
  // 2026 协议：仅在 404/405 时回退旧版 /ananas/job/*，避免 403/500 重复提交触发风控
  if (res.status === 404 || res.status === 405) {
    res = await client.request(legacyUrl, {
      headers: { Referer: referer },
      retry: false,
      cache: 'bypass',
    });
  }
  const check = isJobCompletionAccepted(res.status, res.text);
  if (!check.ok) {
    throw new ManualRequired(`${label}提交失败（${check.reason || `HTTP ${res.status}`}）`);
  }
}

export async function processDocument(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any> = {}): Promise<void> {
  const knowledgeId = resolveKnowledgeId(job, defaults);
  const params = new URLSearchParams({
    jobid: job.jobid,
    knowledgeid: knowledgeId,
    courseid: String(course.source_id),
    clazzid: String(course.class_id),
    jtoken: job.jtoken || '',
    _dc: String(Date.now()),
  });
  await submitJobWithFallback(
    client,
    `https://mooc1.chaoxing.com/mooc-ans/job/document?${params.toString()}`,
    `https://mooc1.chaoxing.com/ananas/job/document?${params.toString()}`,
    'https://mooc1.chaoxing.com/ananas/modules/pdf/index.html',
    '文档任务',
  );
}

/** 电子书/教材类任务点：走学习通 job/book 接口，不拿 multimedia/log 或 HTTP 200 当完成。 */
export function buildBookJobUrl(course: CourseRow, job: ChapterJob, now = Date.now()): string {
  const knowledgeId = resolveKnowledgeId(job);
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

export async function processBook(client: ChaoxingClient, course: CourseRow, job: ChapterJob): Promise<void> {
  const res = await client.request(buildBookJobUrl(course, job), {
    headers: { Referer: 'https://mooc1.chaoxing.com/ananas/modules/book/index.html' },
    retry: false,
    cache: 'bypass',
  });
  const check = isJobCompletionAccepted(res.status, res.text);
  if (!check.ok) {
    throw new ManualRequired(`电子书任务提交失败（${check.reason || `HTTP ${res.status}`}）`);
  }
}

export async function processRead(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>): Promise<void> {
  const knowledgeId = resolveKnowledgeId(job, defaults);
  const params = new URLSearchParams({
    jobid: job.jobid,
    knowledgeid: knowledgeId,
    jtoken: job.jtoken || '',
    courseid: String(course.source_id),
    clazzid: String(course.class_id),
  });
  await submitJobWithFallback(
    client,
    `https://mooc1.chaoxing.com/mooc-ans/job/readv2?${params.toString()}`,
    `https://mooc1.chaoxing.com/ananas/job/readv2?${params.toString()}`,
    'https://mooc1.chaoxing.com/ananas/modules/read/index.html',
    '阅读任务',
  );
}

/** 超链接/外部链接类任务点（hyperlink / inserthyperlink）：提交 readv2 完成凭证。 */
export async function processHyperlink(client: ChaoxingClient, course: CourseRow, job: ChapterJob, defaults: Record<string, any>): Promise<void> {
  const knowledgeId = resolveKnowledgeId(job, defaults);
  const params = new URLSearchParams({
    jobid: job.jobid,
    knowledgeid: knowledgeId,
    jtoken: job.jtoken || '',
    courseid: String(course.source_id),
    clazzid: String(course.class_id),
  });
  await submitJobWithFallback(
    client,
    `https://mooc1.chaoxing.com/mooc-ans/job/readv2?${params.toString()}`,
    `https://mooc1.chaoxing.com/ananas/job/readv2?${params.toString()}`,
    'https://mooc1.chaoxing.com/ananas/modules/hyperlink/index.html',
    '外链任务',
  );
}

/** 兜底模板回复（当 AI 未启用或调用失败时使用）。 */
export function fallbackDiscussionReplyContent(job: ChapterJob): string {
  const title = cleanText(String(job.name || '')).replace(/[？?。!！\s]+$/g, '');
  const detail = cleanText(String((job.raw as any)?.property?.detail || ''));
  const matchText = `${title} ${detail}`;
  if (/if\s*-?\s*else/i.test(matchText) && /两个\s*if|2\s*个\s*if/i.test(matchText)) {
    return 'if-else 是二选一的分支结构：条件成立执行 if 分支，否则执行 else 分支，两个分支互斥；而连续写两个 if 时，每个 if 都会各自独立判断一次：条件都成立时两个分支都会执行，都不成立时都不执行。';
  }
  if (/数组/.test(title) && /指针/.test(title)) {
    return '数组名表示一段连续存储空间的首地址，数组元素可以通过下标访问；指针是保存地址的变量，通过解引用访问目标内存。数组名在多数表达式中会退化为指向首元素的指针，但数组本身不是指针。';
  }
  if (/return|返回值/.test(title)) {
    return '函数通过 return 把结果返回给调用者，return 语句执行后函数立即结束；没有返回值的函数用 void 声明，返回值的类型应与函数声明保持一致。';
  }
  if (/循环|while|for/.test(title)) {
    return '循环语句要保证循环条件最终能变为假，否则会形成死循环；while 先判断再执行，do-while 至少执行一次，for 适合次数明确的迭代。';
  }
  if (/函数|参数/.test(title)) {
    return '函数将可复用逻辑封装起来，通过参数接收数据、通过返回值输出结果；传值调用操作副本，若需修改外部变量应传递引用或地址。';
  }
  const topic = title ? `“${title}”` : '本节主题';
  return `关于${topic}，结合本节核心知识点，${detail ? '对照题目给出的背景与条件，' : ''}我认为应当从基本概念出发梳理因果与关键步骤，在具体场景中验证结论并总结规律。`;
}

/** 优先使用 AI 生成贴合课程与讨论题干的简短回复；AI 未开启或异常时回退模板。 */
export async function generateDiscussionReply(
  course: CourseRow,
  job: ChapterJob,
  client?: ChaoxingClient,
  jobId?: number,
): Promise<{ content: string; usedAi: boolean }> {
  const aiCfg = vault.get<AiConfig>('ai', {});
  const title = cleanText(String(job.name || ''));
  const detail = cleanText(String((job.raw as any)?.property?.detail || ''));
  if (aiCfg.enabled && aiCfg.apiKey && aiCfg.endpoint && (title || detail)) {
    try {
      const promptTitle = `课程《${course.name || '通识课'}》主题讨论：${title || '课堂讨论'}${detail ? `\n讨论要求/材料：${detail.slice(0, 600)}` : ''}\n请以大学生口吻写一段 60~150 字的自然中文讨论回复，紧扣主题、观点清晰，不要带标题或序号。`;
      const answers = await askAi(
        [{ id: 'discussion', type: 'shortanswer', title: promptTitle, options: [] }],
        client,
        'answer',
        jobId ? { jobId, taskTitle: title || '主题讨论' } : undefined,
      );
      const reply = cleanText(answers.discussion || '').slice(0, 500);
      if (reply.length >= 15) return { content: reply, usedAi: true };
    } catch {
      // AI 生成失败时平滑降级到模板回复
    }
  }
  return { content: fallbackDiscussionReplyContent(job), usedAi: false };
}

/**
 * 讨论/主题讨论任务（insertbbs）：打开主题讨论页并回复一次，回复后学习通把该任务点标记完成。
 */
export async function processDiscussion(
  client: ChaoxingClient,
  course: CourseRow,
  job: ChapterJob,
  defaults: Record<string, any>,
  onLog?: (line: string) => void,
  jobId?: number,
): Promise<void> {
  const topicId = String(job.mid || (job.raw as any)?.property?.mid || '').trim();
  if (!topicId) throw new ManualRequired('讨论任务缺少主题 ID');
  const knowledgeId = resolveKnowledgeId(job, defaults);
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
    onLog?.('讨论题此前已完成');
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

  const { content, usedAi } = await generateDiscussionReply(course, job, client, jobId);
  onLog?.(usedAi ? '已使用 AI 生成贴合主题的讨论回复' : '使用默认模板生成讨论回复');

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
    retry: false,
  });
  let data: any = null;
  try { data = JSON.parse(postRes.text); } catch { /* 非 JSON */ }
  if (postRes.status >= 400 || data?.status === false || data?.status === 0) {
    throw new ManualRequired(`讨论回复提交失败：${cleanText(String(data?.msg || postRes.text || '空响应')).slice(0, 100)}`);
  }
  onLog?.('讨论题回复已提交，正在确认学习通完成状态');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const check = await client.request(chapterUrl, { headers: { Referer: studyReferer }, cache: 'bypass' });
      if (finishedRe.test(check.text)) { onLog?.('讨论题已被学习通确认完成'); return; }
    } catch (error) {
      if (error instanceof AuthError || error instanceof VerificationRequiredError) throw error;
    }
    await sleep(900);
  }
}

export async function processLive(client: ChaoxingClient, course: CourseRow, job: ChapterJob): Promise<void> {
  const prop = (job.raw as any)?.property || {};
  const streamName = prop.streamName || '';
  const vdoid = prop.vdoid || '';
  if (!streamName || !vdoid || !client.uid) throw new ManualRequired('直播任务参数不完整');
  const referer = 'https://mooc1.chaoxing.com/ananas/modules/live/index.html';
  const buildUrl = (isStart: number) =>
    `https://zhibo.chaoxing.com/saveTimePc?streamName=${encodeURIComponent(streamName)}&vdoid=${encodeURIComponent(vdoid)}&userId=${encodeURIComponent(client.uid)}&isStart=${isStart}&t=${Date.now()}&courseId=${encodeURIComponent(course.source_id)}`;

  const accepted = (text: string) => {
    const trimmed = String(text || '').trim();
    if (trimmed === '@success') return true;
    try {
      const json = JSON.parse(trimmed);
      return json?.status === true || json?.result === 1 || json?.code === 0;
    } catch {
      return false;
    }
  };

  // 先尝试标准 isStart=0，若未确认再发 isStart=1 -> isStart=0 握手
  const first = await client.request(buildUrl(0), { headers: { Referer: referer }, retry: false, cache: 'bypass' });
  if (accepted(first.text)) return;
  await client.request(buildUrl(1), { headers: { Referer: referer }, retry: false, cache: 'bypass' });
  await sleep(600);
  const second = await client.request(buildUrl(0), { headers: { Referer: referer }, retry: false, cache: 'bypass' });
  if (!accepted(second.text)) throw new ManualRequired('直播时长提交未确认，请手动确认直播状态');
}
