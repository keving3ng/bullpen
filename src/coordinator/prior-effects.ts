import { withTimeout } from '../async.js';

export type EffectFact = { known: true; items: readonly string[] } | { known: false; why: string };

export interface PriorEffects {
  commits: EffectFact;
  pulls: EffectFact;
  deploys: EffectFact;
}

export const PRIOR_EFFECTS_HEADING = '## What earlier attempts of this run already did outside the worktree';
const PREAMBLE =
  'Bullpen read this just before this attempt started. Do not push, open a pull request or deploy again for anything listed here: check its state and build on it. Where a line says unknown, check for yourself before you repeat a step.';

function line(label: string, fact: EffectFact): string {
  if (!fact.known) return `- ${label}: unknown (Bullpen could not read it: ${fact.why}); do not assume nothing happened.`;
  return `- ${label}: ${fact.items.length === 0 ? 'none' : fact.items.join('; ')}`;
}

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

export async function readFact(read: () => Promise<readonly string[]>, timeoutMs: number): Promise<EffectFact> {
  try {
    return { known: true, items: await withTimeout(read(), timeoutMs, 'the read') };
  } catch (error) {
    return { known: false, why: error instanceof Error ? error.message : String(error) };
  }
}
