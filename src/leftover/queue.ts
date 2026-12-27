import { WorkbenchError, type WorkbenchClient, type WorkbenchTicket } from '../clients/workbench.js';
import type { Attempts } from './store.js';
import { isTrustedCreatorStart } from '../trusted-start.js';
import { hasSecretShape } from './scan.js';
import type { Claim, Job, Outcome } from './tick.js';

export const WRITE_LABEL = 'chatgpt-ok';
export const READ_LABEL = 'chatgpt-read';
export const NOW_LABEL = 'chatgpt-now';
const LEASE_SECONDS = 7200;
const RECHECK_SECONDS = 86_400;
const NOTE_LIMIT = 8000;
const CONFLICT = 409;

export interface QueueDeps {
  workbench: WorkbenchClient;
  projects: readonly string[];
  now(): Date;
  branchExists(projectId: string, branch: string): Promise<boolean>;
  attempts: Attempts;
}

export function branchFor(ticketId: string): string {
  return `chatgpt/${ticketId.toLowerCase()}`;
}

export function eligible(ticket: WorkbenchTicket): boolean {
  if (!isTrustedCreatorStart(ticket)) return false;
  if (ticket.externalSource === true || ticket.claimActive === true || ticket.dispatchHold !== undefined) return false;
  return ticket.labels.includes(WRITE_LABEL) || ticket.labels.includes(READ_LABEL);
}

function promptFor(ticket: WorkbenchTicket, writes: boolean): string {
  const task = writes
    ? 'Implement the ticket below in this repository. Follow AGENTS.md. Add tests and run what you can. Do not commit, push or deploy.'
    : 'Answer the research, planning or review ticket below from this repository. Change nothing. Your final message is the deliverable.';
  return [task, '', `# ${ticket.id}: ${ticket.title}`, ticket.description, '', '## Acceptance', ticket.acceptance].join('\n');
}

async function handBack(deps: QueueDeps, ticketId: string, token: string, outcome: Outcome): Promise<void> {
  const { workbench } = deps;
  if (outcome.kind !== 'stopped') deps.attempts.finish(ticketId);
  else if (outcome.spared === true) deps.attempts.forgive(ticketId);
  if (outcome.kind === 'stopped') {
    await workbench.release(ticketId, token, `ChatGPT leftover job stopped, nothing handed over: ${outcome.why}`);
    return;
  }
  if (outcome.kind === 'note') await workbench.comment(ticketId, `ChatGPT leftover job note, unreviewed:\n\n${outcome.text.slice(0, NOTE_LIMIT)}`, { type: 'note', to: 'the reviewer' });
  const action = outcome.kind === 'branch'
    ? `Run the tests and an independent review of origin/${outcome.branch}, then merge or discard it. Nothing is merged.`
    : 'Read the job note on this ticket, or remove its ChatGPT label if nothing came of it.';
  await workbench.release(ticketId, token, action, {
    cause: 'verification',
    reason: outcome.kind === 'branch' ? `ChatGPT wrote ${outcome.branch}; it needs tests and independent review.` : `ChatGPT finished with ${outcome.kind}; needs a look.`,
    check_after: Math.floor(deps.now().getTime() / 1000) + RECHECK_SECONDS,
    resolution: { owner: 'agent', action },
  });
}

async function candidates(deps: QueueDeps, done: ReadonlySet<string>, early: boolean): Promise<WorkbenchTicket[]> {
  const lists = await Promise.all(deps.projects.map((project) => deps.workbench.listReady(project)));
  return lists.flat().filter((ticket) => eligible(ticket) && (!early || ticket.labels.includes(NOW_LABEL)) && !done.has(ticket.id) && !deps.attempts.spent(ticket.id));
}

async function claimUnlessRefused(deps: QueueDeps, ticketId: string): Promise<string | undefined> {
  try {
    return (await deps.workbench.claim(ticketId, LEASE_SECONDS)).claimToken;
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === CONFLICT) return undefined;
    throw error;
  }
}

export async function nextClaim(deps: QueueDeps, done: ReadonlySet<string>, early = false): Promise<Claim | undefined> {
  for (const ticket of await candidates(deps, done, early)) {
    if (await deps.branchExists(ticket.projectId, branchFor(ticket.id))) continue;
    const writes = ticket.labels.includes(WRITE_LABEL);
    const prompt = promptFor(ticket, writes);
    if (hasSecretShape(prompt)) continue;
    const claimToken = await claimUnlessRefused(deps, ticket.id);
    if (claimToken === undefined) continue;
    deps.attempts.start(ticket.id);
    const job: Job = { ticketId: ticket.id, projectId: ticket.projectId, prompt, writes };
    return { job, handBack: (outcome) => handBack(deps, ticket.id, claimToken, outcome) };
  }
  return undefined;
}
