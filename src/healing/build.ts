import type { DatabaseSync } from 'node:sqlite';
import { pruneTranscripts } from '../audit/transcripts.js';
import { errorMessage, isRecord } from '../errors.js';
import type { TicketState, WorkbenchClient } from '../clients/workbench.js';
import type { AppConfig } from '../config.js';
import type { NewEvent } from '../store/events.js';
import {
  diskCondition, healedRecently, leftoversCondition, loopStalledCondition, memoryCondition, repeatFailureCondition, stalledRunCondition, unreachableCondition,
} from './conditions.js';
import { capReleaseCondition } from './conditions.js';
import type { CappedTicket, HealingGuard, HealingSupervisor, MemoryUsage, DiskUsage, ServiceProbe, WatchedLoop } from './conditions.js';
import { capFingerprint, capReleasedSince, lastCap, CAP_CONDITION, CAP_LABEL, CAP_CHECK_SECONDS } from './cap.js';
import { Healer, HEALING_KIND } from './healer.js';
import type { Condition, ConditionId } from './healer.js';
import { KEVIN_ACTION, staysStoppedBlocker } from '../kevin-hold.js';
import { endedWait, needsKevinFirst, offKevinListField } from '../off-kevin-list.js';
import { isFinalStatus } from '../workbench-contract.js';

const CAP_ENDED_WAIT = "Bullpen's self-check stopped retrying this ticket, so it no longer waits for a result.";
const FIXED_TEXT = { redact: (text: string): string => text };

export const HEALING_THRESHOLDS = {
  memoryPercent: 90,
  memoryRecoverPercent: 80,
  memorySustainChecks: 3,
  memoryCooldownMs: 2 * 60_000,
  stallQuietMs: 45 * 60_000,
  stallMinCpuTicks: 100,
  stallCooldownMs: 5 * 60_000,
  leftoverProcessAgeMs: 10 * 60_000,
  leftoverCooldownMs: 10 * 60_000,
  diskPercent: 90,
  diskRecoverPercent: 85,
  diskCooldownMs: 10 * 60_000,
  unreachableFailures: 2,
  unreachableMaxBackoffMs: 10 * 60_000,
  unreachableAlertAfterMs: 10 * 60_000,
  loopMaxAgeMs: 5 * 60_000,
  loopCooldownMs: 3 * 60_000,
  loopExitWindowMs: 60 * 60_000,
  repeatFailures: 3,
  repeatWindowMs: 7 * 24 * 60 * 60_000,
  retryWindowMs: 24 * 60 * 60_000,
} as const;

const GITHUB_PROBE_URL = 'https://github.com/';

export interface HealingBuildDeps {
  config: AppConfig;
  db: DatabaseSync;
  record: (event: NewEvent) => void;
  notify: (text: string, ref: string) => Promise<void>;
  supervisor: HealingSupervisor;
  guard: HealingGuard;
  awaitingTurn?: (runId: string) => boolean;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  memoryUsage: () => Promise<MemoryUsage | undefined>;
  diskUsage: () => Promise<DiskUsage | undefined>;
  loops: WatchedLoop[];
  exit: () => void;
  transcriptsDir: string;
  startedAt: number;
  now: () => number;
  reachable: (url: string) => Promise<boolean>;
}

export function buildHealer(deps: HealingBuildDeps): Healer | undefined {
  const settings = deps.config.healing;
  if (settings === undefined || !settings.enabled) return undefined;
  const t = HEALING_THRESHOLDS;
  const since = (ms: number): string => new Date(deps.now() - ms).toISOString();
  const services: ServiceProbe[] = [
    { name: 'Workbench', reachable: () => deps.reachable(deps.config.workbenchUrl) },
    { name: 'Keg', reachable: () => deps.reachable(deps.config.kegUrl) },
    { name: 'GitHub', reachable: () => deps.reachable(GITHUB_PROBE_URL) },
  ];
  const all: Condition[] = [
    memoryCondition({
      usage: deps.memoryUsage,
      guard: deps.guard,
      supervisor: deps.supervisor,
      retriedBefore: (ticket) => healedRecently(deps.db, ticket, 'memory', since(t.retryWindowMs)),
      thresholdPercent: t.memoryPercent,
      recoverPercent: t.memoryRecoverPercent,
      sustainChecks: t.memorySustainChecks,
      cooldownMs: t.memoryCooldownMs,
    }),
    stalledRunCondition({
      supervisor: deps.supervisor,
      guard: deps.guard,
      awaitingTurn: deps.awaitingTurn,
      now: deps.now,
      quietMs: t.stallQuietMs,
      minCpuTicks: t.stallMinCpuTicks,
      cooldownMs: t.stallCooldownMs,
    }),
    leftoversCondition({ supervisor: deps.supervisor, guard: deps.guard, minProcessAgeMs: t.leftoverProcessAgeMs, cooldownMs: t.leftoverCooldownMs }),
    diskCondition({
      usage: deps.diskUsage,
      thresholdPercent: t.diskPercent,
      recoverPercent: t.diskRecoverPercent,
      cooldownMs: t.diskCooldownMs,
      prune: async () => {
        pruneTranscripts(deps.transcriptsDir, new Date(deps.now()));
        const removed = await deps.supervisor.cleanupLeftoverWorkDirs();
        return `pruned transcripts under their retention rules and removed ${removed.length} leftover work dir(s)`;
      },
    }),
    unreachableCondition({ services, now: deps.now, failuresToDetect: t.unreachableFailures, maxBackoffMs: t.unreachableMaxBackoffMs, alertAfterMs: t.unreachableAlertAfterMs }),
    loopStalledCondition({
      loops: deps.loops,
      now: deps.now,
      startedAt: deps.startedAt,
      maxAgeMs: t.loopMaxAgeMs,
      cooldownMs: t.loopCooldownMs,
      ...(settings.exitOnLoopStall ? { exit: deps.exit, exitedRecently: () => exitedRecently(deps.db, since(t.loopExitWindowMs)) } : {}),
    }),
    capReleaseCondition({
      db: deps.db,
      cappedTickets: cappedTicketReader(deps.db, deps.workbench, deps.record),
      release: (ticket) => releaseCap(deps.workbench, ticket),
    }),
    repeatFailureCondition({
      db: deps.db,
      since: deps.startedAt,
      now: deps.now,
      failures: t.repeatFailures,
      windowMs: t.repeatWindowMs,
      activeTickets: () => new Set(deps.supervisor.runActivity().map((run) => run.ticket)),
      block: (_project, ticket, reason) => blockRepeatedTicket(deps.workbench, ticket, reason, deps.now(), (fingerprint) => deps.record({ actor: 'bullpen', kind: HEALING_KIND, ticket, payload: { condition: CAP_CONDITION, action: 'cap', ok: 1, fingerprint } })),
    }),
  ];
  const disabled = new Set<ConditionId>(settings.disabled);
  return new Healer({ conditions: all.filter((condition) => !disabled.has(condition.id)), record: deps.record, notify: deps.notify, now: deps.now });
}

export function cappedTicketReader(db: DatabaseSync, workbench: Pick<WorkbenchClient, 'getTicketState'>, record: (event: NewEvent) => void): () => Promise<CappedTicket[]> {
  const closedCaps = new Set<string>();
  const unreadable = new Set<string>();
  const readOne = async (ticket: string, capKey: string): Promise<CappedTicket | undefined> => {
    try {
      const state = await workbench.getTicketState(ticket);
      unreadable.delete(ticket);
      if (isFinalStatus(state.ticket.status)) closedCaps.add(capKey);
      if (state.ticket.status !== 'blocked' || !state.ticket.labels.includes(CAP_LABEL)) return undefined;
      return { project: state.ticket.projectId, ticket, fingerprint: capFingerprint(state.ticket) };
    } catch (error) {
      if (!unreadable.has(ticket)) record({ actor: 'bullpen', kind: 'error', ticket, payload: { stage: 'cap_release_read', message: errorMessage(error) } });
      unreadable.add(ticket);
      return undefined;
    }
  };
  return async () => {
    const rows = db.prepare(
      `SELECT DISTINCT ticket FROM events WHERE kind = ? AND json_extract(payload, '$.condition') = ? AND ticket IS NOT NULL`,
    ).all(HEALING_KIND, CAP_CONDITION) as Array<{ ticket: string }>;
    const capped: CappedTicket[] = [];
    for (const { ticket } of rows) {
      const last = lastCap(db, ticket);
      if (last === undefined || capReleasedSince(db, ticket, last.ts)) continue;
      const capKey = `${ticket}:${last.ts}`;
      if (closedCaps.has(capKey)) continue;
      const found = await readOne(ticket, capKey);
      if (found !== undefined) capped.push(found);
    }
    return capped;
  };
}

function waitsOnCapLabel(blocker: Record<string, unknown> | undefined): boolean {
  const resolution = blocker?.['resolution'];
  const condition = isRecord(resolution) ? resolution['condition'] : undefined;
  return isRecord(condition) && condition['kind'] === 'hold_cleared' && condition['label'] === CAP_LABEL;
}

export async function releaseCap(workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>, ticket: string): Promise<string> {
  const state = await workbench.getTicketState(ticket);
  if (state.ticket.labelsUnreadable === true) throw new Error('left alone: its labels are unreadable');
  const labels = state.ticket.labels.filter((label) => label !== CAP_LABEL);
  await workbench.updateTicket(ticket, state.ticket.version, { labels });
  return waitsOnCapLabel(state.rawBlocker)
    ? 'removed the cap label; the ticket returns to Ready at its next weekly check'
    : "removed the cap label; the ticket's own blocker stays";
}

function exitedRecently(db: DatabaseSync, sinceIso: string): boolean {
  return db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ts >= ? AND json_extract(payload, '$.fix') = 'exit_for_restart' AND json_extract(payload, '$.ok') = 1 LIMIT 1`,
  ).get(HEALING_KIND, sinceIso) !== undefined;
}

async function capAlreadyBlocked(workbench: Pick<WorkbenchClient, 'updateTicket'>, state: TicketState, fingerprint: string, onCapped: (fingerprint: string) => void): Promise<string> {
  if (state.ticket.labelsUnreadable === true) return 'left alone: the ticket is blocked and its labels are unreadable';
  const labels = state.ticket.labels.includes(CAP_LABEL) ? state.ticket.labels : [...state.ticket.labels, CAP_LABEL];
  await workbench.updateTicket(state.ticket.id, state.ticket.version, { labels });
  onCapped(fingerprint);
  return 'added the cap label to the blocked ticket; its blocker is kept';
}

export async function blockRepeatedTicket(workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>, ticket: string, reason: string, nowMs: number, onCapped: (fingerprint: string) => void): Promise<string> {
  const state = await workbench.getTicketState(ticket);
  if (isFinalStatus(state.ticket.status)) return `left alone: the ticket is ${state.ticket.status}`;
  const cause = `Bullpen's self-check stopped retrying: ${reason}`;
  const fingerprint = capFingerprint(state.ticket);
  if (state.ticket.status === 'blocked') return capAlreadyBlocked(workbench, state, fingerprint, onCapped);
  if (needsKevinFirst(state)) return 'left alone: the ticket waits for an answer from Kevin';
  const lifted = offKevinListField(endedWait(FIXED_TEXT, state, CAP_ENDED_WAIT));
  if (state.ticket.labelsUnreadable === true) {
    const blocker = staysStoppedBlocker(cause, new Date(nowMs), KEVIN_ACTION, 'resource');
    await workbench.updateTicket(ticket, state.ticket.version, { status: 'blocked', blocker, ...lifted });
    return 'marked the ticket blocked with the cause; its labels were unreadable, so it stays blocked for Leon';
  }
  const labels = state.ticket.labels.includes(CAP_LABEL) ? state.ticket.labels : [...state.ticket.labels, CAP_LABEL];
  const blocker = {
    cause: 'resource',
    reason: cause,
    check_after: Math.floor(nowMs / 1000) + CAP_CHECK_SECONDS,
    resolution: {
      owner: 'agent',
      action: "Waits until the ticket's description or acceptance is edited, which removes the cap label",
      condition: { kind: 'hold_cleared', label: CAP_LABEL },
    },
  };
  await workbench.updateTicket(ticket, state.ticket.version, { status: 'blocked', labels, blocker, ...lifted });
  onCapped(fingerprint);
  return `marked the ticket blocked with the cause (it was ${state.ticket.status})`;
}
