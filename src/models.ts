/**
 * BULLPEN-173: Kevin's rule (2026-12-14): Bullpen never runs Sonnet. Every Claude call runs on Opus 5.6 at medium effort
 * (coding runs, reviewers, Leon, judges) or on Haiku 5.5 at an effort chosen for the task (triage, the shadow
 * candidate). Each part names its model and effort here; `noSonnet` refuses a Sonnet id wherever a model is picked.
 */

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelSetting {
  model: string;
  effort: Effort;
}

export const OPUS = 'claude-opus-5-6';
export const OPUS_PREVIOUS = 'claude-opus-5-5';
export const HAIKU = 'claude-haiku-5-5';

/** The one Opus setting: Opus 5.6 at medium effort. */
export const OPUS_MEDIUM: ModelSetting = { model: OPUS, effort: 'medium' };

export function fallbackFor(model: string): string | undefined {
  return [OPUS, `${OPUS}[1m]`, 'opus'].includes(model) ? OPUS_PREVIOUS : undefined;
}

export function fallbackArgs(model: string): string[] {
  const fallback = fallbackFor(model);
  return fallback === undefined ? [] : ['--fallback-model', fallback];
}

/** True for any Sonnet model: the alias or a full id, in any case. */
export function isSonnetModel(model: string): boolean {
  return /sonnet/i.test(model);
}

/** True for any Opus model (the alias or a full claude-opus-* id). */
export function isOpusModel(model: string): boolean {
  return model === 'opus' || model.startsWith('claude-opus-');
}

/** True for any Haiku model (the alias or a full claude-haiku-* id). */
export function isHaikuModel(model: string): boolean {
  return model === 'haiku' || model.startsWith('claude-haiku-');
}

/** Returns `setting` unchanged; throws on a Sonnet model, so a part can never be set up to run one. */
export function noSonnet(setting: ModelSetting): ModelSetting {
  if (isSonnetModel(setting.model)) throw new Error(`BULLPEN-173: ${setting.model} is a Sonnet model; Bullpen runs Opus 5.6 at medium effort or Haiku 5.5`);
  return setting;
}
