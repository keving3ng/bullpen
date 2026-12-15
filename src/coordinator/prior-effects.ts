/**
 * BULLPEN-187: what earlier attempts of a run already did outside the worktree, read by Bullpen before a retried
 * coordinator starts (an error retry, the self-check's restart, the Opus retry), so it does not push, deploy or open a
 * pull request a second time. A source Bullpen could not read is named unknown, never "none".
 */

import { withTimeout } from '../async.js';

/** One source: what it showed, or why it could not be read. Items are Bullpen-built text (ids, URLs), never coordinator prose. */
export type EffectFact = { known: true; items: readonly string[] } | { known: false; why: string };

export interface PriorEffects {
  /** Commits on main naming the ticket since the run began. */
  commits: EffectFact;
  /** Open pull requests from the ticket's branch. */
  pulls: EffectFact;
  /** Keg deploys this run asked for. */
  deploys: EffectFact;
}

export const PRIOR_EFFECTS_HEADING = '## What earlier attempts of this run already did outside the worktree';
const PREAMBLE =
  'Bullpen read this just before this attempt started. Do not push, open a pull request or deploy again for anything listed here: check its state and build on it. Where a line says unknown, check for yourself before you repeat a step.';

function line(label: string, fact: EffectFact): string {
  if (!fact.known) return `- ${label}: unknown (Bullpen could not read it: ${fact.why}); do not assume nothing happened.`;
  return `- ${label}: ${fact.items.length === 0 ? 'none' : fact.items.join('; ')}`;
}

/** The prompt section; the empty string when every source was read and showed nothing (the prompt is then unchanged). */
export function priorEffectsNote(effects: PriorEffects, ticketId: string, branch: string): string {
  const facts = [effects.commits, effects.pulls, effects.deploys];
  if (facts.every((fact) => fact.known && fact.items.length === 0)) return '';
  return [
    '',
    PRIOR_EFFECTS_HEADING,
    PREAMBLE,
    line(`Commits on main naming ${ticketId} since this run began`, effects.commits),
    line(`Open pull requests from ${branch}`, effects.pulls),
    line('Keg deploys this run asked for', effects.deploys),
    '',
  ].join('\n');
}

/** Never throws: a failed read, or one still unanswered after `timeoutMs`, is an unknown fact. */
export async function readFact(read: () => Promise<readonly string[]>, timeoutMs: number): Promise<EffectFact> {
  try {
    return { known: true, items: await withTimeout(read(), timeoutMs, 'the read') };
  } catch (error) {
    return { known: false, why: error instanceof Error ? error.message : String(error) };
  }
}
