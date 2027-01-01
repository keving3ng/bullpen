import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { KegPrototypesClient, PrototypeRecord } from '../clients/keg-prototypes.js';
import { KegError } from '../clients/keg.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { WorkbenchProjectSaver } from '../clients/workbench-projects.js';
import type { ProjectConfig } from '../config.js';
import { appendEvent } from '../store/events.js';
import {
  adoptLegacyPrototypeTickets, findFinishedPrototypeTicket, findPrototype, forgetFinishedPrototypeTicket, listOtherBriefTickets, listPrototypeChanges, listPrototypeTickets, listStrandedMessages,
  recordFinishedPrototypeTicket, recordPrototypeTicket, recordTold, savePrototype, setPrototypeBotStatus, setPrototypeState, wasTold,
} from '../store/prototypes.js';
import type { PrototypeStep } from '../store/prototypes.js';
import type { Redactor } from '../store/redact.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { ticketFingerprint } from '../triage/approval.js';
import { refuseEditedPrototypeTicket } from './approval.js';
import { automaticRuns } from './budget.js';
import { deliverPrototypeNews, deliverStrandedMessage } from './deliver.js';
import type { DeliverDeps } from './deliver.js';
import { prototypeProject } from './project.js';
import { PROTOTYPE_LABEL, PROTOTYPE_PRIORITY } from './replies.js';
import { prototypeTickets } from './tickets.js';
import { isFinalStatus } from '../workbench-contract.js';

const ACTOR = 'prototypes';
const HTTP_NOT_FOUND = 404;
const DONE_STATUS = 'done';

export interface PrototypeSyncDeps extends DeliverDeps {
  db: DatabaseSync;
  redactor: Redactor;
  keg: Pick<KegPrototypesClient, 'list'>;
  workbench: Pick<WorkbenchClient, 'createTicket' | 'getTicket'>;
  saveProject: WorkbenchProjectSaver;
  projects: ProjectConfig[];
  prepareProject: (project: ProjectConfig) => void;
}

function log(deps: PrototypeSyncDeps, kind: 'warn' | 'error', message: string, name?: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind, payload: { stage: 'prototype_sync', prototype: name ?? null, message } });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function tellOnce(deps: PrototypeSyncDeps, name: string, key: string, text: string): Promise<void> {
  if (wasTold(deps.db, key)) return;
  await deliverPrototypeNews(deps, name, text, key);
  recordTold(deps.db, key, deps.now());
}

async function deliverStranded(deps: PrototypeSyncDeps): Promise<void> {
  for (const message of listStrandedMessages(deps.db)) {
    try {
      await deliverStrandedMessage(deps, message);
    } catch (error) {
      log(deps, 'error', `message ${message.id} of a released bot was not sent: ${errorText(error)}`, message.name);
    }
  }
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
    recordPrototypeTicket(deps.db, ticket.id, { name: record.name, step: text.step, fingerprint: ticketFingerprint(text), briefHash: record.brief_hash });
    previous = ticket.id;
  }
}

type TicketRead = { finished: true; status: string } | { finished: false; status: string; ticket: WorkbenchTicket };

const FINISHED_CHECK_MS = 60 * 60_000;
const FINISHED_CHECK_SPREAD_MS = 15 * 60_000;
const HASH_PREFIX_HEX_DIGITS = 8;
const HEX_RADIX = 16;

function nextFinishedCheck(id: string, now: Date): Date {
  const hashed = Number.parseInt(createHash('sha256').update(id).digest('hex').slice(0, HASH_PREFIX_HEX_DIGITS), HEX_RADIX);
  return new Date(now.getTime() + FINISHED_CHECK_MS + (hashed % FINISHED_CHECK_SPREAD_MS));
}

async function readPrototypeTicket(deps: PrototypeSyncDeps, id: string): Promise<TicketRead> {
  const now = deps.now();
  const remembered = findFinishedPrototypeTicket(deps.db, id);
  if (remembered !== undefined && now < remembered.nextCheckAt) return { finished: true, status: remembered.status };
  if (remembered !== undefined) recordFinishedPrototypeTicket(deps.db, id, { status: remembered.status, nextCheckAt: nextFinishedCheck(id, now) }, now);
  const ticket = await deps.workbench.getTicket(id);
  if (!isFinalStatus(ticket.status)) {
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

async function eachTicket<T extends { ticket: string }>(deps: PrototypeSyncDeps, name: string, failed: Set<string>, entries: readonly T[], act: (entry: T) => Promise<void>): Promise<void> {
  for (const entry of entries) {
    if (failed.has(entry.ticket)) continue;
    try {
      await act(entry);
    } catch (error) {
      failed.add(entry.ticket);
      log(deps, 'error', `${entry.ticket}: ${errorText(error)}`, name);
    }
  }
}

async function announceProgress(deps: PrototypeSyncDeps, record: PrototypeRecord, failed: Set<string>): Promise<void> {
  const stages = listPrototypeTickets(deps.db, record.name, record.brief_hash).map((entry) => ({ ...entry, key: `stage:${entry.ticket}` }));
  const changes = listPrototypeChanges(deps.db, record.name).map((ticket) => ({ ticket, step: undefined, key: `change:${ticket}` }));
  await eachTicket(deps, record.name, failed, [...stages, ...changes], async ({ ticket, step, key }) => {
    if (wasTold(deps.db, key)) return;
    if ((await readPrototypeTicket(deps, ticket)).status !== DONE_STATUS) return;
    if ((step === 'build' || step === 'smoke') && record.health?.ok !== true) return;
    const what = ticketSummary(deps.db, ticket)?.what ?? 'Done';
    const text = step === undefined ? `${record.name}: ${what}. Try it: ${record.url}` : stageText(record, step, what);
    await tellOnce(deps, record.name, key, text);
  });
}

async function announceStall(deps: PrototypeSyncDeps, record: PrototypeRecord, project: ProjectConfig, failed: Set<string>): Promise<void> {
  const superseded: string[] = [];
  const earlier = listOtherBriefTickets(deps.db, record.name, record.brief_hash).map((ticket) => ({ ticket }));
  await eachTicket(deps, record.name, failed, earlier, async ({ ticket }) => {
    if ((await readPrototypeTicket(deps, ticket)).status === 'ready') superseded.push(ticket);
  });
  if (superseded.length > 0) {
    const unread = earlier.map(({ ticket }) => ticket).filter((ticket) => failed.has(ticket));
    const unreadNote = unread.length === 0 ? '' : ` I could not read ${unread.join(', ')}, so check that too.`;
    await tellOnce(deps, record.name, `superseded:${record.name}:${record.brief_hash}`, `${record.name}: the brief changed, so I will not start ${superseded.length} open steps from the earlier brief by myself (${superseded.join(', ')}). Cancel them, or tell me to start them.${unreadNote}`);
  }
  const changes = listPrototypeChanges(deps.db, record.name);
  const { used, allowed } = automaticRuns(deps.db, project.name, record.name);
  await eachTicket(deps, record.name, failed, listPrototypeTickets(deps.db, record.name, record.brief_hash), async ({ ticket }) => {
    const read = await readPrototypeTicket(deps, ticket);
    if (read.finished || read.status !== 'ready') return;
    const current = read.ticket;
    if (refuseEditedPrototypeTicket(deps.db, current) !== undefined) {
      await tellOnce(deps, record.name, `edited:${ticket}`, `${record.name}: one of its first steps was edited, so I will not start it by myself. Tell me to start it if the edit is fine.`);
    } else if (used >= allowed) {
      await tellOnce(deps, record.name, `budget:${record.name}:${changes.length}`, `${record.name}: I used the runs I may start by myself and it is not finished. Ask for a change or tell me to continue.`);
    }
  });
}

async function applyActive(deps: PrototypeSyncDeps, record: PrototypeRecord, own: readonly ProjectConfig[]): Promise<void> {
  const built = prototypeProject(record, own);
  if (!built.ok) {
    removeProject(deps, record.name);
    log(deps, 'error', `prototype refused: ${built.reason}`, record.name);
    return;
  }
  const before = findPrototype(deps.db, record.name);
  if (before !== undefined && before.state !== 'active' && before.botStatus !== 'connected') setPrototypeBotStatus(deps.db, record.name, 'none');
  savePrototype(deps.db, { name: record.name, workbenchProject: built.project.workbenchProject, state: 'active', briefHash: record.brief_hash }, deps.now());
  addProject(deps, built.project);
  await fileFirstTickets(deps, record, built.project);
  const failed = new Set<string>();
  await announceProgress(deps, record, failed);
  await announceStall(deps, record, built.project, failed);
}

async function applyRecord(deps: PrototypeSyncDeps, record: PrototypeRecord, own: readonly ProjectConfig[]): Promise<void> {
  if (record.state === 'active') return applyActive(deps, record, own);
  removeProject(deps, record.name);
  const key = `${record.state}:${record.name}:${record.brief_hash}:${record.created}`;
  if (record.state === 'declined') await tellOnce(deps, record.name, key, `${record.name}: not building it, as you chose.`);
  if (record.state === 'expired') await tellOnce(deps, record.name, key, `${record.name}: the approval ran out. Ask again if you still want it.`);
  if (record.state === 'failed') await tellOnce(deps, record.name, key, `${record.name}: setting it up failed at "${record.error?.step ?? 'an unknown step'}". Nothing was left behind.`);
  const known = findPrototype(deps.db, record.name);
  if (record.state === 'stopped' && known?.state === 'active') setPrototypeState(deps.db, record.name, 'stopped');
  if (record.state === 'archived' && (known?.state === 'active' || known?.state === 'stopped')) setPrototypeState(deps.db, record.name, 'dropped');
}

export async function syncPrototypes(deps: PrototypeSyncDeps): Promise<void> {
  await deliverStranded(deps);
  let list: Awaited<ReturnType<KegPrototypesClient['list']>>;
  try {
    list = await deps.keg.list();
  } catch (error) {
    if (error instanceof KegError && error.status === HTTP_NOT_FOUND) return;
    log(deps, 'warn', errorText(error));
    return;
  }
  if (list.invalid > 0) log(deps, 'warn', `${list.invalid} prototype records did not fit the contract`);
  const own = deps.projects.filter((project) => project.prototype === undefined);
  for (const record of list.items) {
    try {
      await applyRecord(deps, record, own);
    } catch (error) {
      log(deps, 'error', errorText(error), record.name);
    }
  }
}

const SYNC_INTERVAL_MS = 60_000;

export function runPrototypeSync(sync: () => Promise<void>, signal: AbortSignal, onError: (error: unknown) => void, intervalMs: number = SYNC_INTERVAL_MS): void {
  let running = false;
  const pass = (): void => {
    if (running || signal.aborted) return;
    running = true;
    sync().catch(onError).finally(() => {
      running = false;
    });
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  timer.unref();
  signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}
