import { all, get, run } from '../db.ts';
import { cleanText, classifyQuestionType } from '../chaoxing/parsers.ts';
import { normalizeRadicals } from '../chaoxing/fontDecoder.ts';

/** 本地题库：JSON 导入导出、题干匹配、选项正文到字母的安全重映射。 */

export interface QuestionBankItem {
  key?: string;
  type: string;
  stem: string;
  options: string[];
  answer: string;
  explanation?: string;
  source?: string;
}

export interface QuestionBankMatch {
  item: QuestionBankItem;
  score: number;
  answer: string;
}

/** 全角转半角 + 部首转标准汉字 + 统一去标点（吸收 tikuAdapter beta.41 规范化策略）。 */
export function normalizeBankText(value: unknown): string {
  const halfWidth = normalizeRadicals(cleanText(value)).replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xFEE0),
  );
  return halfWidth.replace(/\s+/g, '').replace(/[（）()【】\[\]？?。.,，；;：:、!！""''"']/g, '').toLowerCase();
}

export function bankQuestionKey(stem: string, type = ''): string {
  return `${type || 'unknown'}:${normalizeBankText(stem)}`;
}

export function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (text: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i++) {
      const g = text.slice(i, i + 2);
      out.set(g, (out.get(g) || 0) + 1);
    }
    return out;
  };
  const ga = grams(a), gb = grams(b);
  let overlap = 0, totalA = 0, totalB = 0;
  for (const n of ga.values()) totalA += n;
  for (const n of gb.values()) totalB += n;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) || 0);
  return totalA + totalB === 0 ? 0 : (2 * overlap) / (totalA + totalB);
}

/** 跟随机接入库无关的纯导入：接受数组、{questions:[]}、{items:[]}。 */
export function importQuestionBank(input: unknown): QuestionBankItem[] {
  const rawList = Array.isArray(input) ? input : (input as any)?.questions || (input as any)?.items || [];
  if (!Array.isArray(rawList)) return [];
  const out: QuestionBankItem[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const stem = cleanText((raw as any).stem || (raw as any).question || (raw as any).title || '');
    if (!stem) continue;
    const rawType = String((raw as any).type || '').trim();
    const inferred = classifyQuestionType(rawType || stem);
    const type = inferred === 'unknown' ? (rawType || 'unknown') : inferred;
    const options = Array.isArray((raw as any).options) ? (raw as any).options.map((v: unknown) => cleanText(v)).filter(Boolean) : [];
    const answer = String((raw as any).answer ?? (raw as any).correctAnswer ?? '').trim();
    if (!answer) continue;
    out.push({
      key: bankQuestionKey(stem, type),
      type,
      stem,
      options,
      answer,
      explanation: String((raw as any).explanation || (raw as any).analysis || '').trim(),
      source: String((raw as any).source || 'import'),
    });
  }
  return out;
}

export function saveQuestionBank(items: QuestionBankItem[]): number {
  let saved = 0;
  const now = new Date().toISOString();
  for (const item of items) {
    const key = bankQuestionKey(item.stem, item.type);
    if (!normalizeBankText(item.stem) || !item.answer) continue;
    run(`INSERT INTO question_bank(question_key, qtype, stem, options_json, answer, explanation, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(question_key) DO UPDATE SET qtype = excluded.qtype, stem = excluded.stem, options_json = excluded.options_json,
        answer = excluded.answer, explanation = excluded.explanation, source = excluded.source, updated_at = excluded.updated_at`,
      key, item.type, item.stem, JSON.stringify(item.options || []), item.answer, item.explanation || '', item.source || 'import', now, now);
    saved++;
  }
  return saved;
}

export function exportQuestionBank(): QuestionBankItem[] {
  return all<any>('SELECT qtype, stem, options_json, answer, explanation, source FROM question_bank ORDER BY updated_at DESC').map((row) => ({
    key: bankQuestionKey(String(row.stem), String(row.qtype)),
    type: String(row.qtype || 'unknown'),
    stem: String(row.stem),
    options: (() => { try { const v = JSON.parse(row.options_json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } })(),
    answer: String(row.answer),
    explanation: String(row.explanation || ''),
    source: String(row.source || 'import'),
  }));
}

/** 当前页面选项字母按文本匹配回答案字母，避免题库记录与页面选项顺序不同导致错选。 */
export function remapChoiceAnswer(answer: string, savedOptions: string[], currentOptions: string[]): string {
  const letters = [...new Set(String(answer || '').toUpperCase().match(/[A-Z]/g) || [])];
  if (!letters.length || !savedOptions.length || !currentOptions.length) return '';
  const currentByText = new Map<string, string>();
  currentOptions.forEach((text, index) => currentByText.set(normalizeBankText(text), String.fromCharCode(65 + index)));
  const mapped: string[] = [];
  for (const letter of letters) {
    const idx = letter.charCodeAt(0) - 65;
    const savedText = savedOptions[idx];
    if (savedText === undefined) continue;
    const target = currentByText.get(normalizeBankText(savedText));
    if (target) mapped.push(target);
  }
  return [...new Set(mapped)].sort().join('');
}

function scoreQuestion(query: string, item: QuestionBankItem): number {
  const a = normalizeBankText(query), b = normalizeBankText(item.stem);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return 0.9;
  return bigramDice(a, b);
}

export function matchQuestionBank(stem: string, type: string, currentOptions: string[] = [], threshold = 0.86): QuestionBankMatch | null {
  const candidates = all<any>('SELECT * FROM question_bank');
  let best: { score: number; row: any; answer: string } | null = null;
  for (const row of candidates) {
    const rowType = String(row.qtype || 'unknown');
    const queryType = String(type || 'unknown');
    if (rowType !== 'unknown' && queryType !== 'unknown' && rowType !== queryType) continue;
    let options: string[] = [];
    try { const v = JSON.parse(row.options_json || '[]'); if (Array.isArray(v)) options = v.map(String); } catch { /* ignore */ }
    const baseScore = scoreQuestion(stem, { type: rowType, stem: row.stem, options, answer: row.answer });
    if (baseScore < 0.55) continue;
    let answer = String(row.answer || '');
    if (['single', 'multiple'].includes(rowType) && currentOptions.length) {
      if (options.length && /^[A-Za-z\s,，、]+$/.test(answer)) {
        answer = remapChoiceAnswer(answer, options, currentOptions);
      } else if (!/^[A-Za-z]+$/.test(answer)) {
        // 题库直接存选项正文（抗选项乱序）：按正文匹配到当前页面的字母
        const parts = answer.split(/[#\n；;\|]+/).map((v) => normalizeBankText(v)).filter(Boolean);
        const mapped: string[] = [];
        currentOptions.forEach((opt, idx) => {
          const normOpt = normalizeBankText(opt.replace(/^[A-Za-z]\s*[、.．:：)）]\s*/, ''));
          if (normOpt && parts.some((pt) => pt === normOpt || (pt.length >= 2 && normOpt.includes(pt)))) {
            mapped.push(String.fromCharCode(65 + idx));
          }
        });
        answer = [...new Set(mapped)].sort().join('');
      }
      if (!answer) continue;
    }
    const score = baseScore + (rowType === queryType ? 0.02 : 0);
    if (!best || score > best.score) best = { score, row, answer };
  }
  if (!best || best.score < threshold) return null;
  return {
    score: best.score,
    answer: best.answer,
    item: { type: String(best.row.qtype), stem: String(best.row.stem), options: JSON.parse(best.row.options_json || '[]'), answer: String(best.row.answer), explanation: String(best.row.explanation || ''), source: String(best.row.source || '') },
  };
}

export function lookupQuestionBankByKey(stem: string, type: string): any {
  return get('SELECT * FROM question_bank WHERE question_key = ?', bankQuestionKey(stem, type));
}
