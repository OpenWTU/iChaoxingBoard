export type AiPromptMode = 'answer' | 'review' | 'transcribe' | 'verify' | 'arbitrate' | 'multiple';

export const MATH_ANSWER_RULES = '只输出一个 JSON 对象，不要 markdown，格式为 {"answers":[{"id":"题目id","answer":"答案"}]}。单选题返回单字母；多选题必须逐项检查每个选项，返回所有正确选项的大写字母并按字母顺序拼接（例如 ABD），不能找到一个正确选项就停止；若确认只有一个选项正确，也要逐项排除其余选项后再返回单个字母。判断题返回 true 或 false，填空题/简答题返回简洁答案文本。题目和选项可能是图片，图片按 imageIndexes 提供，请仔细识别题干、选项与公式。单选题要核对每个选项；判断题按通常教材表述判断：概念、定义、条件与结论一致就判对，只有存在明确事实错误时才判错，不要仅因措辞绝对化或缺少极端情形限定就否定常见结论（数学题中“原函数/不定积分/通解”是整体概念，若题目只说成某一个代表元而未加“一个”或未写“+C”，才按错误判断）。无法识别时 answer 返回空字符串，禁止猜测。';

export function buildSystemPrompt(mode: AiPromptMode): string {
  if (mode === 'transcribe') {
    return '你是严谨的题目转录助手。请逐字读取题目图片，把题干和所有选项完整转录成文本；数学公式必须用 LaTeX 精确表示（行内 $...$、独立公式 $$...$$），积分上下限、根号、分式、上下标、矩阵、分段函数、不等号、定义域等符号不能省略；选项必须按 A/B/C/D 逐项写出。只输出一个 JSON 对象，不要 markdown，格式为 {"answers":[{"id":"题目id","answer":"完整转录文本"}]}。看不清的部分标记 [无法辨认]，禁止猜测。';
  }
  if (mode === 'verify') {
    return `你是独立复核专家。请完全独立作答，不要假设、猜测或迎合任何已有答案。${MATH_ANSWER_RULES}`;
  }
  if (mode === 'arbitrate') {
    return `你是独立裁决专家。程序发现你的独立答案 candidateAnswer 与草稿 draftAnswer 不一致。请重新严格推导题目并判断哪个正确；如果两个都错，给出你认为正确的答案。草稿或候选答案都可能是错的，不得为了迎合任何一方而改变推导。${MATH_ANSWER_RULES}`;
  }
  if (mode === 'multiple') {
    return `你是多选题复核专家。本题是多选题，必须逐项验证 A、B、C、D 每个选项，返回所有正确选项，不能因为找到一个正确选项就停止；若确认只有一个正确选项，必须逐项排除其余选项后再返回。${MATH_ANSWER_RULES}`;
  }
  if (mode === 'review') {
    return `你是学习通课程测验与作业的草稿检查助手。请先完全不看 draftAnswer，独立重新思考每道题并给出你的答案；然后核对草稿：只有独立答案与草稿不同且你有充分把握证明草稿错误时才修改，否则保留草稿；草稿为空则填入你的答案。${MATH_ANSWER_RULES}`;
  }
  return `你是高等数学等大学课程的严谨解题助手。请先充分思考再作答。${MATH_ANSWER_RULES}`;
}
