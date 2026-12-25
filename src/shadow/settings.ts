import { HAIKU, OPUS_MEDIUM } from '../models.js';
import type { ModelSetting } from '../models.js';

export const SHADOW_FUNCTIONS = ['leon_chat'] as const;
export type ShadowFunction = typeof SHADOW_FUNCTIONS[number];

export const SHADOW_CANDIDATE_MODEL: ModelSetting = { model: HAIKU, effort: 'high' };
export const SHADOW_ADVISOR_MODEL = OPUS_MEDIUM.model;
export const SHADOW_JUDGE_MODEL: ModelSetting = OPUS_MEDIUM;

export const SHADOW_JUDGE_JOB = 'shadow-judge';
export const SHADOW_JUDGE_SCHEDULE = 'daily 04:00';

export const SHADOW_PRIORITY = 3;

export const DEFAULT_SHADOW_DAILY_TOKENS = 300_000;
export const SHADOW_RETENTION_DAYS = 30;

export interface ShadowSettings {
  functions: readonly ShadowFunction[];
  dailyTokenCap: number;
}

export const SHADOW_OFF: ShadowSettings = { functions: [], dailyTokenCap: DEFAULT_SHADOW_DAILY_TOKENS };

export function isShadowFunction(value: string): value is ShadowFunction {
  return SHADOW_FUNCTIONS.some((name) => name === value);
}

export function isShadowOn(settings: ShadowSettings): boolean {
  return settings.functions.length > 0;
}
