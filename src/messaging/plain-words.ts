import { flattenDirectiveText } from '../directive-notice.js';

/**
 * BULLPEN-50: plain-language pieces for the morning brief and weekly digest. Kevin reads these on a phone and
 * does not memorize ticket codes, so work is named by its (shortened) title and raw blocker or coordinator
 * text is never shown: it is sorted into a short phrase written here, in code.
 */

/** A title is shortened to this many characters (it is Workbench text: untrusted, flattened to one line). */
export const MAX_TITLE_LENGTH = 48;
/** Titles named in one grouped line; the rest are counted ("and 2 more"). */
export const MAX_NAMED_PER_LINE = 3;

/** One kind of blocker, in Kevin's words. */
export interface PlainBlocker {
  /** A short phrase that follows the work's name ("tests failing"). */
  phrase: string;
  /** True when the blocker waits on Kevin himself. */
  needsKevin: boolean;
}

interface BlockerRule {
  test: RegExp;
  blocker: PlainBlocker;
}

export const APPROVAL_BLOCKER: PlainBlocker = { phrase: 'waiting for your deploy approval in keg-stamper', needsKevin: true };
const INPUT_BLOCKER: PlainBlocker = { phrase: 'waiting for your input (details in Workbench)', needsKevin: true };
const UNKNOWN_BLOCKER: PlainBlocker = { phrase: 'blocked (details in Workbench)', needsKevin: false };
export const STUCK_BLOCKER: PlainBlocker = { phrase: 'stuck with no progress', needsKevin: false };

/** First match wins, so the more specific rules come first. Matched against the lower-cased reason. */
const BLOCKER_RULES: readonly BlockerRule[] = [
  { test: /approval|keg-stamper|exit 3\b/, blocker: APPROVAL_BLOCKER },
  { test: /frozen/, blocker: { phrase: 'held by a deploy freeze', needsKevin: false } },
  { test: /stale_base|stale base/, blocker: { phrase: 'main moved on before it could deploy', needsKevin: false } },
  { test: /reviewer/, blocker: { phrase: 'the reviewer turned the change down', needsKevin: false } },
  { test: /usage limit|rate limit|limit reached|usage_pause/, blocker: { phrase: 'paused at the usage limit', needsKevin: false } },
  { test: /self-check/, blocker: { phrase: 'kept failing, so the self-check stopped retrying', needsKevin: false } },
  { test: /could not start the coordinator/, blocker: { phrase: 'could not get started', needsKevin: false } },
  { test: /no valid result|without a result/, blocker: { phrase: 'ended without reporting back', needsKevin: false } },
  { test: /timed out|timeout|took too long|ran too long/, blocker: { phrase: 'ran out of time', needsKevin: false } },
  { test: /health|watch failed|rolled back|rollback/, blocker: { phrase: 'failed its health check after deploy', needsKevin: false } },
  { test: /\btests?\b|npm test/, blocker: { phrase: 'tests failing', needsKevin: false } },
  { test: /\bbuild\b/, blocker: { phrase: 'build failing', needsKevin: false } },
  { test: /conflict|rebase/, blocker: { phrase: 'hit a merge conflict', needsKevin: false } },
  { test: /\btoken\b|credential|permission|unauthori[sz]ed|forbidden|\b40[13]\b/, blocker: { phrase: 'missing access or a token', needsKevin: false } },
  { test: /\bkeg\b/, blocker: { phrase: 'waiting on Keg', needsKevin: false } },
  { test: /workbench/, blocker: { phrase: 'stuck on a Workbench error', needsKevin: false } },
  { test: /depends on|waiting on|blocked by/, blocker: { phrase: 'waiting on other work', needsKevin: false } },
  { test: /unclear|kevin|human|decide|decision|question/, blocker: INPUT_BLOCKER },
];

/** Sorts a raw blocker reason into a plain phrase; `user_input` always waits on Kevin. The reason itself is never shown. */
export function plainBlocker(reason: string, cause?: string): PlainBlocker {
  const lower = reason.toLowerCase();
  const matched = BLOCKER_RULES.find((rule) => rule.test.test(lower))?.blocker ?? UNKNOWN_BLOCKER;
  if (cause === 'user_input' && !matched.needsKevin) return INPUT_BLOCKER;
  return matched;
}

/** A ticket title as a short one-line name ("Fix login"); trailing punctuation is dropped. */
export function workName(title: string): string {
  return flattenDirectiveText(title, MAX_TITLE_LENGTH).replace(/[.:;,]+$/, '');
}

/** "a", "a and b", "a, b and c"; extra names beyond `max` become "and N more". */
export function namedList(names: readonly string[], unnamed = 0, max = MAX_NAMED_PER_LINE): string {
  const shown = names.slice(0, max);
  const more = names.length - shown.length + unnamed;
  if (more > 0) return shown.length === 0 ? `${more} ${more === 1 ? 'ticket' : 'tickets'}` : `${shown.join(', ')} and ${more} more`;
  if (shown.length <= 1) return shown[0] ?? '';
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1] ?? ''}`;
}

/** "1 ticket" / "3 tickets". */
export function tickets(count: number): string {
  return `${count} ${count === 1 ? 'ticket' : 'tickets'}`;
}
