import * as cheerio from 'cheerio';
import { cleanText, classifyQuestionType } from '../chaoxing/parsers.ts';
import { decodeFontText, hasSecretFontInHtml } from '../chaoxing/fontDecoder.ts';
import { rememberConfirmedAnswer } from './answerMemory.ts';

/** 整卷预览/已批阅页的结构化提取；支持字体反混淆解码并可选回写已确认答案到记忆库，不绕过考试限制。 */

export interface ExamPaperQuestion {
  id: string;
  type: string;
  stem: string;
  options: string[];
  answer?: string;
  explanation?: string;
  images?: string[];
  unsupported?: boolean;
}

export interface ExamPaperResult {
  questions: ExamPaperQuestion[];
  unsupportedCount: number;
}

function visibleText($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>, decode: (v: string) => string): string {
  return decode(cleanText(el.text()));
}

function optionText($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>, index: number, decode: (v: string) => string): string {
  const label = String.fromCharCode(65 + index);
  const text = visibleText($, el, decode);
  return text || label;
}

/** 读取预览/阅卷页中的 .TiMu / .questionLi / .eye_over 题目；缺题面或缺选项不猜测。 */
export function extractExamPaper(html: string, opts: { rememberPlatformAnswers?: boolean } = {}): ExamPaperResult {
  const $ = cheerio.load(html);
  const hasSecretFont = hasSecretFontInHtml(html);
  const decode = (value: string) => hasSecretFont ? decodeFontText(html, value).text : decodeFontText('', value).text;
  const nodes = $('.TiMu, .questionLi, .eye_over').filter((_, el) => {
    const node = $(el);
    return !node.parent().closest('.TiMu, .questionLi').length;
  });
  const questions: ExamPaperQuestion[] = [];
  let index = 0;
  nodes.each((_, el) => {
    const node = $(el);
    const id = String(node.attr('data') || node.attr('data-qid') || node.attr('data-questionid') || node.find('input[name*="answer"]').first().attr('name') || `exam-${++index}`);
    const titleEl = node.find('.mark_name, .Zy_TItle, .question-title, .stem').first();
    const stem = decode(cleanText((titleEl.length ? titleEl : node).text())).slice(0, 2000);
    const options: string[] = [];
    node.find('.answerBg, .Zy_ulTop > li, .num_option, li').each((i, opt) => {
      const t = optionText($, $(opt), i, decode).replace(/^[A-Z][、.．:：]\s*/, '');
      if (t && !options.includes(t)) options.push(t);
    });
    const answerEl = node.find('.mark_answer .colorGreen, .correctAnswer, .rightAnswer, .mark_fill .colorGreen, [data-correct-answer]').first();
    const answer = decode(String(answerEl.attr('data-correct-answer') || cleanText(answerEl.text())).trim()).slice(0, 2000);
    const explanation = decode(cleanText(node.find('.mark_answer, .analysis, .explain, .explanation').first().text())).slice(0, 4000);
    const label = decode(cleanText(node.find('.newTestType, .newZy_TItle, .colorShallow, .questionType').first().text()));
    const type = classifyQuestionType(label || stem, node.attr('data-type') || node.attr('data-qtype'));
    const images = node.find('img').map((_, img) => String($(img).attr('src') || $(img).attr('data-src') || '')).get().filter(Boolean).slice(0, 8);
    const unsupported = type === 'unknown' || (!options.length && !/shortanswer|completion|unknown/.test(type));
    if (opts.rememberPlatformAnswers && answer && stem && type !== 'unknown') {
      try { rememberConfirmedAnswer(stem, type, answer, 'platform'); } catch { /* ignore */ }
    }
    questions.push({
      id, type, stem, options, ...(answer ? { answer } : {}), ...(explanation ? { explanation } : {}),
      ...(images.length ? { images } : {}), ...(unsupported ? { unsupported: true } : {}),
    });
  });
  return { questions, unsupportedCount: questions.filter((q) => q.unsupported).length };
}
