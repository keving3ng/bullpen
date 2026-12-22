/**
 * Keeps Bullpen's projects in step with Keg's prototype list, which Bullpen reads and cannot write. A prototype
 * appears only after Kevin's tap: it becomes a project (no release needed), gets a Workbench project and its three
 * first tickets, and Kevin is told as each stage lands. `projects` is the one list every part of Bullpen reads, so
 * it is changed in place.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { KegPrototypesClient, PrototypeRecord } from '../clients/keg-prototypes.js';
import { KegError } from '../clients/keg.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { WorkbenchProjectSaver } from '../clients/workbench-projects.js';
import type { ProjectConfig } from '../config.js';
import { appendEvent } from '../store/events.js';
import {
  adoptLegacyPrototypeTickets, findFinishedPrototypeTicket, findPrototype, forgetFinishedPrototypeTicket, listOtherBriefTickets, listPrototypeChanges, listPrototypeTickets,
  recordFinishedPrototypeTicket, recordPrototypeTicket, recordTold, savePrototype, setPrototypeBotStatus, setPrototypeState, wasTold,
} from '../store/prototypes.js';
import type { PrototypeStep } from '../store/prototypes.js';
import type { Redactor } from '../store/redact.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { ticketFingerprint } from '../triage/approval.js';
import { refuseEditedPrototypeTicket } from './approval.js';
import { automaticRuns } from './budget.js';
import { deliverPrototypeNews } from './deliver.js';
import type { DeliverDeps } from './deliver.js';
import { prototypeProject } from './project.js';
import { PROTOTYPE_LABEL, PROTOTYPE_PRIORITY } from './replies.js';
import { prototypeTickets } from './tickets.js';

const ACTOR = 'prototypes';
const HTTP_NOT_FOUND = 404;
const DONE_STATUS = 'done';
const FINISHED_STATUSES: readonly string[] = [DONE_STATUS, 'cancelled'];

export interface PrototypeSyncDeps extends DeliverDeps {
  db: DatabaseSync;
  redactor: Redactor;
  keg: Pick<KegPrototypesClient, 'list'>;
  workbench: Pick<WorkbenchClient, 'createTicket' | 'getTicket'>;
  saveProject: WorkbenchProjectSaver;
  projects: ProjectConfig[];
  /** Makes the data dirs of a project that appeared at runtime. */
  prepareProject: (project: ProjectConfig) => void;
}

function log(deps: PrototypeSyncDeps, kind: 'warn' | 'error', message: string, name?: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind, payload: { stage: 'prototype_sync', prototype: name ?? null, message } });
}

async function tellOnce(deps: PrototypeSyncDeps, name: string, key: string, text: string): Promise<void> {
  if (wasTold(deps.db, key)) return;
  await deliverPrototypeNews(deps, name, text, key);
  recordTold(deps.db, key, deps.now());
}

function removeProject(deps: PrototypeSyncDeps, name: string): void {
  const index = deps.projects.findIndex((project) => project.prototype === name);
  if (index !== -1) deps.projects.splice(index, 1);
}

function addProject(deps: PrototypeSyncDeps, project: ProjectConfig): void {
  if (deps.projects.some((existing) => existing.name === project.name)) return;
  deps.prepareProject(project);
  deps.projects.push(project);
}

/**
 * Files the three first tickets, each waiting for the one before. Idempotent per brief: a step already filed from
 * this brief is never filed again, so a pass cut off part way finishes on the next one.
 */
async function fileFirstTickets(deps: PrototypeSyncDeps, record: PrototypeRecord, project: ProjectConfig): Promise<void> {
  const texts = prototypeTickets(record.name, record.brief);
  adoptLegacyPrototypeTickets(deps.db, record.name, record.brief_hash, new Map(texts.map((text) => [text.step, ticketFingerprint(text)])));
  const filed = new Map(listPrototypeTickets(deps.db, record.name, record.brief_hash).map((entry) => [entry.step, entry.ticket]));
  if (texts.every((text) => filed.has(text.step))) return;
  await deps.saveProject({ id: project.workbenchProject, name: project.name, description: record.brief.does, repoUrl: project.repo });
  let previous: string | undefined;
  for (const text of texts) {
    const already = filed.get(text.step);
    if (already !== undefined) {
      previous = already;
      continue;
    }
    const ticket = await deps.workbench.createTicket({
      projectId: project.workbenchProject,
      title: text.title,
      description: text.description,
      acceptance: text.acceptance,
      labels: [PROTOTYPE_LABEL],
      status: 'ready',
      priority: PROTOTYPE_PRIORITY,
      idempotencyKey: `${project.name}-${record.brief_hash.slice(0, 16)}-${text.step}`,
      ...(previous === undefined ? {} : { dependsOn: [previous] }),
    });
    // The fingerprint is of Bullpen's own text, not of what Workbench echoed back.
    recordPrototypeTicket(deps.db, ticket.id, { name: record.name, step: text.step, fingerprint: ticketFingerprint(text), briefHash: record.brief_hash });
    previous = ticket.id;
  }
}

/** A finished ticket's status, as remembered, or an open ticket as Workbench has it now. */
type TicketRead = { finished: true; status: string } | { finished: false; status: string; ticket: WorkbenchTicket };

const FINISHED_CHECK_MS = 60 * 60_000;
/** Each ticket waits up to this much longer than the hour, so tickets finished on the same pass are checked apart. */
const FINISHED_CHECK_SPREAD_MS = 15 * 60_000;
const HASH_PREFIX_HEX_DIGITS = 8;
const HEX_RADIX = 16;

/** The next time a finished ticket is read: an hour from now plus the ticket's own fixed share of the spread. */
function nextFinishedCheck(id: string, now: Date): Date {
  const hashed = Number.parseInt(createHash('sha256').update(id).digest('hex').slice(0, HASH_PREFIX_HEX_DIGITS), HEX_RADIX);
  return new Date(now.getTime() + FINISHED_CHECK_MS + (hashed % FINISHED_CHECK_SPREAD_MS));
}

/**
 * BULLPEN-197: reads a prototype ticket from Workbench while it is open. Once it is done or cancelled its status is
 * kept in the database (so a restart does not read it either) and it is read again only at its next check, about
 * hourly, to notice a reopen. A reopened ticket is forgotten as finished and followed on every pass again.
 */
async function readPrototypeTicket(deps: PrototypeSyncDeps, id: string): Promise<TicketRead> {
  const now = deps.now();
  const remembered = findFinishedPrototypeTicket(deps.db, id);
  if (remembered !== undefined && now < remembered.nextCheckAt) return { finished: true, status: remembered.status };
  // Set before the read, so a read that fails is tried at the next check, not on every pass.
  if (remembered !== undefined) recordFinishedPrototypeTicket(deps.db, id, { status: remembered.status, nextCheckAt: nextFinishedCheck(id, now) }, now);
  const ticket = await deps.workbench.getTicket(id);
  if (!FINISHED_STATUSES.includes(ticket.status)) {
    if (remembered !== undefined) forgetFinishedPrototypeTicket(deps.db, id);
    return { finished: false, status: ticket.status, ticket };
  }
  recordFinishedPrototypeTicket(deps.db, id, { status: ticket.status, nextCheckAt: nextFinishedCheck(id, now) }, now);
  return { finished: true, status: ticket.status };
}

function stageText(record: PrototypeRecord, step: PrototypeStep, what: string): string {
  if (step === 'plan') return `${record.name}: the plan is ready. ${what}. Building the first version now.`;
  if (step === 'build') return `${record.name}: a first version is up at ${record.url}\n${what}. I am still checking it.`;
  return `${record.name} is ready: ${record.url}\n${what}.\nReply with changes, or say keep or drop. Don't put anything private in it.`;
}

/** A stage or a change is announced once, when its ticket is done (the checked version also needs a healthy deploy). */
async function announceProgress(deps: PrototypeSyncDeps, record: PrototypeRecord): Promise<void> {
  const stages = listPrototypeTickets(deps.db, record.name, record.brief_hash).map((entry) => ({ ...entry, key: `stage:${entry.ticket}` }));
  const changes = listPrototypeChanges(deps.db, record.name).map((ticket) => ({ ticket, step: undefined, key: `change:${ticket}` }));
  for (const { ticket, step, key } of [...stages, ...changes]) {
    if (wasTold(deps.db, key)) continue;
    if ((await readPrototypeTicket(deps, ticket)).status !== DONE_STATUS) continue;
    if ((step === 'build' || step === 'smoke') && record.health?.ok !== true) continue;
    const what = ticketSummary(deps.db, ticket)?.what ?? 'Done';
    const text = step === undefined ? `${record.name}: ${what}. Try it: ${record.url}` : stageText(record, step, what);
    await tellOnce(deps, record.name, key, text);
  }
}

/**
 * Kevin is told once when Bullpen will not go on by itself: the runs are used up, a first-version ticket was edited,
 * or tickets filed from an earlier brief are still open (they never start by themselves again).
 */
async function announceStall(deps: PrototypeSyncDeps, record: PrototypeRecord, project: ProjectConfig): Promise<void> {
  const superseded: string[] = [];
  for (const ticket of listOtherBriefTickets(deps.db, record.name, record.brief_hash)) {
    if ((await readPrototypeTicket(deps, ticket)).status === 'ready') superseded.push(ticket);
  }
  if (superseded.length > 0) {
    await tellOnce(deps, record.name, `superseded:${record.name}:${record.brief_hash}`, `${record.name}: the brief changed, so I will not start ${superseded.length} open steps from the earlier brief by myself (${superseded.join(', ')}). Cancel them, or tell me to start them.`);
  }
  const changes = listPrototypeChanges(deps.db, record.name);
  const { used, allowed } = automaticRuns(deps.db, project.name, record.name);
  for (const { ticket } of listPrototypeTickets(deps.db, record.name, record.brief_hash)) {
    const read = await readPrototypeTicket(deps, ticket);
    if (read.finished || read.status !== 'ready') continue;
    const current = read.ticket;
    if (refuseEditedPrototypeTicket(deps.db, current) !== undefined) {
      await tellOnce(deps, record.name, `edited:${ticket}`, `${record.name}: one of its first steps was edited, so I will not start it by myself. Tell me to start it if the edit is fine.`);
    } else if (used >= allowed) {
      await tellOnce(deps, record.name, `budget:${record.name}:${changes.length}`, `${record.name}: I used the runs I may start by myself and it is not finished. Ask for a change or tell me to continue.`);
    }
  }
}

async function applyActive(deps: PrototypeSyncDeps, record: PrototypeRecord, own: readonly ProjectConfig[]): Promise<void> {
  const built = prototypeProject(record, own);
  if (!built.ok) {
    removeProject(deps, record.name);
    log(deps, 'error', `prototype refused: ${built.reason}`, record.name);
    return;
  }
  // A restore after a drop: botkit offers a bot again, unless it never let the connected one go.
  const before = findPrototype(deps.db, record.name);
  if (before !== undefined && before.state !== 'active' && before.botStatus !== 'connected') setPrototypeBotStatus(deps.db, record.name, 'none');
  savePrototype(deps.db, { name: record.name, workbenchProject: built.project.workbenchProject, state: 'active', briefHash: record.brief_hash }, deps.now());
  addProject(deps, built.project);
  await fileFirstTickets(deps, record, built.project);
  await announceProgress(deps, record);
  await announceStall(deps, record, built.project);
}

async function applyRecord(deps: PrototypeSyncDeps, record: PrototypeRecord, own: readonly ProjectConfig[]): Promise<void> {
  if (record.state === 'active') return applyActive(deps, record, own);
  removeProject(deps, record.name);
  const key = `${record.state}:${record.name}:${record.brief_hash}:${record.created}`;
  if (record.state === 'declined') await tellOnce(deps, record.name, key, `${record.name}: not building it, as you chose.`);
  if (record.state === 'expired') await tellOnce(deps, record.name, key, `${record.name}: the approval ran out. Ask again if you still want it.`);
  if (record.state === 'failed') await tellOnce(deps, record.name, key, `${record.name}: setting it up failed at "${record.error?.step ?? 'an unknown step'}". Nothing was left behind.`);
  const known = findPrototype(deps.db, record.name);
  if (record.state === 'archived' && known?.state === 'active') {
    // Always listed to botkit until it says `released`: it may have offered a bot nobody has started yet.
    setPrototypeState(deps.db, record.name, 'dropped');
  }
}

/** One pass. A Keg without the prototype API (404) means there are none. */
export async function syncPrototypes(deps: PrototypeSyncDeps): Promise<void> {
  let list: Awaited<ReturnType<KegPrototypesClient['list']>>;
  try {
    list = await deps.keg.list();
  } catch (error) {
    if (error instanceof KegError && error.status === HTTP_NOT_FOUND) return;
    log(deps, 'warn', error instanceof Error ? error.message : String(error));
    return;
  }
  if (list.invalid > 0) log(deps, 'warn', `${list.invalid} prototype records did not fit the contract`);
  const own = deps.projects.filter((project) => project.prototype === undefined);
  for (const record of list.items) {
    try {
      await applyRecord(deps, record, own);
    } catch (error) {
      log(deps, 'error', error instanceof Error ? error.message : String(error), record.name);
    }
  }
}

const SYNC_INTERVAL_MS = 60_000;

/** Syncs every minute until shutdown, one pass at a time. The timer never keeps the process alive. */
export function runPrototypeSync(sync: () => Promise<void>, signal: AbortSignal, onError: (error: unknown) => void): void {
  let running = false;
  const pass = (): void => {
    if (running || signal.aborted) return;
    running = true;
    sync().catch(onError).finally(() => {
      running = false;
    });
  };
  pass();
  const timer = setInterval(pass, SYNC_INTERVAL_MS);
  timer.unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}
