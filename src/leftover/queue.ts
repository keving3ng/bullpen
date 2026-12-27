import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { hasSecretShape } from './scan.js';
import type { Claim, Job, Outcome } from './tick.js';

export const WRITE_LABEL = 'chatgpt-ok';
export const READ_LABEL = 'chatgpt-read';
const NEVER_LABELS = ['security', 'human-step'];
const LEASE_SECONDS = 7200;
const RECHECK_SECONDS = 86_400;
const NOTE_LIMIT = 8000;

export interface QueueDeps {
  workbench: WorkbenchClient;
  projects: readonly string[];
  now(): Date;
  branchExists(projectId: string, branch: string): Promise<boolean>;
}

export function branchFor(ticketId: string): string {
  return `chatgpt/${ticketId.toLowerCase()}`;
}

export function eligible(ticket: WorkbenchTicket): boolean {
  if (ticket.labelsUnreadable === true || ticket.labels.some((label) => NEVER_LABELS.includes(label))) return false;
  if (ticket.createdByAuthenticated !== true || ticket.externalSource === true || ticket.claimActive === true) return false;
  return ticket.labels.includes(WRITE_LABEL) || ticket.labels.includes(READ_LABEL);
}

function promptFor(ticket: WorkbenchTicket, writes: boolean): string {
  const task = writes
    ? 'Implement the ticket below in this repository. Follow AGENTS.md. Add tests and run what you can; network is off and tests that need localhost fail here. Do not commit, push or deploy.'
    : 'Answer the research, planning or review ticket below from this repository. Change nothing. Your final message is the deliverable.';
  return [task, '', `# ${ticket.id}: ${ticket.title}`, ticket.description, '', '## Acceptance', ticket.acceptance].join('\n');
}

async function handBack(deps: QueueDeps, ticketId: string, token: string, outcome: Outcome): Promise<void> {
  const { workbench } = deps;
  if (outcome.kind === 'stopped') {
    await workbench.release(ticketId, token, `ChatGPT leftover job stopped, nothing handed over: ${outcome.why}`);
    return;
  }
  if (outcome.kind === 'note') await workbench.comment(ticketId, `ChatGPT leftover job note, unreviewed:\n\n${outcome.text.slice(0, NOTE_LIMIT)}`);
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

async function candidates(deps: QueueDeps, done: ReadonlySet<string>): Promise<WorkbenchTicket[]> {
  const lists = await Promise.all(deps.projects.map((project) => deps.workbench.listReady(project)));
  return lists.flat().filter((ticket) => eligible(ticket) && !done.has(ticket.id));
}

export async function nextClaim(deps: QueueDeps, done: ReadonlySet<string>): Promise<Claim | undefined> {
  for (const ticket of await candidates(deps, done)) {
    if (await deps.branchExists(ticket.projectId, branchFor(ticket.id))) continue;
    const writes = ticket.labels.includes(WRITE_LABEL);
    const prompt = promptFor(ticket, writes);
    if (hasSecretShape(prompt)) continue;
    const { claimToken } = await deps.workbench.claim(ticket.id, LEASE_SECONDS);
    const job: Job = { ticketId: ticket.id, projectId: ticket.projectId, prompt, writes };
    return { job, handBack: (outcome) => handBack(deps, ticket.id, claimToken, outcome) };
  }
  return undefined;
}
