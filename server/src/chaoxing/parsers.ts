import * as cheerio from 'cheerio';
import { parseLocalDateTime, toIso } from '../time.ts';

export function cleanText(value: unknown): string {
  return String(value ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseDeadline(text: string, now = new Date()): string | null {
  if (!text) return null;
  const cleaned = cleanText(text);
  const candidates: Array<{ index: number; iso: string }> = [];
  const full = /20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:[ T]+(?:\d{1,2})[:：时](?:\d{1,2})(?:[:：分]\d{1,2})?)?/g;
  for (const m of cleaned.matchAll(full)) {
    const d = parseLocalDateTime(m[0]);
    if (d) candidates.push({ index: m.index || 0, iso: d.toISOString() });
  }
  if (candidates.length === 0) {
    const md = /(?<!\d)(\d{1,2})[-/月](\d{1,2})日?\s+(\d{1,2})[:：](\d{1,2})/g;
    const nowLocalYear = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric' }).format(now));
    for (const m of cleaned.matchAll(md)) {
      let d = parseLocalDateTime(`${nowLocalYear}-${m[1]}-${m[2]} ${m[3]}:${m[4]}`);
      if (d && d.getTime() < now.getTime() - 180 * 86_400_000) {
        d = parseLocalDateTime(`${nowLocalYear + 1}-${m[1]}-${m[2]} ${m[3]}:${m[4]}`);
      }
      if (d) candidates.push({ index: m.index || 0, iso: d.toISOString() });
    }
  }
  if (candidates.length === 0) return null;

  const score = (item: { index: number }) => {
    const window = cleaned.slice(Math.max(0, item.index - 18), item.index).toLowerCase();
    if (/截止|截至|deadline/.test(window)) return 3;
    if (/结束|expire|endtime/.test(window)) return 1;
    return 0;
  };
  const max = Math.max(...candidates.map(score));
  const pool = max > 0 ? candidates.filter((c) => score(c) === max) : candidates;
  return pool.sort((a, b) => (a.iso < b.iso ? 1 : -1))[0]?.iso ?? null;
}


export type QuestionType = 'single' | 'multiple' | 'judgement' | 'completion' | 'shortanswer' | 'matching' | 'ordering' | 'reading' | 'cloze' | 'unknown';

/** 统一识别学习通各页面/题型标签，避免每个模块各自写一套同义词判断。 */
export function classifyQuestionType(label: string, code?: string | number): QuestionType {
  const text = cleanText(label);
  if (/多选|多项选择|不定项选择/.test(text)) return 'multiple';
  if (/单选|单项选择/.test(text)) return 'single';
  if (/判断/.test(text)) return 'judgement';
  if (/cloze/i.test(text)) return 'cloze';
  if (/排序|ordering/i.test(text)) return 'ordering';
  if (/匹配|连线|配伍|配比选择|matching/i.test(text)) return 'matching';
  if (/阅读理解|reading\s*comprehension/i.test(text)) return 'reading';
  if (/填空|选词填空|完形填空/.test(text)) return 'completion';
  if (/简答|问答|论述|名词解释|计算题|计算分析|编程题|程序题|材料分析|案例分析|主观/.test(text)) return 'shortanswer';
  const value = String(code ?? '').trim().toLowerCase();
  if (value === '0' || value === 'single') return 'single';
  if (value === '1' || value === 'multiple') return 'multiple';
  if (value === '2' || value === 'completion') return 'completion';
  if (value === '3' || value === 'judgement') return 'judgement';
  if (value === '4' || value === 'shortanswer') return 'shortanswer';
  return 'unknown';
}

export interface ParsedCourse {
  courseId: string;
  classId: string;
  name: string;
  teacher: string;
  cpi: string;
  enc: string;
  coverUrl: string;
}

export function parseCourseList(json: any): ParsedCourse[] {
  const out: ParsedCourse[] = [];
  const seen = new Set<string>();
  for (const channel of json?.channelList || []) {
    const content = channel?.content;
    const courseEntries = Array.isArray(content?.course?.data) && content.course.data.length > 0
      ? content.course.data
      : (Array.isArray(content?.clazz) ? content.clazz : []);
    for (const data of courseEntries) {
      const courseId = String(data?.id || '').trim();
      const classId = String(content?.id || data?.classid || '').trim();
      if (!courseId || !classId) continue;
      const key = `${courseId}:${classId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        courseId,
        classId,
        name: String(data?.name || content?.name || '未命名课程'),
        teacher: String(data?.teacherfactor || ''),
        cpi: String(content?.cpi || ''),
        enc: String(content?.enc || ''),
        coverUrl: String(data?.imageurl || ''),
      });
    }
  }
  return out;
}

export interface CoursePoint {
  id: string;
  title: string;
  jobCount: number;
  completed: boolean;
  locked: boolean;
  hint: string;
}

export function parseCoursePoints(html: string): CoursePoint[] {
  const $ = cheerio.load(html);
  const out: CoursePoint[] = [];
  $('div.chapter_unit li div[id^="cur"]').each((_, el) => {
    const node = $(el);
    const id = String(node.attr('id') || '').replace(/^cur/, '');
    if (!id) return;
    const title = cleanText(node.find('a.clicktitle').first().text() || node.find('.clicktitle').first().attr('title') || '');
    if (!title) return;
    const jobCount = Number(node.find('input.knowledgeJobCount').attr('value') || 1) || 1;
    const hint = cleanText(node.find('span.bntHoverTips').text());
    const locked = hint.includes('解锁') || node.text().includes('需解锁');
    const completed = hint.includes('已完成') || node.find('.orange, .complete, .icon_Completed').length > 0;
    const pendingMatch = hint.match(/(\d+)\s*个待完成任务点/);
    out.push({
      id, title, jobCount, completed, locked,
      hint: pendingMatch ? hint : (hint || (completed ? '已完成' : '未完成')),
    });
  });
  return out;
}

export interface ChapterJob {
  type: string;
  jobid: string;
  name: string;
  passed: boolean;
  /** false 表示附件不是必做任务点（学习通新版 attachments[].job=false）。 */
  job?: boolean;
  objectid?: string;
  otherinfo?: string;
  jtoken?: string;
  aid?: string;
  mid?: string;
  enc?: string;
  resourceType?: string;
  property?: Record<string, unknown>;
  raw: any;
}

export interface ChapterCardsResult {
  jobs: ChapterJob[];
  defaults: Record<string, any>;
  notOpen: boolean;
  emptyPage: boolean;
  hasMArg?: boolean;
}

function parseMArg(html: string): any | null {
  const inline = html.replace(/\s+/g, ' ');
  // 页面通常先出现 `mArg = "";` 的空赋值，后面才是真正的对象；必须从 `{` 起点逐个尝试。
  const re = /mArg\s*=\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(inline)) !== null) {
    const start = match.index + match[0].length - 1;
    let depth = 0;
    let inString = false;
    let quote = '';
    let escaped = false;
    for (let i = start; i < inline.length; i++) {
      const ch = inline[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") { inString = true; quote = ch; continue; }
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(inline.slice(start, i + 1));
            if (parsed && Array.isArray(parsed.attachments)) return parsed;
          } catch { /* 继续尝试后面的赋值 */ }
          break;
        }
      }
    }
  }
  return null;
}

function isTruthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return ['true', '1', 'yes', 'y', 'passed'].includes(String(value ?? '').toLowerCase());
}

export function parseChapterCards(html: string): ChapterCardsResult {
  if (html.includes('章节未开放')) return { jobs: [], defaults: {}, notOpen: true, emptyPage: false };
  const mArg = parseMArg(html);
  if (!mArg) return { jobs: [], defaults: {}, notOpen: false, emptyPage: html.includes('暂无任务点'), hasMArg: false };
  const defaults = mArg.defaults || {};
  const jobs: ChapterJob[] = [];
  for (const card of mArg.attachments || []) {
    if (isTruthy(card.isPassed) || isTruthy(card.property?.isPassed)) continue;
    const prop = card.property || {};
    const resourceType = String(card.resourceType || prop.resourceType || '').toLowerCase();
    const cardType = String(card.type || prop.type || '').toLowerCase();
    // 新版附件把模块名放在 property.module（如 insertbbs/insertwork），卡片 type 可能为空；
    // 混排“视频+讨论题”章节里讨论点曾因此被识别成空类型并转人工。
    const moduleName = String(prop.module || (card as any).module || '').toLowerCase();
    let type = cardType || resourceType;
    const isLive = type.includes('live') || moduleName.includes('live') || prop.liveId != null || prop.streamName != null ||
      String(prop.type || '').toLowerCase().includes('live') || String(prop.resourceType || '').toLowerCase().includes('live');
    if (isLive) type = 'live';
    else if (type === 'video' || type === 'insertvideo' || moduleName === 'insertvideo') type = 'video';
    else if (type === 'audio' || type === 'insertaudio' || moduleName === 'insertaudio') type = 'audio';
    else if (type === 'document' || type === 'insertdoc' || type === 'insertppt' || type === 'documentid' || moduleName === 'insertdoc' || moduleName === 'insertppt') type = 'document';
    else if (type === 'workid' || type === 'work' || moduleName === 'work' || moduleName === 'insertwork') type = 'work';
    else if (type === 'read' || type === 'readv2' || moduleName === 'insertread') type = 'read';
    else if (type === 'book' || type === 'insertbook' || type === 'insertbookid' || resourceType.includes('book') || moduleName === 'insertbook') type = 'book';
    else if (type === 'bbs' || type === 'topic' || type === 'discuss' || type === 'discussion' || resourceType.includes('bbs') || resourceType.includes('topic') || moduleName === 'insertbbs' || moduleName.includes('bbs') || moduleName.includes('topic')) type = 'discussion';
    else if (type === 'hyperlink' || type === 'inserthyperlink' || moduleName === 'inserthyperlink' || moduleName === 'hyperlink') type = 'hyperlink';
    else if (card.job == null) type = 'read';
    const name = String(prop.name || prop.title || (type === 'live' ? '直播任务' : type === 'read' ? '阅读任务' : type === 'work' ? '章节测验' : '章节任务'));
    if (!card.jobid && !card.job && !card.id && type !== 'read') continue;
    const required = card.job !== false && prop.job !== false;
    jobs.push({
      type,
      jobid: String(card.jobid || card.job?.jobid || card.id || ''),
      name,
      passed: false,
      job: required,
      objectid: String(card.objectId || prop.objectid || ''),
      otherinfo: String(card.otherInfo || card.otherinfo || ''),
      jtoken: String(card.jtoken || ''),
      aid: String(card.aid || ''),
      mid: String(card.mid || ''),
      enc: String(card.enc || ''),
      ...(resourceType ? { resourceType } : {}),
      ...(prop && Object.keys(prop).length ? { property: prop } : {}),
      raw: card,
    });
  }
  return { jobs, defaults, notOpen: false, emptyPage: false, hasMArg: true };
}

export interface ParsedMobileTask {
  sourceId: string;
  kind: 'homework' | 'exam';
  title: string;
  status: string;
  courseId: string;
  classId: string;
  detailUrl: string;
  courseName: string;
}

function absoluteChaoxing(data: string): string {
  if (!data) return '';
  if (/^https?:\/\//.test(data)) return data;
  return `https://mooc1-api.chaoxing.com${data.startsWith('/') ? '' : '/'}${data}`;
}

export function parseWorkList(html: string): ParsedMobileTask[] {
  const $ = cheerio.load(html);
  const out: ParsedMobileTask[] = [];
  const seen = new Set<string>();
  $('li[onclick*="goTask"]').each((_, el) => {
    const node = $(el);
    const data = node.attr('data') || '';
    if (!data) return;
    const url = absoluteChaoxing(data);
    const title = cleanText(node.find('p').first().text() || node.find('[aria-label]').first().attr('aria-label')?.replace(/^作业名称/, '') || '未命名作业');
    const status = cleanText(node.find('.status').first().text() || node.find('[aria-label]').attr('aria-label')?.match(/作业状态([^所]+)/)?.[1] || '');
    const courseText = cleanText(node.find('div[role="option"] > span').last().text() || '').replace(/^《|》$/g, '');
    let courseId = '', classId = '', workId = '';
    try {
      const u = new URL(url);
      courseId = u.searchParams.get('courseId') || '';
      classId = u.searchParams.get('classId') || u.searchParams.get('clazzId') || '';
      workId = u.searchParams.get('workId') || u.searchParams.get('taskrefId') || u.searchParams.get('activeId') || '';
    } catch { /* ignore */ }
    if (!workId) workId = `${courseId}-${title}`;
    if (seen.has(workId)) return;
    seen.add(workId);
    out.push({ sourceId: `work:${workId}`, kind: 'homework', title, status, courseId, classId, detailUrl: url, courseName: courseText });
  });
  return out;
}

export function parseExamList(html: string): ParsedMobileTask[] {
  const $ = cheerio.load(html);
  const out: ParsedMobileTask[] = [];
  const seen = new Set<string>();
  $('li[onclick*="goTask"]').each((_, el) => {
    const node = $(el);
    const data = node.attr('data') || '';
    if (!data) return;
    const url = absoluteChaoxing(data);
    let courseId = '', classId = '', examId = '';
    try {
      const u = new URL(url);
      courseId = u.searchParams.get('courseId') || '';
      classId = u.searchParams.get('classId') || u.searchParams.get('clazzId') || '';
      examId = u.searchParams.get('taskrefId') || u.searchParams.get('examId') || '';
    } catch { /* ignore */ }
    if (!examId) return;
    const title = cleanText(node.find('dt').first().text() || node.find('.ks_text').find('dt, p').first().text() || node.attr('title') || '未命名考试');
    const status = cleanText(node.find('.ks_state').first().text() || node.find('[aria-label]').attr('aria-label')?.match(/考试状态[：:]([^;；]+)/)?.[1] || '');
    if (seen.has(examId)) return;
    seen.add(examId);
    out.push({ sourceId: `exam:${examId}`, kind: 'exam', title, status, courseId, classId, detailUrl: url, courseName: '' });
  });
  return out;
}

export interface DeadlineInfo { startAt: string | null; deadline: string | null; }

export interface TaskResultInfo { score: number | null; completedAt: string | null; }

/** 从已完成作业/考试的详情页读取成绩和提交时间。 */
export function parseTaskResultFromHtml(html: string, now = new Date()): TaskResultInfo {
  const text = cleanText(html);
  let score: number | null = null;
  const scorePatterns = [
    /(?:最终成绩|最终得分)\s*[：:]?\s*(\d+(?:\.\d+)?)\s*分?/,
    /(?:本次成绩|本次得分)\s*[：:]?\s*(\d+(?:\.\d+)?)\s*分?/,
    /(?:作业报告|学习报告)\s*[：:]?\s*(\d+(?:\.\d+)?)\s*分/,
    /(?:我的成绩|作业成绩|考试成绩|总成绩|成绩|得分)\s*[：:]?\s*(\d+(?:\.\d+)?)\s*分?/,
    /(?:^|\s)(\d+(?:\.\d+)?)\s*分(?=\s*(?:共|查看|重做|已|$|[；;，,。]))/,
    /(?:^|\s)(\d+(?:\.\d+)?)\s*分(?=\s|$|[，,；;。])/,
  ];
  for (const pattern of scorePatterns) {
    const match = text.match(pattern);
    if (match) {
      const value = Number(match[1]);
      if (Number.isFinite(value)) { score = value; break; }
    }
  }
  const submittedMatch = text.match(/(?:提交时间|交卷时间|完成时间)\s*[：:]\s*(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s+\d{1,2}[:：]\d{1,2})/);
  const completedAt = submittedMatch ? parseDeadline(submittedMatch[1], now) : null;
  return { score, completedAt };
}

export interface CourseRankingContext {
  action: string;
  params: Record<string, string>;
  totalStudents: number | null;
}

export interface CourseRanking {
  rank: number;
  total: number | null;
  taskDone: number | null;
  taskTotal: number | null;
  discussions: number | null;
  visits: number | null;
  studyDays: number | null;
}

/** 从课程“进度统计”页提取取数表单与学生总人数。 */
export function parseCourseRankingContext(html: string, pageUrl: string): CourseRankingContext | null {
  const $ = cheerio.load(html);
  const form = $('#knowledgeform').first();
  const actionAttr = form.attr('action') || '';
  if (!form.length || !actionAttr) return null;
  let action = '';
  try { action = new URL(actionAttr, pageUrl).toString(); } catch { return null; }
  const params: Record<string, string> = {};
  form.find('input[name]').each((_, el) => { params[String($(el).attr('name'))] = String($(el).attr('value') || ''); });
  const body = $('body').clone();
  body.find('script, style').remove();
  const text = cleanText(body.text());
  const match = text.match(/学生总人数\s*[（(]\s*(\d+)\s*[）)]/);
  const totalStudents = match ? Number(match[1]) : null;
  return { action, params, totalStudents: Number.isFinite(totalStudents) ? totalStudents : null };
}

/** 从进度统计 AJAX 响应读取我的排名与详细指标。 */
export function parseCourseRankingResult(html: string, totalStudents: number | null): CourseRanking | null {
  const $ = cheerio.load(html);
  const rawInfo = String($('#myinfo').attr('value') || '');
  const text = cleanText(rawInfo);
  if (!text) return null;
  const num = (pattern: RegExp): number | null => {
    const match = text.match(pattern);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
  };
  const rank = num(/我的排名\s*[：:]\s*(\d+)\s*名/);
  if (rank == null) return null;
  const taskPair = text.match(/任务完成数\s*[：:]\s*(\d+)\s*\/\s*(\d+)/);
  return {
    rank,
    total: totalStudents,
    taskDone: taskPair ? Number(taskPair[1]) : null,
    taskTotal: taskPair ? Number(taskPair[2]) : null,
    discussions: num(/讨论数\s*[：:]\s*(\d+)/),
    visits: num(/章节学习次数\s*[：:]\s*(\d+)/),
    studyDays: num(/学习天数\s*[：:]\s*(\d+)/),
  };
}

export function extractDeadlineFromHtml(html: string, now = new Date()): DeadlineInfo {
  const text = cleanText(html);
  const dateExpr = '((?:20\\d{2}[-/.年])?\\d{1,2}[-/.月]\\d{1,2}日?\\s*\\d{1,2}[:：]\\d{1,2})';
  const startMatch = text.match(new RegExp(`(?:开始时间|考试开始)[:：]?\\s*${dateExpr}`));
  const endMatch = text.match(new RegExp(`(?:截止时间|结束时间)[:：]?\\s*${dateExpr}`));
  let startAt = startMatch ? parseDeadline(startMatch[1], now) : null;
  let deadline = endMatch ? parseDeadline(endMatch[1], now) : null;
  const htmlForTs = html.replace(/\s+/g, ' ');
  if (!deadline) {
    const m = htmlForTs.match(/(?:endTime|end_time|deadline|examEndTime)["']?\s*[:=]\s*["']?(\d{10,13})/);
    if (m) {
      const n = Number(m[1]);
      deadline = new Date(n < 1e12 ? n * 1000 : n).toISOString();
    }
  }
  if (!startAt) {
    const m = htmlForTs.match(/(?:startTime|start_time|examStartTime)["']?\s*[:=]\s*["']?(\d{10,13})/);
    if (m) {
      const n = Number(m[1]);
      startAt = new Date(n < 1e12 ? n * 1000 : n).toISOString();
    }
  }
  if (!deadline) deadline = parseDeadline(text, now);
  return { startAt, deadline };
}

export interface TimetableLesson {
  id: string;
  courseName: string;
  teacher: string;
  room: string;
  dayOfWeek: number;
  startPeriod: number;
  endPeriod: number;
  startTime: string;
  endTime: string;
  weeks: number[];
  campus: string;
  raw: any;
}

export function parseCurriculum(json: any, requestedWeek: number | null): { maxWeek: number; currentWeek: number; lessons: TimetableLesson[] } {
  const data = json?.data || {};
  const cur = data.curriculum || {};
  const baseTimes: string[] = cur.lessonTimeConfigArray || [];
  const campusTimes: any[] = cur.campusLessonTimeConfigArray || [];
  const maxWeek = Math.min(60, Number(cur.maxWeek) || 25);
  const currentWeek = Number(cur.currentWeek) || 1;
  const lessons: TimetableLesson[] = [];
  for (const row of data.lessonArray || []) {
    const campus = String(row?.extend?.campus || '');
    const campusGroup = campusTimes.find((g) => String(g?.name || '') === campus && Array.isArray(g?.timeConfig) && g.timeConfig.length > 0);
    const times: string[] = campusGroup?.timeConfig || baseTimes || [];
    const startPeriod = Number(row.beginNumber) || 1;
    const length = Number(row.length) || 1;
    const endPeriod = startPeriod + length - 1;
    const first = times[startPeriod - 1] || '';
    const last = times[Math.min(times.length, endPeriod) - 1] || first;
    const startTime = first.split('-')[0] || '08:00';
    const endTime = last.split('-')[1] || first.split('-')[1] || startTime;
    const week = Number(row.weeks) || requestedWeek || currentWeek;
    const rawWeeks = String(row.weeks || '').split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
    lessons.push({
      id: `${row.lessonId || row.id || `${row.name}-${startPeriod}-${row.dayOfWeek}`}:${row.dayOfWeek}:${startPeriod}:${row.location || ''}`,
      courseName: String(row.name || row.displayCourseName || '未命名课程'),
      teacher: String(row.teacherName || ''),
      room: String(row.location || row.onlineLocation || row.place || ''),
      dayOfWeek: Math.min(7, Math.max(1, Number(row.dayOfWeek) || 1)),
      startPeriod, endPeriod, startTime, endTime,
      weeks: rawWeeks.length ? rawWeeks : [week],
      campus,
      raw: row,
    });
  }
  return { maxWeek, currentWeek, lessons };
}

export function mergeTimetable(lessons: TimetableLesson[]): TimetableLesson[] {
  const map = new Map<string, TimetableLesson>();
  for (const lesson of lessons) {
    const key = `${lesson.courseName}|${lesson.teacher}|${lesson.room}|${lesson.dayOfWeek}|${lesson.startPeriod}|${lesson.endPeriod}|${lesson.campus}`;
    const existing = map.get(key);
    if (existing) existing.weeks = [...new Set([...existing.weeks, ...lesson.weeks])].sort((a, b) => a - b);
    else map.set(key, { ...lesson, weeks: [...new Set(lesson.weeks)].sort((a, b) => a - b) });
  }
  return [...map.values()];
}

export function parseActiveList(json: any): Array<{
  id: string; title: string; type: string; status: number; startAt: number; endAt: number; raw: any;
}> {
  const out = [];
  for (const a of json?.data?.activeList || []) {
    const id = String(a?.id || '');
    if (!id) continue;
    out.push({
      id,
      title: String(a?.nameOne || a?.nameTwo || a?.nameFour || `课堂活动 ${id}`),
      type: String(a?.nameOne || a?.type || 'activity'),
      status: Number(a?.status || 0),
      startAt: Number(a?.startTime || 0),
      endAt: Number(a?.endTime || 0),
      raw: a,
    });
  }
  return out;
}
