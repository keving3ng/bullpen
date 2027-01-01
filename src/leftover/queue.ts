import type { DatabaseSync } from 'node:sqlite';
import { NEXT_AGENT_NOTE } from '../clients/comment-parts.js';
import { WorkbenchError, type WorkbenchClient, type WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { ATTEMPT_LIMIT, type Attempts, type SavedResult } from './store.js';
import { refuseHeldTicket } from '../holds.js';
import { ruleAllowsClaim } from '../scheduler/self-start-rule.js';
import { isTrustedCreatorStart } from '../trusted-start.js';
import { hasSecretShape } from './scan.js';
import type { Claim, Job, Outcome, TickDeps } from './tick.js';

export const WRITE_LABEL = 'chatgpt-ok';
export const READ_LABEL = 'chatgpt-read';
export const NOW_LABEL = 'chatgpt-now';
const LEASE_SECONDS = 7200;
const RECHECK_SECONDS = 86_400;
const NOTE_LIMIT = 8000;
const WHY_LIMIT = 250;
const CONFLICT = 409;

export interface QueueDeps {
  db: DatabaseSync;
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

async function handBackStopped(deps: QueueDeps, ticketId: string, token: string, why: string): Promise<void> {
  try {
    if (deps.attempts.spent(ticketId)) await deps.workbench.comment(ticketId, retiredNote(why), NEXT_AGENT_NOTE);
  } finally {
    await deps.workbench.release(ticketId, token, `ChatGPT leftover job stopped, nothing handed over: ${why}`);
  }
}

function retiredNote(why: string): string {
  return `The ChatGPT leftover job will not try this ticket again: ${ATTEMPT_LIMIT} of its runs stopped before finishing. The last one stopped because: ${why.slice(0, WHY_LIMIT)}`;
}

async function handBack(deps: QueueDeps, ticketId: string, token: string, outcome: Outcome): Promise<void> {
  if (outcome.kind === 'stopped') {
    if (outcome.spared === true) deps.attempts.forgive(ticketId);
    await handBackStopped(deps, ticketId, token, outcome.why);
    return;
  }
  deps.attempts.saveResult(ticketId, outcome, deps.now());
  await deliver(deps, ticketId, token, { outcome, noted: false });
}

async function deliver(deps: QueueDeps, ticketId: string, token: string, { outcome, noted }: SavedResult): Promise<void> {
  const { workbench } = deps;
  if (outcome.kind === 'note' && !noted) {
    await workbench.comment(ticketId, `ChatGPT leftover job note, unreviewed:\n\n${outcome.text.slice(0, NOTE_LIMIT)}`, { type: 'note', to: 'the reviewer' });
    deps.attempts.markNoted(ticketId);
  }
  const action = outcome.kind === 'branch'
    ? `Run the tests and an independent review of origin/${outcome.branch}, then merge or discard it. Nothing is merged.`
    : 'Read the job note on this ticket, or remove its ChatGPT label if nothing came of it.';
  await workbench.release(ticketId, token, action, {
    cause: 'verification',
    reason: outcome.kind === 'branch' ? `ChatGPT wrote ${outcome.branch}; it needs tests and independent review.` : `ChatGPT finished with ${outcome.kind}; needs a look.`,
    check_after: Math.floor(deps.now().getTime() / 1000) + RECHECK_SECONDS,
    resolution: { owner: 'agent', action },
  });
  deps.attempts.finish(ticketId);
}

function mayStart(deps: QueueDeps, ticket: WorkbenchTicket, early: boolean): boolean {
  return eligible(ticket) && ruleAllowsClaim(deps.db, ticket) && refuseHeldTicket(deps.db, ticket.id, deps.now()) === undefined && (!early || ticket.labels.includes(NOW_LABEL));
}

async function candidates(deps: QueueDeps, early: boolean): Promise<WorkbenchTicket[]> {
  const lists = await Promise.all(deps.projects.map((project) => deps.workbench.listReady(project)));
  return lists.flat().filter((ticket) => mayStart(deps, ticket, early) && jobFor(ticket) !== undefined);
}

function jobFor(ticket: WorkbenchTicket): Job | undefined {
  const writes = ticket.labels.includes(WRITE_LABEL);
  const prompt = promptFor(ticket, writes);
  return hasSecretShape(prompt) ? undefined : { ticketId: ticket.id, projectId: ticket.projectId, prompt, writes };
}

function jobForClaimed(deps: QueueDeps, listed: WorkbenchTicket, claimed: WorkbenchTicket, early: boolean): Job | undefined {
  if (claimed.id !== listed.id || claimed.projectId !== listed.projectId) return undefined;
  return mayStart(deps, { ...claimed, claimActive: false }, early) ? jobFor(claimed) : undefined;
}

async function claimUnlessRefused(deps: QueueDeps, ticketId: string): Promise<Awaited<ReturnType<WorkbenchClient['claim']>> | undefined> {
  try {
    return await deps.workbench.claim(ticketId, LEASE_SECONDS);
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === CONFLICT) return undefined;
    throw error;
  }
}

async function claimChecked(deps: QueueDeps, ticket: WorkbenchTicket, early: boolean): Promise<{ job: Job; token: string } | undefined> {
  const claimed = await claimUnlessRefused(deps, ticket.id);
  if (claimed === undefined) return undefined;
  const job = jobForClaimed(deps, ticket, claimed.ticket, early);
  if (job !== undefined) return { job, token: claimed.claimToken };
  await deps.workbench.release(ticket.id, claimed.claimToken, 'ChatGPT leftover job did not start: the ticket no longer passes the start checks after the claim.');
  return undefined;
}

async function handOverOne(deps: QueueDeps, ticket: WorkbenchTicket): Promise<void> {
  const saved = deps.attempts.savedResult(ticket.id);
  if (saved === undefined) return;
  const claimed = await claimChecked(deps, ticket, false);
  if (claimed !== undefined) await deliver(deps, ticket.id, claimed.token, saved);
}

export async function handOverSaved(deps: QueueDeps, log: TickDeps['log']): Promise<void> {
  if (!deps.attempts.hasSavedResults()) return;
  for (const ticket of await candidates(deps, false)) {
    try {
      await handOverOne(deps, ticket);
    } catch (error) {
      log({ event: 'failed', ticketId: ticket.id, why: cutCredentialShapes(errorMessage(error)) });
    }
  }
}

function needsWork(deps: QueueDeps, ticketId: string): boolean {
  return !deps.attempts.spent(ticketId) && deps.attempts.savedResult(ticketId) === undefined;
}

export async function nextClaim(deps: QueueDeps, done: ReadonlySet<string>, early = false): Promise<Claim | undefined> {
  for (const ticket of await candidates(deps, early)) {
    if (done.has(ticket.id) || !needsWork(deps, ticket.id) || (await deps.branchExists(ticket.projectId, branchFor(ticket.id)))) continue;
    const claimed = await claimChecked(deps, ticket, early);
    if (claimed === undefined) continue;
    deps.attempts.start(ticket.id);
    return { job: claimed.job, handBack: (outcome) => handBack(deps, ticket.id, claimed.token, outcome) };
  }
  return undefined;
}
