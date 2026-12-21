import { vault } from '../vault.ts';
import type { AiQuestion, AiQuestionType } from './ai/types.ts';
import { normalizeBankText } from './questionBank.ts';

/**
 * 外部题库适配器（参考 MIT 开源项目 DokiDoki1103/tikuAdapter v0.1.0-beta.41 标准协议）：
 * - 支持 TikuAdapter 标准 POST /adapter-service/search 协议
 * - 支持言溪（Enncy）兼容 GET/POST 协议
 * - 支持自定义 HTTP JSON 题库接口
 * - 内置请求体大小保护（防止超大题干/图片 base64 导致第三方题库 504 超时）
 * - 支持选项正文到当前页面选项字母的安全重映射，防止随机打乱选项导致错选
 */

export type TikuProviderKind = 'tikuadapter' | 'enncy' | 'custom';

export interface TikuAdapterConfig {
  enabled?: boolean;
  provider?: TikuProviderKind;
  endpoint?: string;
  token?: string;
  timeoutMs?: number;
  /** 最大允许查询的题干+选项字符数，超过则跳过外部题库避免 504（默认 1800）。 */
  maxQueryChars?: number;
}

export interface ExternalTikuMatch {
  answer: string;
  rawAnswer: string;
  provider: string;
  confidence: number;
}

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_QUERY_CHARS = 1800;

export function getTikuConfig(): TikuAdapterConfig {
  const cfg = vault.get<TikuAdapterConfig>('tiku', {});
  return {
    enabled: Boolean(cfg.enabled),
    provider: cfg.provider || 'tikuadapter',
    endpoint: String(cfg.endpoint || '').trim(),
    token: String(cfg.token || '').trim(),
    timeoutMs: Math.max(2000, Math.min(30_000, Number(cfg.timeoutMs) || DEFAULT_TIMEOUT_MS)),
    maxQueryChars: Math.max(400, Math.min(10_000, Number(cfg.maxQueryChars) || DEFAULT_MAX_QUERY_CHARS)),
  };
}

export function saveTikuConfig(patch: Partial<TikuAdapterConfig> & { clearToken?: boolean }): TikuAdapterConfig {
  const current = vault.get<TikuAdapterConfig>('tiku', {});
  const next: TikuAdapterConfig = { ...current };
  if ('enabled' in patch) next.enabled = Boolean(patch.enabled);
  if ('provider' in patch && ['tikuadapter', 'enncy', 'custom'].includes(String(patch.provider))) {
    next.provider = patch.provider as TikuProviderKind;
  }
  if ('endpoint' in patch) next.endpoint = String(patch.endpoint || '').trim();
  if ('timeoutMs' in patch) next.timeoutMs = Math.max(2000, Math.min(30_000, Number(patch.timeoutMs) || DEFAULT_TIMEOUT_MS));
  if ('maxQueryChars' in patch) next.maxQueryChars = Math.max(400, Math.min(10_000, Number(patch.maxQueryChars) || DEFAULT_MAX_QUERY_CHARS));
  if ('token' in patch && String(patch.token || '').trim()) next.token = String(patch.token).trim();
  if (patch.clearToken) delete next.token;
  vault.set('tiku', next);
  return getTikuConfig();
}

export function publicTikuConfig(cfg = getTikuConfig()) {
  return {
    enabled: Boolean(cfg.enabled),
    provider: cfg.provider || 'tikuadapter',
    endpoint: String(cfg.endpoint || ''),
    hasToken: Boolean(cfg.token),
    timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxQueryChars: cfg.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS,
  };
}

export function toTikuTypeCode(type: AiQuestionType): number {
  switch (type) {
    case 'single': return 0;
    case 'multiple': return 1;
    case 'completion': return 2;
    case 'judgement': return 3;
    case 'shortanswer': return 4;
    default: return -1;
  }
}

/**
 * 将外部题库返回的答案（可能是选项正文、多选分隔文本、或字母）安全映射为当前页面选项字母。
 */
export function resolveExternalTikuAnswer(
  rawAnswer: string | string[],
  type: AiQuestionType,
  options: string[],
): string {
  const parts = Array.isArray(rawAnswer)
    ? rawAnswer.map((v) => String(v || '').trim()).filter(Boolean)
    : String(rawAnswer || '').split(/[#\n；;\|]+/).map((v) => v.trim()).filter(Boolean);
  if (!parts.length) return '';

  if (type === 'judgement') {
    const joined = parts.join(' ').trim();
    if (/^(true|对|正确|是|√|1|yes)/i.test(joined)) return 'true';
    if (/^(false|错|错误|否|×|0|no)/i.test(joined)) return 'false';
    return '';
  }

  if (type === 'completion' || type === 'shortanswer' || type === 'reading' || type === 'matching' || type === 'ordering' || type === 'cloze' || type === 'unknown') {
    return parts.join('#');
  }

  // 单选/多选：优先按选项正文匹配（抗选项打乱），若未命中再看是否为纯字母答案
  if (options.length > 0) {
    const optionMap = options.map((opt, idx) => ({
      letter: String.fromCharCode(65 + idx),
      norm: normalizeBankText(opt.replace(/^[A-Za-z]\s*[、.．:：)）]\s*/, '')),
    }));
    const matchedLetters: string[] = [];
    for (const part of parts) {
      const normPart = normalizeBankText(part.replace(/^[A-Za-z]\s*[、.．:：)）]\s*/, ''));
      if (!normPart) continue;
      const exact = optionMap.find((o) => o.norm && (o.norm === normPart || (normPart.length >= 2 && o.norm.includes(normPart))));
      if (exact) matchedLetters.push(exact.letter);
    }
    if (matchedLetters.length > 0) {
      const uniq = [...new Set(matchedLetters)].sort();
      return type === 'multiple' ? uniq.join('') : uniq[0];
    }
  }

  // 退回纯字母提取（仅当返回本身就是 A / ABC 等纯字母形式时）
  const joined = parts.join('');
  if (/^[A-Za-z\s,，、]+$/.test(joined)) {
    const maxLetter = options.length > 0 ? String.fromCharCode(64 + options.length) : 'Z';
    const letters = (joined.toUpperCase().match(/[A-Z]/g) || []).filter((ch) => ch <= maxLetter);
    if (letters.length > 0) {
      const uniq = [...new Set(letters)].sort();
      return type === 'multiple' ? uniq.join('') : uniq[0];
    }
  }
  return '';
}

function extractAnswerFromPayload(data: any): string | string[] {
  if (!data || typeof data !== 'object') return '';
  // TikuAdapter 标准格式: { answer: { bestAnswer: [...], answerText: "...", answerKeyText: "..." } }
  const ans = data.answer ?? data.data?.answer ?? data.data;
  if (ans && typeof ans === 'object' && !Array.isArray(ans)) {
    if (Array.isArray(ans.bestAnswer) && ans.bestAnswer.length > 0) return ans.bestAnswer.map(String);
    if (Array.isArray(ans.allAnswer) && ans.allAnswer.length > 0) {
      const first = ans.allAnswer[0];
      return Array.isArray(first) ? first.map(String) : String(first);
    }
    if (typeof ans.answerText === 'string' && ans.answerText.trim()) return ans.answerText.trim();
    if (typeof ans.answerKeyText === 'string' && ans.answerKeyText.trim()) return ans.answerKeyText.trim();
    if (typeof ans.answer === 'string' && ans.answer.trim()) return ans.answer.trim();
  }
  if (typeof ans === 'string' && ans.trim()) return ans.trim();
  if (Array.isArray(ans) && ans.length > 0) return ans.map(String);
  if (typeof data.data === 'string' && data.data.trim()) return data.data.trim();
  return '';
}

export async function queryExternalTiku(
  question: AiQuestion,
  configOverride?: TikuAdapterConfig,
): Promise<ExternalTikuMatch | null> {
  const cfg = configOverride || getTikuConfig();
  if (!cfg.enabled || !cfg.endpoint) return null;
  const stem = String(question.title || '').trim();
  if (!stem) return null;
  // 防 504 保护：过长题干或含图片题跳过外部纯文本题库
  const totalChars = stem.length + question.options.reduce((sum, o) => sum + o.length, 0);
  if (totalChars > (cfg.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS)) return null;
  if (question.images && question.images.length > 0) return null;

  const endpoint = cfg.endpoint.replace(/\/+$/, '');
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const provider = cfg.provider || 'tikuadapter';

  try {
    let res: Response;
    if (provider === 'enncy') {
      const u = new URL(endpoint);
      u.searchParams.set('title', stem);
      if (cfg.token) u.searchParams.set('token', cfg.token);
      if (question.options.length) u.searchParams.set('options', question.options.join('\n'));
      u.searchParams.set('type', question.type);
      res = await fetch(u.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } else {
      const targetUrl = provider === 'tikuadapter' && !/\/search$/i.test(endpoint)
        ? `${endpoint}/adapter-service/search`
        : endpoint;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          question: stem,
          options: question.options,
          type: toTikuTypeCode(question.type),
          ...(cfg.token ? { token: cfg.token } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    }
    if (!res.ok) return null;
    const json: any = await res.json().catch(() => null);
    if (!json) return null;
    if (json.code === 0 || json.status === false || json.success === false) return null;
    const raw = extractAnswerFromPayload(json);
    const resolved = resolveExternalTikuAnswer(raw, question.type, question.options);
    if (!resolved) return null;
    return {
      answer: resolved,
      rawAnswer: Array.isArray(raw) ? raw.join('#') : String(raw),
      provider,
      confidence: 0.92,
    };
  } catch {
    return null;
  }
}
