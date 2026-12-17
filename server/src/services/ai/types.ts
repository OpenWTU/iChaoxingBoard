export type AiQuestionType = 'single' | 'multiple' | 'judgement' | 'completion' | 'shortanswer' | 'unknown';

export interface AiQuestion {
  id: string;
  type: AiQuestionType;
  title: string;
  options: string[];
  images?: string[];
  draftAnswer?: string;
  candidateAnswer?: string;
  index?: number;
  traceId?: string;
}

export interface AiConfig {
  enabled?: boolean;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  autoSubmit?: boolean;
  thinking?: boolean;
}
