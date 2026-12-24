import type { DatabaseSync } from 'node:sqlite';
import { pruneTranscripts } from '../audit/transcripts.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { AppConfig } from '../config.js';
import type { NewEvent } from '../store/events.js';
import {
  diskCondition, healedRecently, leftoversCondition, loopStalledCondition, memoryCondition, repeatFailureCondition, stalledRunCondition, unreachableCondition,
} from './conditions.js';
import type { HealingGuard, HealingSupervisor, MemoryUsage, DiskUsage, ServiceProbe, WatchedLoop } from './conditions.js';
import { Healer, HEALING_KIND } from './healer.js';
import type { Condition, ConditionId } from './healer.js';

/**
 * BULLPEN-73: the self-check's thresholds. Chosen so healthy work is never touched: a long test run uses CPU, and a
 * self-deploy (its tests, then up to 15 min of reviewer and up to 15 min of Keg wait, both nearly silent) fits well
 * inside the 45 min quiet window, whose start then holds the tests' CPU; and BULLPEN-70's limits (45 min per command, the
 * memory cap) and the 2 h run limit still apply on their own. docs/OPERATIONS.md lists them.
 */
export const HEALING_THRESHOLDS = {
  memoryPercent: 90,
  memoryRecoverPercent: 80,
  memorySustainChecks: 3,
  memoryCooldownMs: 2 * 60_000,
  stallQuietMs: 45 * 60_000,
  /** 1 s of CPU in 45 min. */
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
  /** The process exits for a stalled loop at most once per hour (persisted in events, so a restart cannot loop). */
  loopExitWindowMs: 60 * 60_000,
  repeatFailures: 3,
  repeatWindowMs: 7 * 24 * 60 * 60_000,
  /** "Retry once": a ticket the self-check returned to Ready within this window is blocked the next time. */
  retryWindowMs: 24 * 60 * 60_000,
} as const;

const GITHUB_PROBE_URL = 'https://github.com/';
/**
 * A capped ticket waits on Workbench's `hold_cleared` condition: the label stays on it until the failure's fingerprint
 * changes (Bullpen removes it then, allowing exactly one new attempt). The check comes weekly, so a capped ticket
 * whose fingerprint did not change stays parked (Workbench re-blocks it while the condition is unmet).
 */
export const CAP_LABEL = 'bullpen-capped';
const CAP_CHECK_SECONDS = 7 * 24 * 60 * 60;
const CLOSED_STATUSES = new Set(['done', 'cancelled']);

export interface HealingBuildDeps {
  config: AppConfig;
  db: DatabaseSync;
  record: (event: NewEvent) => void;
  notify: (text: string, ref: string) => Promise<void>;
  supervisor: HealingSupervisor;
  guard: HealingGuard;
  workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>;
  memoryUsage: () => Promise<MemoryUsage | undefined>;
  diskUsage: () => Promise<DiskUsage | undefined>;
  /** Telegram polling and the scheduler loop. */
  loops: WatchedLoop[];
  /** Clean shutdown and exit (only used when BULLPEN_HEALING_EXIT_ON_STALL=1). */
  exit: () => void;
  transcriptsDir: string;
  startedAt: number;
  now: () => number;
  /** True when the URL answers below 500 (probes.ts httpReachable): no credentials are sent. */
  reachable: (url: string) => Promise<boolean>;
}

/** Undefined when healing is off (BULLPEN_HEALING=off, or no healing settings). */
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
        // The transcripts' own retention (age and total size) and leftover work dirs; nothing else is deleted.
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
    repeatFailureCondition({
      db: deps.db,
      // Runs that ended before the self-check was running (older history, tickets Kevin already looked at) never count.
      since: deps.startedAt,
      now: deps.now,
      failures: t.repeatFailures,
      windowMs: t.repeatWindowMs,
      activeTickets: () => new Set(deps.supervisor.runActivity().map((run) => run.ticket)),
      block: (_project, ticket, reason) => blockRepeatedTicket(deps.workbench, ticket, reason),
    }),
  ];
  const disabled = new Set<ConditionId>(settings.disabled);
  return new Healer({ conditions: all.filter((condition) => !disabled.has(condition.id)), record: deps.record, notify: deps.notify, now: deps.now });
}

/** Bullpen exited for a stalled loop since `sinceIso` (the healing fix event is written before the exit). */
function exitedRecently(db: DatabaseSync, sinceIso: string): boolean {
  return db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ts >= ? AND json_extract(payload, '$.fix') = 'exit_for_restart' AND json_extract(payload, '$.ok') = 1 LIMIT 1`,
  ).get(HEALING_KIND, sinceIso) !== undefined;
}

/**
 * Marks a repeatedly failing ticket blocked with the cause. A closed ticket, and one already blocked (its blocker, for
 * example a question for Kevin or an approval wait, is kept as it is), is left alone; nothing is ever moved to Ready.
 * Workbench's version check makes a concurrent change win (the write then fails and healing alerts Kevin).
 */
export async function blockRepeatedTicket(workbench: Pick<WorkbenchClient, 'getTicketState' | 'updateTicket'>, ticket: string, reason: string, nowMs: number = Date.now()): Promise<string> {
  const state = await workbench.getTicketState(ticket);
  if (CLOSED_STATUSES.has(state.ticket.status) || state.ticket.status === 'blocked') return `left alone: the ticket is ${state.ticket.status}`;
  const labels = state.ticket.labels.includes(CAP_LABEL) ? state.ticket.labels : [...state.ticket.labels, CAP_LABEL];
  const blocker = {
    cause: 'resource',
    reason: `Bullpen's self-check stopped retrying: ${reason}`,
    check_after: Math.floor(nowMs / 1000) + CAP_CHECK_SECONDS,
    resolution: {
      owner: 'agent',
      action: 'Waits until the failure changes: a new commit or an edit to the ticket removes the cap label',
      condition: { kind: 'hold_cleared', label: CAP_LABEL },
    },
  };
  await workbench.updateTicket(ticket, state.ticket.version, { status: 'blocked', labels, blocker });
  return `marked the ticket blocked with the cause (it was ${state.ticket.status})`;
}
