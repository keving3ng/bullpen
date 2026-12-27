import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { ticketsNamedBy } from '../selfdeploy/scope-check.js';

export const RELEASE_TICKET_PREFIX = 'BULLPEN';
const MAX_TITLE_CHARS = 120;
const TITLE_START = 'Ship ';
const NUMBER_SEPARATOR = '/';
const TITLE_MORE = ' +more';

const TERMINAL_STATES: readonly string[] = ['succeeded', 'rejected', 'rolled_back', 'failed', 'superseded'];

export function releaseTickets(subjectsOldestFirst: readonly string[]): string[] {
  const named = subjectsOldestFirst.flatMap((subject) => ticketsNamedBy(subject, RELEASE_TICKET_PREFIX));
  return [...new Set(named)];
}

const REVERT_SUBJECT = /^Revert "/;

export function isRevertSubject(subject: string): boolean {
  return REVERT_SUBJECT.test(subject);
}

export function revertedTickets(subjectsOldestFirst: readonly string[]): string[] {
  const last = new Map<string, boolean>();
  for (const subject of subjectsOldestFirst) {
    for (const id of releaseTickets([subject])) last.set(id, isRevertSubject(subject));
  }
  return [...last].filter(([, reverted]) => reverted).map(([id]) => id);
}

export const KEG_VERDICT_STATES: readonly string[] = ['rejected', 'rolled_back', 'superseded'];

export function decidedByKeg(rows: readonly KegSelfDeployRow[], head: string): KegSelfDeployRow | undefined {
  return rows.find((row) => row.commitSha === head && (KEG_VERDICT_STATES.includes(row.state) || row.state === 'succeeded'));
}

export async function chooseAnchor(tickets: readonly string[], qualifies: (id: string) => Promise<boolean>): Promise<string | undefined> {
  for (const id of tickets) {
    if (await qualifies(id)) return id;
  }
  return undefined;
}

export function releaseTitle(tickets: readonly string[]): string {
  const numbers = tickets.map((id) => id.slice(RELEASE_TICKET_PREFIX.length + 1));
  const head = `${TITLE_START}${RELEASE_TICKET_PREFIX}-`;
  let title = `${head}${numbers.join(NUMBER_SEPARATOR)}`;
  while (title.length > MAX_TITLE_CHARS && numbers.length > 1) {
    numbers.pop();
    title = `${head}${numbers.join(NUMBER_SEPARATOR)}${TITLE_MORE}`;
  }
  return title;
}

export type KegReadiness = { kind: 'ok' } | { kind: 'in_flight'; id: string };

export function kegReadiness(rows: readonly KegSelfDeployRow[]): KegReadiness {
  const inFlight = rows.find((row) => !TERMINAL_STATES.includes(row.state));
  return inFlight === undefined ? { kind: 'ok' } : { kind: 'in_flight', id: inFlight.id };
}
