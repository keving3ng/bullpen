import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { roleModel } from '../model-roles.js';
import { runTriageQuery } from '../triage/agent.js';
import type { TriageQueryDeps } from '../triage/agent.js';
import { SUBMIT_DECISION_SHAPE } from '../triage/decision.js';
import { buildTriagePrompt, TRIAGE_SYSTEM_PROMPT } from '../triage/prompt.js';
import type { TriagePromptInput } from '../triage/prompt.js';
import { table } from './token-numbers.js';

const DRIFT_LEVELS = 0.5;
const SETUP_CHARS = 12;
export const CHECK_EVENT = 'complexity_check';

export const HELD_OUT: Readonly<Record<string, number>> = {
  'BULLPEN-164': 2, 'BULLPEN-170': 2, 'BULLPEN-185': 2, 'BULLPEN-167': 2, 'BULLPEN-65': 4, 'BULLPEN-231': 4, 'BULLPEN-131': 4, 'BULLPEN-57': 3,
  'BULLPEN-98': 3, 'BULLPEN-186': 3, 'BULLPEN-219': 6, 'BULLPEN-80': 6, 'BULLPEN-29': 7, 'BULLPEN-37': 8, 'BULLPEN-14': 8, 'BULLPEN-73': 7,
};

type Scores = Readonly<Record<string, number>>;

export interface HeldOutCheck {
  setup: string;
  scores: Scores;
  failures: string[];
}

interface PastCheck {
  setup: string;
  scores: Scores;
}

export interface HeldOutDeps extends TriageQueryDeps {
  getTicket: (id: string) => Promise<WorkbenchTicket>;
  authCutover: () => Promise<TriagePromptInput['cutover']>;
}

function currentSetup(): string {
  return createHash('sha256').update(JSON.stringify([TRIAGE_SYSTEM_PROMPT, roleModel('triage')])).digest('hex').slice(0, SETUP_CHARS);
}

async function scoreOf(deps: HeldOutDeps, id: string): Promise<number> {
  const found = await deps.getTicket(id);
  const ticket = {
    ...found, createdAt: found.createdAt ?? 0, claimActive: false, workType: found.workType ?? '', dependsOn: found.dependsOn ?? [],
    externalSource: found.externalSource === true,
  };
  const prompt = buildTriagePrompt({ ticket, openTickets: [], comments: [], kevinAnswers: [], docs: [], cutover: await deps.authCutover() });
  const { submitted, failure } = await runTriageQuery(deps, prompt);
  if (submitted === undefined) throw new Error(failure ?? 'Tess submitted nothing');
  const score = SUBMIT_DECISION_SHAPE.complexity.parse((submitted as Record<string, unknown>)['complexity']);
  if (score === undefined) throw new Error('Tess gave no score');
  return score;
}

export async function scoreHeldOut(deps: HeldOutDeps): Promise<HeldOutCheck> {
  const scores: Record<string, number> = {};
  const failures: string[] = [];
  for (const id of Object.keys(HELD_OUT)) {
    try {
      scores[id] = await scoreOf(deps, id);
    } catch (error) {
      failures.push(`${id}: ${errorMessage(error)}`);
    }
  }
  return { setup: currentSetup(), scores, failures };
}

function pastChecks(db: DatabaseSync): PastCheck[] {
  return db.prepare('SELECT payload FROM events WHERE kind = ? ORDER BY id').all(CHECK_EVENT)
    .map((row) => JSON.parse(String(row['payload'])) as PastCheck)
    .filter((check) => Object.keys(check.scores).length > 0);
}

function differences(scores: Scores, against: Scores): number[] {
  return Object.entries(scores).flatMap(([id, score]) => {
    const other = against[id];
    return other === undefined ? [] : [score - other];
  });
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function signed(value: number): string {
  return `${value < 0 ? '-' : '+'}${Math.abs(value).toFixed(1)}`;
}

function movedLine(name: string, scores: Scores, past: PastCheck | undefined): string {
  const moves = past === undefined ? [] : differences(scores, past.scores);
  if (moves.length === 0) return `- Against ${name}: nothing to compare with yet.`;
  const move = mean(moves);
  const verdict = Math.abs(move) >= DRIFT_LEVELS ? '**drift**' : 'no drift';
  return `- Against ${name}: ${signed(move)} levels on average over ${moves.length} tickets, ${verdict}.`;
}

export function heldOutSection(db: DatabaseSync, check: HeldOutCheck): string {
  const past = pastChecks(db);
  const last = past.at(-1);
  const first = past.find((entry) => entry.setup === check.setup);
  const heading = '## Do Tess\'s scores drift?';
  const failed = check.failures.length === 0 ? [] : [`Not scored this week:\n\n${check.failures.map((failure) => `- ${failure}`).join('\n')}`];
  const errors = differences(check.scores, HELD_OUT);
  if (errors.length === 0) return [heading, 'The drift check failed: no ticket could be scored. The figures above are not affected.', ...failed].join('\n\n');
  const cell = (scores: Scores | undefined, id: string): string => String(scores?.[id] ?? '-');
  const changed = last !== undefined && last.setup !== check.setup ? ['Tess\'s prompt or model changed since the last check, so a move may come from that.'] : [];
  return [
    heading,
    `Tess scored the same ${Object.keys(HELD_OUT).length} old tickets again, with her current prompt and model. Each score is one try, so a single ticket can move by chance; `
      + `an average move of ${DRIFT_LEVELS} levels or more counts as drift.`,
    [
      movedLine('the last check', check.scores, last),
      movedLine('the first check with this prompt and model', check.scores, first),
      `- Against the right answer from the rubric: off by ${mean(errors.map(Math.abs)).toFixed(1)} levels on average, leaning ${signed(mean(errors))}.`,
    ].join('\n'),
    ...changed,
    table(['Ticket', 'Right answer', 'First check', 'Last check', 'This week'],
      Object.entries(HELD_OUT).map(([id, reference]) => [id, String(reference), cell(first?.scores, id), cell(last?.scores, id), cell(check.scores, id)])),
    ...failed,
  ].join('\n\n');
}
