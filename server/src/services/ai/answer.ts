import type { ChaoxingClient } from '../../chaoxing/client.ts';
import type { AiQuestion, AiQuestionType } from './types.ts';
import type { AiTraceContext } from './trace.ts';
import { askAi } from './ask.ts';

/** 统一规范化单选、多选、判断和文本题答案；所有调用方共享同一套匹配规则。 */
export function normalizeAnswer(raw: string, type: AiQuestionType, allowedValues: string[]): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (type === 'completion' || type === 'shortanswer' || type === 'unknown') return text;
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

export async function answerQuestion(
  question: AiQuestion,
  client?: ChaoxingClient,
  traceCtx?: AiTraceContext,
  allowedValues?: string[],
): Promise<string> {
  const values = allowedValues || (question.type === 'judgement' ? ['true', 'false'] : question.options.map((_, index) => String.fromCharCode(65 + index)));
  const mode = question.type === 'multiple' ? 'multiple' : 'answer';
  const ask = async () => normalizeAnswer((await askAi([question], client, mode, traceCtx))[question.id] || '', question.type, values);
  let answer = await ask();
  if (!answer) answer = await ask();
  if (question.type === 'multiple' && answer.length < 2) {
    const retry = await ask();
    if (retry.length >= 2) answer = retry;
    else if (retry.length === 1) answer = retry;
  }
  return answer;
}
