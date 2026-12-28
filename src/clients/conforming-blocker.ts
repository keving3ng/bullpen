import { isRecord } from '../errors.js';

const CLEARING_KEYS = ['task_id', 'condition', 'user_action', 'options', 'url'] as const;
const KEVIN_OWNERS: readonly unknown[] = ['user', 'shared'];
const LEON_REVIEW_ACTION = 'Leon reviews';
const REVIEW_AFTER_SECONDS = 24 * 60 * 60;
const MS_PER_SECOND = 1000;

export interface BlockerContext {
  now: Date;
  waitUrl: string | undefined;
}

function resentFields(blocker: Record<string, unknown>): Record<string, unknown> {
  const { keeps_coming_back: _flag, check_after_default: defaulted, check_after: checkAfter, ...rest } = blocker;
  return defaulted === true || checkAfter === undefined ? rest : { ...rest, check_after: checkAfter };
}

function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && value !== '';
}

function namesItsEnd(blocker: Record<string, unknown>, resolution: Record<string, unknown>): boolean {
  return hasValue(blocker['check_after']) || CLEARING_KEYS.some((key) => hasValue(resolution[key]));
}

export function conformingBlocker(blocker: unknown, context: BlockerContext): unknown {
  if (!isRecord(blocker) || !isRecord(blocker['resolution'])) return blocker;
  const kept = resentFields(blocker);
  const resolution = blocker['resolution'];
  if (namesItsEnd(kept, resolution)) return kept;
  if (KEVIN_OWNERS.includes(resolution['owner'])) return { ...kept, resolution: { ...resolution, user_action: resolution['action'] } };
  if (resolution['action'] === LEON_REVIEW_ACTION) {
    return { ...kept, check_after: Math.floor(context.now.getTime() / MS_PER_SECOND) + REVIEW_AFTER_SECONDS };
  }
  if (context.waitUrl === undefined) return kept;
  return { ...kept, resolution: { ...resolution, url: context.waitUrl } };
}
