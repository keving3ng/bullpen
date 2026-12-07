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
  phrase: string;
}

const APPROVAL_PHRASE = 'waiting for an approval (details in Workbench)';
const DECISION_PHRASE = 'waiting on a decision (details in Workbench)';
const INPUT_BLOCKER: PlainBlocker = { phrase: 'waiting for your input (details in Workbench)', needsKevin: true };
const UNKNOWN_PHRASE = 'blocked (details in Workbench)';
export const STUCK_BLOCKER: PlainBlocker = { phrase: 'stuck with no progress', needsKevin: false };

/** First match wins, so the more specific rules come first. Matched against the lower-cased reason. */
const BLOCKER_RULES: readonly BlockerRule[] = [
  { test: /reviewer/, phrase: 'the reviewer turned the change down' },
  { test: /approval|keg-stamper|exit 3\b/, phrase: APPROVAL_PHRASE },
  { test: /frozen/, phrase: 'held by a deploy freeze' },
  { test: /stale_base|stale base/, phrase: 'main moved on before it could deploy' },
  { test: /usage limit|rate limit|limit reached|usage_pause/, phrase: 'paused at the usage limit' },
  { test: /self-check/, phrase: 'kept failing, so the self-check stopped retrying' },
  { test: /could not start the coordinator/, phrase: 'could not get started' },
  { test: /no valid result|without a result/, phrase: 'ended without reporting back' },
  { test: /timed out|timeout|took too long|ran too long/, phrase: 'ran out of time' },
  { test: /health|watch failed|rolled back|rollback/, phrase: 'failed its health check after deploy' },
  { test: /\btests?\b|npm test/, phrase: 'tests failing' },
  { test: /\bbuild\b/, phrase: 'build failing' },
  { test: /conflict|rebase/, phrase: 'hit a merge conflict' },
  { test: /\btoken\b|credential|permission|unauthori[sz]ed|forbidden|\b40[13]\b/, phrase: 'missing access or a token' },
  { test: /\bkeg\b/, phrase: 'waiting on Keg' },
  { test: /workbench/, phrase: 'stuck on a Workbench error' },
  { test: /depends on|waiting on|blocked by/, phrase: 'waiting on other work' },
  { test: /unclear|kevin|human|decide|decision|question/, phrase: DECISION_PHRASE },
];

/**
 * Sorts a raw blocker reason into a plain phrase; the reason itself is never shown. Only the blocker cause
 * decides whether the ticket waits on Kevin: the reason is untrusted text, and the cause recorded on a
 * `blocked` event is the gated one (finalize.ts keeps a coordinator's cause only for the self-deploy project).
 * An approval wait is phrased the same either way: the brief's keg-stamper line comes from the parked
 * self-deploy rows, never from reason text.
 */
export function plainBlocker(reason: string, cause?: string): PlainBlocker {
  const lower = reason.toLowerCase();
  const phrase = BLOCKER_RULES.find((rule) => rule.test.test(lower))?.phrase ?? UNKNOWN_PHRASE;
  if (cause !== 'user_input') return { phrase, needsKevin: false };
  return phrase === APPROVAL_PHRASE ? { phrase: 'waiting for your approval (details in Workbench)', needsKevin: true } : INPUT_BLOCKER;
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
