import type { ChaoxingClient } from '../../chaoxing/client.ts';
import { vault } from '../../vault.ts';
import { nowIso } from '../../time.ts';
import { ManualRequired } from '../errors.ts';
import type { AiConfig, AiQuestion } from './types.ts';
import { buildSystemPrompt, type AiPromptMode } from './prompts.ts';
import { insertAiTrace, resolveAiTraceContext, saveAiTraceImage, type AiTraceContext } from './trace.ts';
import { questionImageToDataUrl } from './images.ts';
import { DEFAULT_AI_MODEL, clampTemperature, resolveAiTimeoutMs } from './defaults.ts';

function messageText(data: any): string {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part: any) => typeof part === 'string' ? part : part?.text || '').join('');
  return '';
}

export async function askAi(
  questions: AiQuestion[],
  client?: ChaoxingClient,
  mode: AiPromptMode = 'answer',
  traceCtx?: AiTraceContext,
): Promise<Record<string, string>> {
  const cfg = vault.get<AiConfig>('ai', {});
  if (!cfg.enabled || !cfg.apiKey || !cfg.endpoint) throw new ManualRequired('自动答题需要 AI，但尚未配置 AI 接口');
  const endpoint = cfg.endpoint.replace(/\/+$/, '');
  const model = traceCtx?.modelOverride || String(cfg.model || '').trim() || DEFAULT_AI_MODEL;
  const useThinking = cfg.thinking !== false; // 默认开启思考模式；可在 AI 设置中关闭以适配接口
  const temperature = clampTemperature(cfg.temperature);
  const timeoutMs = resolveAiTimeoutMs(cfg.requestTimeoutMs);
  const trace = resolveAiTraceContext(traceCtx);
  const traceTaskId = trace.taskId;
  const traceTaskTitle = trace.taskTitle;
  const out: Record<string, string> = {};

  // 图片题按单题发送，避免多题多图时图片与题目错位；纯文本题仍然合批，减少请求次数。
  const groups: AiQuestion[][] = [];
  let textBatch: AiQuestion[] = [];
  for (const q of questions) {
    if (q.images?.length) {
      if (textBatch.length) { groups.push(textBatch); textBatch = []; }
      groups.push([q]);
    } else {
      textBatch.push(q);
    }
  }
  if (textBatch.length) groups.push(textBatch);

  for (const group of groups) {
    const startedAt = Date.now();
    const imageDataUrls: string[] = [];
    const imageFiles: string[] = [];
    const traceImagesByQid: Record<string, Array<{ url: string; file: string }>> = {};
    const payloadQuestions: Array<Record<string, any>> = [];
    for (const q of group) {
      const loaded: string[] = [];
      const questionTraceImages: Array<{ url: string; file: string }> = [];
      let failed = 0;
      for (const url of (q.images || []).slice(0, 6)) {
        try {
          const dataUrl = await questionImageToDataUrl(client, url);
          const file = saveAiTraceImage(dataUrl);
          loaded.push(dataUrl);
          imageFiles.push(file);
          if (file) questionTraceImages.push({ url, file });
        } catch { failed++; }
      }
      if ((q.images || []).length && loaded.length === 0) {
        throw new ManualRequired('题目含图片，但图片下载失败或格式/大小不支持，需要人工查看原题');
      }
      traceImagesByQid[q.id] = questionTraceImages;
      const imageIndexes = loaded.map((_, i) => imageDataUrls.length + i);
      imageDataUrls.push(...loaded);
      payloadQuestions.push({
        id: q.id, type: q.type, title: q.title || '（图片题）',
        options: q.options.length ? q.options : ['（选项以图片为准）'],
        ...((mode === 'review' || mode === 'arbitrate') && q.draftAnswer !== undefined ? { draftAnswer: q.draftAnswer } : {}),
        ...(mode === 'arbitrate' && q.candidateAnswer !== undefined ? { candidateAnswer: q.candidateAnswer } : {}),
        ...(q.images?.length ? { imageIndexes, ...(failed ? { imageLoadFailed: failed } : {}) } : {}),
      });
    }
    const userText = JSON.stringify(payloadQuestions)
      + (imageDataUrls.length ? `\n\n已附带 ${imageDataUrls.length} 张题目图片，图片按 imageIndexes 的顺序排列（第一张编号为 0）。请查看图片里的题干、选项和公式后再作答。` : '');
    const userContent: any = imageDataUrls.length
      ? [{ type: 'text', text: userText }, ...imageDataUrls.map((url) => ({ type: 'image_url', image_url: { url, detail: 'high' } }))]
      : userText;
    const basePayload = {
      model, temperature,
      ...(useThinking ? { thinking: { type: 'enabled' }, max_tokens: 4096 } : {}),
      messages: [
        { role: 'system', content: buildSystemPrompt(mode) },
        { role: 'user', content: userContent },
      ],
    };
    const requestProvider = async (
      targetEndpoint: string,
      targetKey: string,
      targetModel: string,
      withJsonFormat: boolean,
    ) => fetch(`${targetEndpoint.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${targetKey}` },
      body: JSON.stringify({
        ...basePayload,
        model: targetModel,
        ...(withJsonFormat ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const invokeWithJsonFallback = async (targetEndpoint: string, targetKey: string, targetModel: string) => {
      let usedJson = true;
      let response = await requestProvider(targetEndpoint, targetKey, targetModel, true);
      let detail = '';
      if (!response.ok) {
        try { detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 180); } catch { /* ignore */ }
        if (response.status === 400) {
          const retry = await requestProvider(targetEndpoint, targetKey, targetModel, false);
          if (retry.ok) {
            response = retry;
            usedJson = false;
            detail = '';
          } else {
            let retryDetail = '';
            try { retryDetail = (await retry.text()).replace(/\s+/g, ' ').slice(0, 180); } catch { /* ignore */ }
            response = retry;
            detail = `${detail}${retryDetail ? ` / 无 JSON 模式重试：${retryDetail}` : ''}`;
          }
        }
      }
      return { response, usedJson, detail };
    };

    const hasFallback = Boolean(cfg.fallbackEndpoint && cfg.fallbackApiKey);
    let usedJsonFormat = true;
    let res!: Response;
    let errorDetail = '';
    try {
      const primary = await invokeWithJsonFallback(endpoint, cfg.apiKey, model);
      res = primary.response;
      usedJsonFormat = primary.usedJson;
      errorDetail = primary.detail;
      // 主接口遇到 429 / 5xx 时自动切换备用 AI 节点
      if (!res.ok && (res.status === 429 || res.status >= 500) && hasFallback) {
        const fbModel = String(cfg.fallbackModel || '').trim() || model;
        const backup = await invokeWithJsonFallback(cfg.fallbackEndpoint!, cfg.fallbackApiKey!, fbModel);
        if (backup.response.ok) {
          res = backup.response;
          usedJsonFormat = backup.usedJson;
          errorDetail = '';
        }
      }
    } catch (primaryErr) {
      if (!hasFallback) throw primaryErr;
      const fbModel = String(cfg.fallbackModel || '').trim() || model;
      const backup = await invokeWithJsonFallback(cfg.fallbackEndpoint!, cfg.fallbackApiKey!, fbModel);
      res = backup.response;
      usedJsonFormat = backup.usedJson;
      errorDetail = backup.detail;
    }
    if (!res.ok) {
      if (imageDataUrls.length) throw new ManualRequired(`图片题需要多模态 AI 模型，当前接口返回 HTTP ${res.status}${errorDetail ? `：${errorDetail}` : ''}。请把主模型或草稿转写模型换成支持图片输入的版本（由服务商提供的视觉模型）`);
      throw new ManualRequired(`AI 答题接口返回 HTTP ${res.status}${errorDetail ? `：${errorDetail}` : ''}`);
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new ManualRequired(`AI 答题接口返回非 JSON 内容（HTTP ${res.status}）`);
    }
    const rawMessage = data?.choices?.[0]?.message || {};
    const rawContent = messageText(data);
    const text = rawContent.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').replace(/```(?:json)?|```/gi, '').trim();
    const reasoning = typeof rawMessage.reasoning_content === 'string' ? rawMessage.reasoning_content : '';
    const finishReason = data?.choices?.[0]?.finish_reason ?? null;
    const usage = data?.usage || {};
    const modelUsed = String(data?.model || model);
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch {
      const m = text.match(/\[[\s\S]*\]/) || text.match(/\{[\s\S]*\}/);
      if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
    }
    if (parsed && !Array.isArray(parsed)) {
      if (Array.isArray(parsed.answers)) parsed = parsed.answers;
      else if (parsed.answers && typeof parsed.answers === 'object') parsed = Object.entries(parsed.answers).map(([id, answer]) => ({ id, answer }));
      else if (parsed.id && parsed.answer !== undefined) parsed = [parsed];
    }
    const parseError = Array.isArray(parsed) ? null : `AI 返回内容不是可解析的 JSON 对象：${text.slice(0, 160).replace(/\s+/g, ' ')}`;
    const parsedItems: any[] = Array.isArray(parsed) ? parsed : [];
    const answerById = new Map<string, string>();
    for (const item of parsedItems) if (item?.id && item?.answer !== undefined) answerById.set(String(item.id), String(item.answer));

    const fileByDataUrl = new Map(imageDataUrls.map((url, i) => [url, imageFiles[i] || '']));
    const traceMessages = basePayload.messages.map((message: any) => {
      if (typeof message.content === 'string') return message;
      return {
        ...message,
        content: message.content.map((part: any) => part.type === 'image_url'
          ? { ...part, image_url: { ...part.image_url, url: `local:${fileByDataUrl.get(part.image_url?.url) || ''}` } }
          : part),
      };
    });
    const traceRequest = {
      model, temperature, ...(useThinking ? { thinking: { type: 'enabled' } } : {}),
      ...(usedJsonFormat ? { response_format: { type: 'json_object' } } : {}), messages: traceMessages,
    };
    const traceResponse = {
      model: modelUsed, finish_reason: finishReason,
      message: { role: rawMessage.role || 'assistant', content: rawMessage.content ?? null, reasoning_content: reasoning },
      usage,
    };
    const durationMs = Date.now() - startedAt;
    for (const question of group) {
      insertAiTrace({
        job_id: traceCtx?.jobId ?? null, task_id: traceTaskId, task_title: traceTaskTitle, mode,
        question_index: question.index ?? null, question_id: question.traceId || question.id,
        question_type: question.type, question_title: question.title, options_json: JSON.stringify(question.options),
        images_json: JSON.stringify(traceImagesByQid[question.id] || []), draft_answer: question.draftAnswer ?? null,
        answer: answerById.get(question.id) ?? null, raw_answer: answerById.get(question.id) ?? null,
        model: modelUsed, reasoning, content: rawContent, request_json: JSON.stringify(traceRequest),
        response_json: JSON.stringify(traceResponse), usage_json: JSON.stringify(usage),
        finish_reason: finishReason, error: parseError, created_at: nowIso(), duration_ms: durationMs,
      });
    }
    if (!Array.isArray(parsed)) {
      // 复查阶段某一道题格式异常时不影响其他题，保留该题草稿由用户核对。
      if (mode === 'review') continue;
      throw new ManualRequired(parseError || 'AI 返回的答案不是可解析的 JSON 数组');
    }
    for (const item of parsedItems) if (item?.id && item?.answer !== undefined) out[String(item.id)] = String(item.answer);
  }
  return out;
}
