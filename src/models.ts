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

export const OPUS_MEDIUM: ModelSetting = { model: OPUS, effort: 'medium' };
const KNOWN_MODELS: ReadonlySet<string> = new Set(['opus', 'sonnet', 'haiku', OPUS, OPUS_PREVIOUS, SONNET, SONNET_PREVIOUS, HAIKU]);

export function isKnownModel(model: string): boolean {
  return KNOWN_MODELS.has(model.replace(/\[1m\]$/, ''));
}

export function subagentModelEnv(model: string): Record<string, string> {
  if (!isOpusModel(model)) return {};
  return { ANTHROPIC_DEFAULT_SONNET_MODEL: OPUS, CLAUDE_CODE_SUBAGENT_MODEL: OPUS, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' };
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

export function isSonnetModel(model: string): boolean {
  return /sonnet/i.test(model);
}

export function isOpusModel(model: string): boolean {
  return model === 'opus' || model.startsWith('claude-opus-');
}

export function isHaikuModel(model: string): boolean {
  return model === 'haiku' || model.startsWith('claude-haiku-');
}
