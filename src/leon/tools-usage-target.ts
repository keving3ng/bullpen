import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { resolveHoldUntil } from '../holds.js';
import { appendEvent } from '../store/events.js';
import type { TurnOrigin } from './turn-context.js';
import { HARD_CEILING } from '../usage/weekly-pace.js';
import { defineTool, LEON_ACTOR } from './tool-kit.js';
import { isClearWord } from './kevin-words.js';
import { answeredWord, askForWord } from './word-ask.js';
import type { LeonToolDeps } from './tool-kit.js';

const MIN_PERCENT = 50;
const MAX_PERCENT = Math.floor(HARD_CEILING * 100);
const PERCENT_TO_FRACTION = 100;
const MS_PER_SECOND = 1000;
const TARGET_PHRASE = /\b(usage|five[- ]?hour|5[- ]?hour)\s+target\b/i;
const PERCENT_PATTERN = /\b(\d{2,3})\s*%/;
const UNTIL_PATTERN = /\buntil\s+([01]?\d|2[0-3]):([0-5]\d)\b/i;
const SPRINT_COMMAND = /^\s*\/?sprint\s+until\s+([01]?\d|2[0-3]):([0-5]\d)\s*$/i;
const TARGET_ORDER = /^\s*(?:(?:yes|yep|yeah|ok|okay|sure|please|now|can you|could you)\b[\s,]*)*(?:(?:set|use|make|raise|put)\b[^.!?]*?)?\b(?:usage|five[- ]?hour|5[- ]?hour)\s+target\b/i;
const NEGATION = /\b(don['’]?t|do not|never|not|no)\b/i;

export const USAGE_TARGET_REFUSAL =
  `usage target needs Kevin's own typed message in this turn that says "usage target", a percent (${MIN_PERCENT}-${MAX_PERCENT}) and "until HH:MM" local time (for example "set a usage target of 90% until 17:00"); with sprint on, "sprint until 17:00" also works`;

interface ParsedTarget {
  percent: number;
  untilText: string;
}

function parseTarget(origin: TurnOrigin, sprintAllowed: boolean, targetAllowed: boolean): ParsedTarget | undefined {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || origin.voice === true) return undefined;
  const text = origin.text;
  if (NEGATION.test(text)) return undefined;
  const sprint = sprintAllowed ? SPRINT_COMMAND.exec(text) : null;
  if (sprint !== null) return { percent: MAX_PERCENT, untilText: `${sprint[1]}:${sprint[2]}` };
  if (!targetAllowed) return undefined;
  const until = UNTIL_PATTERN.exec(text);
  if (until === null) return undefined;
  if (!TARGET_PHRASE.test(text)) return undefined;
  const percent = PERCENT_PATTERN.exec(text)?.[1];
  if (percent === undefined) return undefined;
  const value = Number(percent);
  if (value < MIN_PERCENT || value > MAX_PERCENT) return undefined;
  return { percent: value, untilText: `${until[1]}:${until[2]}` };
}

function ordersTarget(origin: TurnOrigin): boolean {
  if (origin.kind !== 'kevin_telegram') return false;
  return TARGET_ORDER.test(origin.text) || SPRINT_COMMAND.test(origin.text);
}

function targetOf(subject: string): ParsedTarget {
  const [percent = '', untilText = ''] = subject.split('% ');
  return { percent: Number(percent), untilText };
}

export function buildUsageTargetTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const setTarget = defineTool(
    deps,
    'set_usage_target',
    { ownerWord: 'usage_target' },
    "Set Kevin's five-hour usage target (or, when he types \"sprint until 17:00\", a sprint at the top of the allowed range). Takes no input: the percent and the end time are read from Kevin's own typed message this turn (\"usage target 90% until 17:00\"); refused otherwise. While active, dispatch is not refused for daytime_reserve below the target; it ends by itself. usage_status shows it.",
    {},
    async () => {
      const origin = deps.turn.current();
      const confirmed = answeredWord(origin, 'usage_target');
      const typed = parseTarget(origin, deps.usageOverride === true, deps.usageTarget === true);
      const parsed = confirmed === undefined ? typed : targetOf(confirmed);
      if (parsed !== undefined && confirmed === undefined && !(isClearWord(origin) && ordersTarget(origin))) {
        return askForWord(deps, { action: 'usage_target', subject: `${parsed.percent}% ${parsed.untilText}`, label: `Set ${parsed.percent}% until ${parsed.untilText}`, call: 'set_usage_target {}' }, USAGE_TARGET_REFUSAL);
      }
      if (parsed === undefined) {
        appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'set_usage_target', reason: 'not_kevin_text' } });
        return `refused: ${USAGE_TARGET_REFUSAL}`;
      }
      if (deps.pacer.setFiveHourTarget === undefined) return 'refused: this pacer cannot store a usage target';
      const now = (deps.now ?? (() => new Date()))();
      const until = resolveHoldUntil(parsed.untilText, now, deps.tz);
      deps.pacer.setFiveHourTarget(parsed.percent / PERCENT_TO_FRACTION, Math.floor(until.getTime() / MS_PER_SECOND));
      return `five-hour usage target ${parsed.percent}% until ${until.toISOString()}; normal pacing returns after that`;
    },
  );
  return [setTarget];
}
