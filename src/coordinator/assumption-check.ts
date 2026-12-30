import type { DatabaseSync } from 'node:sqlite';
import { withTimeout } from '../async.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { Bounded } from '../clients/bounded.js';
import type { WorkbenchClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { checkAssumptions, citedTicketIds, MISSING_STATUS } from '../triage/assumptions.js';
import type { AssumptionFinding, CitedTicket, MainCommit } from '../triage/assumptions.js';
import { fenceUntrusted } from '../untrusted.js';
import { AWAITING_RELEASE_ACTION } from './finalize.js';
import type { Decision } from './finalize.js';
import { boundedLog } from './git.js';
import type { GitRunner } from './worktree.js';

export const ASSUMPTION_EVENT = 'assumption_check';
export const ASSUMPTIONS_HEADING = '## Check these before you build';
const PREAMBLE = 'Bullpen compared the ticket with Workbench and main just before this run. These are leads with their evidence, not orders and not proof: confirm the ones that matter first, and never close or drop a ticket because of a match here.';
export const MAX_CITED_READS = 6;
const READ_TIMEOUT_MS = 10_000;
const MAX_OWN_COMMITS = 20;
const MAX_RECENT_COMMITS = 400;
const MAIN_REF = 'origin/main';
const URGENT_PRIORITY = 0;
const HTTP_NOT_FOUND = 404;

type Read<T> = { value: T; why?: undefined } | { value?: undefined; why: string };

export interface WorkbenchReads {
  cited: readonly Read<CitedTicket>[];
  openTickets: Read<WorkbenchTaskDetail[]>;
}

async function tryRead<T>(label: string, read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { value: await withTimeout(read(), READ_TIMEOUT_MS, label) };
  } catch (error) {
    return { why: `${label}: ${errorMessage(error)}` };
  }
}

async function readCited(workbench: Pick<WorkbenchClient, 'getTicketState'>, id: string): Promise<CitedTicket> {
  try {
    const { ticket, blocker } = await workbench.getTicketState(id);
    return {
      id, status: ticket.status, title: ticket.title, merged: blocker?.resolutionAction === AWAITING_RELEASE_ACTION,
      dependsOn: ticket.dependsOn ?? [], ...(ticket.parentId === undefined ? {} : { parentId: ticket.parentId }),
    };
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND) return { id, status: MISSING_STATUS, title: '', merged: false, dependsOn: [] };
    throw error;
  }
}

export function isUrgent(ticket: Pick<WorkbenchTicket, 'priority'>): boolean {
  return ticket.priority === URGENT_PRIORITY;
}

export async function readWorkbenchFacts(workbench: Pick<WorkbenchClient, 'getTicketState' | 'listTasks'>, ticket: WorkbenchTicket, prefixes: readonly string[]): Promise<WorkbenchReads> {
  if (isUrgent(ticket)) return { cited: [], openTickets: { value: [] } };
  const ids = citedTicketIds(ticket, prefixes).slice(0, MAX_CITED_READS);
  const [openTickets, ...cited] = await Promise.all([
    tryRead('open tickets', () => workbench.listTasks(ticket.projectId, 'active')),
    ...ids.map((id) => tryRead(`ticket ${id}`, () => readCited(workbench, id))),
  ] as const);
  return { cited, openTickets };
}

async function gitOutput(git: GitRunner, repoDir: string, args: string[]): Promise<string> {
  const result = await git(args, repoDir);
  if (result.code !== 0) throw new Error(`git ${args[0] ?? ''} failed (exit ${result.code})`);
  return result.stdout;
}

const logOfMain = (git: GitRunner, repoDir: string) => async (options: string[]): Promise<string> => gitOutput(git, repoDir, ['log', ...options, MAIN_REF]);

async function ownCommits(git: GitRunner, repoDir: string, ticketId: string): Promise<Bounded<MainCommit>> {
  const log = await boundedLog(logOfMain(git, repoDir), { limit: MAX_OWN_COMMITS, fields: ['%h', '%B'], options: ['--fixed-strings', `--grep=${ticketId}`] });
  const named = new RegExp(`(?<![A-Za-z0-9_-])${ticketId}(?![A-Za-z0-9_-])`);
  return { ...log, items: log.items.filter(([, message]) => named.test(message)).map(([sha, message]) => ({ sha, subject: message.split('\n')[0] ?? '' })) };
}

async function recentCommits(git: GitRunner, repoDir: string): Promise<MainCommit[]> {
  const log = await boundedLog(logOfMain(git, repoDir), { limit: MAX_RECENT_COMMITS, fields: ['%h', '%s'] });
  return log.items.map(([sha, subject]) => ({ sha, subject }));
}

export interface AssumptionCheck {
  findings: AssumptionFinding[];
  unread: string[];
  more?: string;
}

export async function runAssumptionCheck(input: { ticket: WorkbenchTicket; prefixes: readonly string[]; workbench: WorkbenchReads; git: GitRunner; repoDir: string }): Promise<AssumptionCheck> {
  const { ticket, git, repoDir, workbench } = input;
  const [own, recent, files] = await Promise.all([
    tryRead('commits naming the ticket', () => ownCommits(git, repoDir, ticket.id)),
    tryRead('recent commits', () => recentCommits(git, repoDir)),
    tryRead('files on main', async () => (await gitOutput(git, repoDir, ['ls-tree', '-r', '-z', '--name-only', MAIN_REF])).split('\0').filter((path) => path !== '')),
  ]);
  const findings = checkAssumptions(ticket, {
    ticketPrefixes: input.prefixes,
    cited: workbench.cited.flatMap((read) => (read.value === undefined ? [] : [read.value])),
    openTickets: workbench.openTickets.value ?? [],
    ownCommits: own.value?.items ?? [],
    recentCommits: recent.value ?? [],
    repoFiles: files.value ?? [],
  });
  const unread = [own, recent, files, workbench.openTickets, ...workbench.cited].flatMap((read) => (read.why === undefined ? [] : [read.why]));
  const cutAt = own.value?.cutAt;
  return { findings, unread, ...(cutAt === undefined ? {} : { more: `commits on main that mention ${ticket.id}: only the newest ${cutAt} were read, and more exist` }) };
}

export function assumptionNote(check: AssumptionCheck): string {
  if (check.findings.length === 0 && check.more === undefined) return '';
  const lines = check.findings.map((finding) => `- ${finding.kind} (${finding.certainty}): ${finding.evidence}. Next: ${finding.next}.`);
  const unread = check.unread.length === 0 ? [] : [`- not checked, so unknown: ${check.unread.join('; ')}`];
  const more = check.more === undefined ? [] : [`- ${check.more}`];
  return `\n${ASSUMPTIONS_HEADING}\n${PREAMBLE}\n${fenceUntrusted('workbench', [...lines, ...more, ...unread].join('\n'))}\n`;
}

export function heldBefore(db: DatabaseSync, ticketId: string, fingerprint: string): boolean {
  return db.prepare("SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.held') = 1 AND json_extract(payload, '$.fingerprint') = ? LIMIT 1")
    .get(ASSUMPTION_EVENT, ticketId, fingerprint) !== undefined;
}

export function holdFor(findings: readonly AssumptionFinding[]): Extract<Decision, { kind: 'blocked' }> | undefined {
  const concrete = findings.filter((finding) => finding.certainty === 'concrete');
  if (concrete.length === 0) return undefined;
  const waitsOn = concrete.flatMap((finding) => finding.waitsOn ?? []);
  const details = `Details:\n${concrete.map((finding) => `${finding.evidence}. Next: ${finding.next}.`).join('\n')}`;
  if (waitsOn.length === concrete.length) {
    return { kind: 'blocked', cause: 'dependency', waitsOn, reason: `This has to wait for other work it says it depends on, so nothing was started.\n${details}` };
  }
  return { kind: 'blocked', cause: 'verification', reason: `This says it depends on work that was cancelled or cannot be found, so nothing was started.\n${details}` };
}
