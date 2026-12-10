import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { appendEvent } from '../store/events.js';
import { HARD_CEILING } from '../usage/weekly-pace.js';
import { defineTool, LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * set_usage_target (BULLPEN-146, only with BULLPEN_USAGE_TARGET=on): Kevin's time-boxed five-hour usage target.
 * While it is active the five-hour ceiling is the target instead of the band's ceiling. It never passes the hard
 * ceiling, pauses or stale-usage rules, and it ends on its own at `until`.
 */

const MIN_PERCENT = 50;
const MAX_PERCENT = Math.floor(HARD_CEILING * 100);
const PERCENT_TO_FRACTION = 100;
const MAX_TARGET_HOURS = 24;
const MS_PER_HOUR = 3_600_000;
const MS_PER_SECOND = 1000;
const KEVIN_ONLY_REFUSAL = "refused: the usage target can only be set while handling Kevin's own typed message";

export const SET_USAGE_TARGET_SHAPE = {
  percent: z.number().int().min(MIN_PERCENT).max(MAX_PERCENT).describe(`Five-hour usage target in percent, ${MIN_PERCENT} to ${MAX_PERCENT} (the hard ceiling)`),
  until: z.string().min(1).describe(`When the target ends: an ISO-8601 time with an offset, at most ${MAX_TARGET_HOURS} hours ahead`),
};

function refuse(deps: LeonToolDeps, reason: string): string {
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'set_usage_target', reason } });
  return reason;
}

function gate(deps: LeonToolDeps): string | undefined {
  const origin = deps.turn.current();
  if (origin.kind !== 'kevin_telegram') return refuse(deps, KEVIN_ONLY_REFUSAL);
  if (origin.voice === true) return refuse(deps, 'refused: a voice message cannot set the usage target; ask Kevin to type it');
  return undefined;
}

function parseUntil(text: string, now: Date): Date | string {
  const hasOffset = /(Z|[+-]\d{2}:\d{2})$/.test(text);
  const until = new Date(text);
  if (!hasOffset || Number.isNaN(until.getTime())) return 'refused: until must be an ISO-8601 time with an offset, e.g. 2026-12-10T17:00:00-05:00';
  const ahead = until.getTime() - now.getTime();
  if (ahead <= 0) return 'refused: until is already past';
  if (ahead > MAX_TARGET_HOURS * MS_PER_HOUR) return `refused: the target can last at most ${MAX_TARGET_HOURS} hours`;
  return until;
}

export function buildUsageTargetTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const setTarget = defineTool(
    deps,
    'set_usage_target',
    "Set Kevin's five-hour usage target until a time (only on Kevin's own typed ask). While active, dispatch is not refused for daytime_reserve below the target; it ends by itself at until. usage_status shows it.",
    SET_USAGE_TARGET_SHAPE,
    async (input) => {
      const denied = gate(deps);
      if (denied !== undefined) return denied;
      const now = (deps.now ?? (() => new Date()))();
      const until = parseUntil(input.until, now);
      if (typeof until === 'string') return until;
      if (deps.pacer.setFiveHourTarget === undefined) return 'refused: this pacer cannot store a usage target';
      deps.pacer.setFiveHourTarget(input.percent / PERCENT_TO_FRACTION, Math.floor(until.getTime() / MS_PER_SECOND));
      return `five-hour usage target ${input.percent}% until ${until.toISOString()}; normal pacing returns after that`;
    },
  );
  return [setTarget];
}
