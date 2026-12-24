/**
 * BULLPEN-450: Kevin lifted the no-Sonnet rule (2026-12-24). Each part picks its model by Anthropic's model guide:
 * Opus for complex agentic work and reviews, Sonnet for well-scoped work and writing, Haiku for classification and
 * routing. Each part names its model and effort here or next to its code.
 */

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelSetting {
  model: string;
  effort: Effort;
}

export const OPUS = 'claude-opus-5-6';
export const OPUS_PREVIOUS = 'claude-opus-5-5';
export const SONNET = 'claude-sonnet-5-6';
export const SONNET_PREVIOUS = 'claude-sonnet-5-5';
export const HAIKU = 'claude-haiku-5-5';

/** The one Opus setting: Opus 5.6 at medium effort. */
export const OPUS_MEDIUM: ModelSetting = { model: OPUS, effort: 'medium' };
/** Model ids a ticket may name; anything else gets the default choice. */
const KNOWN_MODELS: ReadonlySet<string> = new Set(['opus', 'sonnet', 'haiku', OPUS, OPUS_PREVIOUS, SONNET, SONNET_PREVIOUS, HAIKU]);

export function isKnownModel(model: string): boolean {
  return KNOWN_MODELS.has(model.replace(/\[1m\]$/, ''));
}

/** BULLPEN-450: on an Opus run a subagent that asks for the `sonnet` alias gets Opus. */
export function subagentModelEnv(model: string): Record<string, string> {
  return isOpusModel(model) ? { ANTHROPIC_DEFAULT_SONNET_MODEL: OPUS } : {};
}

export const SONNET_MEDIUM: ModelSetting = { model: SONNET, effort: 'medium' };

export function fallbackFor(model: string): string | undefined {
  if ([OPUS, `${OPUS}[1m]`, 'opus'].includes(model)) return OPUS_PREVIOUS;
  return [SONNET, `${SONNET}[1m]`, 'sonnet'].includes(model) ? SONNET_PREVIOUS : undefined;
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
