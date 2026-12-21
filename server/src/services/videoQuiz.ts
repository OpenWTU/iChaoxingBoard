import type { ChaoxingClient } from '../chaoxing/client.ts';
import type { AiQuestion, AiQuestionType } from './ai/types.ts';
import { answerQuestionDetailed } from './ai/answer.ts';
import type { AiTraceContext } from './ai/trace.ts';
import type { VideoQuiz } from './videoPageRuntime.ts';

/**
 * 2026 协议适配（吸收 flutter_chaoxing 0.4.2）：
 * 学习通视频弹题接口 richvideo/initdatawithviewerV2 与 question/quiz-validation
 * 即使响应头声明 charset=utf-8，实际字节流常为 GBK/GB18030 编码。
 * 本函数自动检测 UTF-8 合法性，非法时按 GB18030 解码，避免中文题干乱码。
 */
export function decodeChaoxingQuizBytes(buf: Buffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

export function parseVideoQuizJsonBytes(buf: Buffer | Uint8Array): any {
  const text = decodeChaoxingQuizBytes(buf).trim();
  if (!text) return null;
  return JSON.parse(text);
}

function quizType(quiz: VideoQuiz): AiQuestionType {
  if (quiz.multiple) return 'multiple';
  if (quiz.options.length === 2 && quiz.options.every((opt) => /对|错|正确|错误|true|false|√|×/i.test(opt))) return 'judgement';
  return 'single';
}

/** 视频中途弹题走统一答题管道（答案记忆 -> 本地题库 -> 外部题库 -> AI）；失败/无答案返回 null，由调用方转人工，不盲选。 */
export async function answerVideoQuiz(
  quiz: VideoQuiz,
  client?: ChaoxingClient,
  traceCtx?: AiTraceContext,
): Promise<string | null> {
  if (!quiz.options.length) return null;
  const type = quizType(quiz);
  const question: AiQuestion = {
    id: 'video-quiz',
    type,
    title: quiz.stem || '视频播放中的弹题',
    options: quiz.options,
  };
  const allowed = type === 'judgement' ? ['true', 'false'] : quiz.options.map((_, index) => String.fromCharCode(65 + index));
  try {
    const detailed = await answerQuestionDetailed(question, client, traceCtx, allowed);
    return detailed.answer || null;
  } catch {
    return null;
  }
}
