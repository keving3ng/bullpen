// BULLPEN-129: shadow mode settings. Everything is off unless BULLPEN_SHADOW names a function; Opus stays the live model.
import { HAIKU_5_5, noSonnet, OPUS_MEDIUM } from '../models.js';
import type { ModelSetting } from '../models.js';

export const SHADOW_FUNCTIONS = ['leon_chat'] as const;
export type ShadowFunction = typeof SHADOW_FUNCTIONS[number];

/** The model that shadows a live turn, and the stronger model it may consult through the SDK's advisor tool. */
/** BULLPEN-173: high effort, since the candidate stands in for Leon's Opus reasoning. */
export const SHADOW_CANDIDATE_MODEL: ModelSetting = noSonnet({ model: HAIKU_5_5, effort: 'high' });
export const SHADOW_ADVISOR_MODEL = noSonnet(OPUS_MEDIUM).model;
/** The blind pairwise judge: Opus 5.5 at medium effort. */
export const SHADOW_JUDGE_MODEL: ModelSetting = noSonnet(OPUS_MEDIUM);

/** The nightly judge job (kind `shadow_judge`); its row exists only while shadow mode is on. */
export const SHADOW_JUDGE_JOB = 'shadow-judge';
export const SHADOW_JUDGE_SCHEDULE = 'daily 04:00';

/** Pacer priority of a shadow run: P3, the lowest, so it yields to everything else. */
export const SHADOW_PRIORITY = 3;

export const DEFAULT_SHADOW_DAILY_TOKENS = 300_000;
export const SHADOW_RETENTION_DAYS = 30;

export interface ShadowSettings {
  /** Functions whose live turns are shadowed; empty means shadow mode is off. */
  functions: readonly ShadowFunction[];
  /** Input plus output tokens the shadow runs may use per UTC day. */
  dailyTokenCap: number;
}

export const SHADOW_OFF: ShadowSettings = { functions: [], dailyTokenCap: DEFAULT_SHADOW_DAILY_TOKENS };

export function isShadowFunction(value: string): value is ShadowFunction {
  return SHADOW_FUNCTIONS.some((name) => name === value);
}

export function isShadowOn(settings: ShadowSettings): boolean {
  return settings.functions.length > 0;
}
