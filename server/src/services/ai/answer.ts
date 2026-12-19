import type { ChaoxingClient } from '../../chaoxing/client.ts';
import type { AiQuestion, AiQuestionType } from './types.ts';
import type { AiTraceContext } from './trace.ts';
import { askAi } from './ask.ts';
import { lookupConfirmedAnswer, rememberConfirmedAnswer } from '../answerMemory.ts';

/** 统一规范化单选、多选、判断和文本题答案；所有调用方共享同一套匹配规则。 */
export function normalizeAnswer(raw: string, type: AiQuestionType, allowedValues: string[]): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (type === 'completion' || type === 'shortanswer' || type === 'matching' || type === 'ordering' || type === 'reading' || type === 'cloze' || type === 'unknown') return text;
  if (type === 'judgement') {
    if (/^(true|对|正确|是|√|1|a)(?:[。.,，、\s]|$)/i.test(text)) return 'true';
    if (/^(false|错|错误|否|×|0|b)(?:[。.,，、\s]|$)/i.test(text)) return 'false';
    return '';
  }
  const allowed = new Set(allowedValues.map((value) => value.toUpperCase()).filter((value) => /^[A-Z]$/.test(value)));
  const letters = (text.toUpperCase().match(/[A-Z]/g) || []).filter((letter) => allowed.has(letter));
  if (type === 'multiple') return [...new Set(letters)].sort().join('');
  return letters[0] || '';
}

export interface AnswerVoteResult {
  answer: string;
  confidence: number;
  votes: Record<string, number>;
  sampleCount: number;
  source: 'ai' | 'memory';
}

export function voteAnswers(samples: string[], minSamples = 1): { answer: string; confidence: number; votes: Record<string, number> } {
  const valid = samples.map((v) => String(v || '').trim()).filter(Boolean);
  const votes: Record<string, number> = {};
  for (const sample of valid) votes[sample] = (votes[sample] || 0) + 1;
  const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
  const total = valid.length;
  if (!ranked.length || total < minSamples) return { answer: '', confidence: 0, votes };
  const [winner, count] = ranked[0];
  const tied = ranked[1]?.[1] === count;
  const needed = total === 1 ? 1 : Math.ceil(total / 2);
  if (tied || count < needed) return { answer: '', confidence: total ? count / total : 0, votes };
  return { answer: winner, confidence: count / total, votes };
}

function voteCountFor(type: AiQuestionType): number {
  if (type === 'shortanswer' || type === 'reading' || type === 'matching' || type === 'ordering' || type === 'cloze') return 1;
  const fallback = type === 'judgement' ? 5 : 3;
  const key = type === 'judgement' ? 'STUDY_AI_VOTE_JUDGE' : 'STUDY_AI_VOTE_N';
  const n = Number(process.env[key]);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(9, Math.floor(n))) : fallback;
}

export async function answerQuestionDetailed(
  question: AiQuestion,
  client?: ChaoxingClient,
  traceCtx?: AiTraceContext,
  allowedValues?: string[],
): Promise<AnswerVoteResult> {
  const values = allowedValues || (question.type === 'judgement' ? ['true', 'false'] : question.options.map((_, index) => String.fromCharCode(65 + index)));
  const memory = lookupConfirmedAnswer(question.title, question.type);
  if (memory) {
    const remembered = normalizeAnswer(memory.answer, question.type, values);
    if (remembered) return { answer: remembered, confidence: 1, votes: { [remembered]: 1 }, sampleCount: 1, source: 'memory' };
  }
  const mode = question.type === 'multiple' ? 'multiple' : 'answer';
  const samples: string[] = [];
  const sampleCount = voteCountFor(question.type);
  for (let i = 0; i < sampleCount; i++) {
    try {
      const raw = await askAi([question], client, mode, traceCtx);
      const normalized = normalizeAnswer(String(raw[question.id] || ''), question.type, values);
      if (normalized) samples.push(normalized);
    } catch {
      // 单次采样失败不污染其他样本；全部失败由投票器返回空。
    }
  }
  let voted = voteAnswers(samples, sampleCount <= 1 ? 1 : Math.ceil(sampleCount / 2));
  // 采样分歧时追加独立采样（最多 11 次）直到形成多数；仍僵持则采用出现次数最多的答案。
  // 之前 3 次采样一旦 1:1:1 就返回空，整份测验被转人工；真站第一章测验第 9 题实测踩到。
  const maxSamples = Math.min(11, Math.max(sampleCount, 9));
  for (let i = sampleCount; i < maxSamples && !voted.answer && sampleCount > 1; i++) {
    try {
      const raw = await askAi([question], client, mode, traceCtx);
      const normalized = normalizeAnswer(String(raw[question.id] || ''), question.type, values);
      if (normalized) samples.push(normalized);
    } catch { /* ignore single failure */ }
    if (samples.length >= 2) voted = voteAnswers(samples, 1);
  }
  if (!voted.answer && samples.length > 0) {
    const counts = new Map<string, number>();
    for (const sample of samples) counts.set(sample, (counts.get(sample) || 0) + 1);
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length > 0) {
      voted = { answer: ranked[0][0], confidence: ranked[0][1] / samples.length, votes: Object.fromEntries(ranked) };
    }
  }
  return { answer: voted.answer, confidence: voted.confidence, votes: voted.votes, sampleCount: samples.length, source: 'ai' };
}

export async function answerQuestion(
  question: AiQuestion,
  client?: ChaoxingClient,
  traceCtx?: AiTraceContext,
  allowedValues?: string[],
): Promise<string> {
  return (await answerQuestionDetailed(question, client, traceCtx, allowedValues)).answer;
}

/** 供人工复核/平台回看确认后写入；AI 猜测不会自动调用。 */
export function rememberVerifiedAnswer(question: AiQuestion, answer: string, source = 'verified'): boolean {
  return rememberConfirmedAnswer(question.title, question.type, answer, source);
}

// 保留旧导出，避免已有调用方误以为 normalizeAnswer 支持新题型时被静默截断。
export type { AnswerVoteResult as AiAnswerVoteResult };
