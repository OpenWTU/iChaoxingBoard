export type AiQuestionType = 'single' | 'multiple' | 'judgement' | 'completion' | 'shortanswer' | 'matching' | 'ordering' | 'reading' | 'cloze' | 'unknown';

export interface AiSubQuestion {
  id: string;
  type: AiQuestionType;
  title: string;
  options: string[];
  /** 选项显示顺序对应的真实提交值（学习通随机选项时 data 属性为原始字母，显示字母可能与提交值不同）。 */
  optionValues?: string[];
  images?: string[];
}

export interface AiQuestion {
  id: string;
  type: AiQuestionType;
  title: string;
  options: string[];
  /** 选项显示顺序对应的真实提交值（学习通随机选项时 span data 为原始字母，显示字母可能与提交值不同）。 */
  optionValues?: string[];
  images?: string[];
  /** 阅读理解/配比/阅读材料等复合题的子题；扁平表单仍按小题提交。 */
  subQuestions?: AiSubQuestion[];
  /** 阅读理解等复合题在扁平表单提交时的父题/小题元数据。 */
  parentId?: string;
  subQuestionIndex?: number;
  sharedStem?: string;
  /** 答案来源与验证状态；只作追踪，不替代页面回读/平台回执。 */
  source?: 'page' | 'memory' | 'bank' | 'tiku' | 'ai';
  confidence?: number;
  explanation?: string;
  validation?: 'readback' | 'submitted' | 'unverified';
  draftAnswer?: string;
  candidateAnswer?: string;
  index?: number;
  traceId?: string;
}

export interface AiConfig {
  enabled?: boolean;
  endpoint?: string;
  apiKey?: string;
  /** 普通作答（章节测验/作业/考试/视频弹题）使用的主模型。 */
  model?: string;
  autoSubmit?: boolean;
  /** 是否向接口发送 thinking 参数；默认开启，可关闭以适配不支持思考模式的接口。 */
  thinking?: boolean;
  /** 采样温度，范围 0–2，默认 0.1。 */
  temperature?: number;
  /** 单次 AI 请求超时（毫秒），范围 5000–600000，默认 120000。 */
  requestTimeoutMs?: number;
  /** 草稿检查：图片题转写模型；留空使用主模型。 */
  reviewTranscribeModel?: string;
  /** 草稿检查：独立复核模型；留空使用主模型。 */
  reviewVerifyModel?: string;
  /** 草稿检查：冲突裁决模型；留空使用复核模型。 */
  reviewArbitrateModel?: string;
  /** 备用 AI 接口（主接口遇到 429/5xx/超时时自动故障转移）。 */
  fallbackEndpoint?: string;
  fallbackApiKey?: string;
  fallbackModel?: string;
}
