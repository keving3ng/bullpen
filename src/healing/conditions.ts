import type { DatabaseSync } from 'node:sqlite';
import type { RunActivity } from '../coordinator/supervisor.js';
import type { RunProgress } from '../coordinator/resource-guard.js';
import { capReleasedSince, lastCap } from './cap.js';
import { HEALING_KIND } from './healer.js';
import type { Condition, Finding, Fix, FixResult } from './healer.js';

/**
 * BULLPEN-73: the self-check's conditions (src/healing/healer.ts runs them). Each takes narrow dependencies so tests
 * can simulate the failure; app.ts wires the real ones (src/healing/probes.ts, the supervisor, the resource guard).
 * Only coordinator-owned processes (through the resource guard) and Bullpen-created files (run work dirs, transcripts)
 * are ever touched, and unpushed commits are saved on a branch before any work dir is removed (supervisor).
 */

const MINUTE_MS = 60_000;
const MIB = 1024 * 1024;
const CLOCK_TICKS_PER_SECOND = 100;

function mib(bytes: number): number {
  return Math.round(bytes / MIB);
}

function percent(used: number, total: number): number {
  return Math.round((used / total) * 100);
}

function minutes(ms: number): number {
  return Math.round(ms / MINUTE_MS);
}

/** The supervisor's side of the run fixes. */
export interface HealingSupervisor {
  runActivity(): RunActivity[];
  restartAttempt(runId: string, reason: string): boolean;
  endForHealing(runId: string, reason: string, requeue: boolean): boolean;
  leftoverWorkDirs(): Array<{ project: string; ticket: string; workDir: string }>;
  cleanupLeftoverWorkDirs(): Promise<string[]>;
}

/** The resource guard's side: /proc reads and stops of coordinator-uid processes only. */
export interface HealingGuard {
  runProgress(): Promise<Map<string, RunProgress>>;
  stopLargestCommand(why: string): Promise<{ runId: string | undefined; pid: number; rssMiB: number } | undefined>;
  stopRunCommands(runId: string, why: string): Promise<number>;
  leftoverProcesses(minAgeMs: number): Promise<Array<{ pid: number; comm: string; ageMs: number; processes: number }>>;
  stopLeftovers(minAgeMs: number, why: string): Promise<number>;
}

/**
 * Did the self-check already return this ticket to Ready (or restart it) for this condition recently? Then the next
 * time it is blocked with the cause instead of retried ("retry once").
 */
export function healedRecently(db: DatabaseSync, ticket: string, condition: string, sinceIso: string): boolean {
  const row = db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.condition') = ?
       AND json_extract(payload, '$.action') = 'fix' AND json_extract(payload, '$.retried') = 1 LIMIT 1`,
  ).get(HEALING_KIND, ticket, sinceIso, condition);
  return row !== undefined;
}

// ---- 1. Container memory high for several minutes ---------------------------------------------------------

export interface MemoryUsage {
  /** Memory in use that cannot simply be dropped (cgroup memory.current minus inactive file cache). */
  usedBytes: number;
  limitBytes: number;
}

export interface MemoryConditionDeps {
  /** Undefined: no container limit to compare against (local dev); the condition is then never detected. */
  usage(): Promise<MemoryUsage | undefined>;
  guard: Pick<HealingGuard, 'stopLargestCommand' | 'runProgress'>;
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'endForHealing'>;
  /** The ticket was already returned to Ready for memory recently: block it instead. */
  retriedBefore(ticket: string): boolean;
  thresholdPercent: number;
  /** Once detected, memory has recovered (and the hold lifts) only below this, so the hold does not flap. */
  recoverPercent: number;
  /** Consecutive one-minute checks over the threshold before acting. */
  sustainChecks: number;
  cooldownMs: number;
}

/**
 * The 2026-12-06 case. First fix: stop the largest coordinator-owned command (the guard's SIGTERM, then SIGKILL).
 * Second: stop the run that owned it (else the run with the most memory), return its ticket to Ready (blocked with
 * the cause if memory already sent it back once), and hold dispatch until memory recovers.
 */
export function memoryCondition(deps: MemoryConditionDeps): Condition {
  let lastOwner: string | undefined;
  let high = false;
  const why = (usage: string): string => `the container's memory stayed high (${usage}); Bullpen's self-check stopped the command using the most memory`;
  let lastUsage = '';
  const stopCommand: Fix = {
    name: 'stop_largest_command',
    async apply() {
      const stopped = await deps.guard.stopLargestCommand(why(lastUsage));
      if (stopped === undefined) return { ok: false, detail: 'no coordinator command to stop' };
      lastOwner = stopped.runId;
      return { ok: true, detail: `stopped the largest coordinator command (pid ${stopped.pid}, ${stopped.rssMiB} MiB)` };
    },
  };
  const stopRun: Fix = {
    name: 'stop_run',
    async apply(): Promise<FixResult> {
      const active = deps.supervisor.runActivity().filter((run) => !run.ending);
      let target = active.find((run) => run.runId === lastOwner);
      if (target === undefined) {
        const progress = await deps.guard.runProgress();
        target = active.reduce<RunActivity | undefined>((best, run) => {
          const rss = progress.get(run.runId)?.rssBytes ?? 0;
          return best === undefined || rss > (progress.get(best.runId)?.rssBytes ?? 0) ? run : best;
        }, undefined);
      }
      if (target === undefined) return { ok: true, hold: true, detail: 'no run to stop; dispatch held until memory recovers' };
      const block = deps.retriedBefore(target.ticket);
      const reason = `container memory stayed high (${lastUsage}) after its largest command was stopped`;
      if (!deps.supervisor.endForHealing(target.runId, block ? `${reason}, again after a retry` : reason, !block)) {
        return { ok: true, hold: true, detail: 'the run was already ending; dispatch held until memory recovers' };
      }
      return {
        ok: true,
        hold: true,
        stoppedRun: { project: target.project, ticket: target.ticket },
        detail: block
          ? 'stopped the run and blocked the ticket (memory sent it back once already); dispatch held until memory recovers'
          : 'stopped the run and returned the ticket to Ready; dispatch held until memory recovers',
        ...(block ? {} : { retried: true }),
      };
    },
  };
  return {
    id: 'memory',
    sustain: deps.sustainChecks,
    cooldownMs: deps.cooldownMs,
    fixes: [stopCommand, stopRun],
    giveUpAdvice: 'Dispatch stays held until memory recovers; check what else holds memory in the container.',
    async detect() {
      const usage = await deps.usage();
      if (usage === undefined || usage.limitBytes <= 0) return [];
      const pct = percent(usage.usedBytes, usage.limitBytes);
      high = pct >= deps.thresholdPercent || (high && pct >= deps.recoverPercent);
      if (!high) return [];
      lastUsage = `${pct}% of ${mib(usage.limitBytes)} MiB`;
      return [{ key: 'container', summary: `container memory at ${lastUsage} (threshold ${deps.thresholdPercent}%)` }];
    },
    forget() {
      lastOwner = undefined;
      high = false;
    },
  };
}

// ---- 2. Run with no output and no progress --------------------------------------------------------------

export interface StalledRunConditionDeps {
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'restartAttempt' | 'endForHealing'>;
  guard: Pick<HealingGuard, 'runProgress' | 'stopRunCommands'>;
  now: () => number;
  /** No coordinator output for this long... */
  quietMs: number;
  /** ...and less than this much command CPU over that same window. */
  minCpuTicks: number;
  cooldownMs: number;
}

interface CpuSample {
  at: number;
  cpuTicks: number;
}

/**
 * Stalled: no coordinator stream line for `quietMs` AND its commands used less than `minCpuTicks` of CPU over that
 * window (measured by the self-check's own samples, so a fresh start or a restart needs a full window first). A long
 * test run uses CPU; a deploy wait (at most 15 min) is shorter than the window. First fix: stop the run's current
 * commands. Second: restart the coordinator once in the same worktree; a run that stalls again after its restart is
 * ended and its ticket blocked with the cause (no more retries).
 */
export function stalledRunCondition(deps: StalledRunConditionDeps): Condition {
  const samples = new Map<string, CpuSample[]>();
  const activity = new Map<string, RunActivity>();
  const stopCommands: Fix = {
    name: 'stop_commands',
    async apply(finding) {
      const stopped = await deps.guard.stopRunCommands(finding.key, `the run showed no output and no progress for ${minutes(deps.quietMs)} min; Bullpen's self-check stopped its current command`);
      if (stopped === 0) return { ok: false, detail: 'the run had no command to stop' };
      return { ok: true, detail: `stopped ${stopped} command(s) of the run` };
    },
  };
  const restartOrBlock: Fix = {
    name: 'restart_or_block',
    async apply(finding): Promise<FixResult> {
      const run = activity.get(finding.key);
      if (run === undefined) return { ok: false, detail: 'the run is gone' };
      const stoppedRun = { project: run.project, ticket: run.ticket };
      if (!run.restarted && deps.supervisor.restartAttempt(run.runId, finding.summary)) {
        samples.delete(run.runId);
        return { ok: true, stoppedRun, detail: 'restarted the coordinator in the same worktree (its one retry)', retried: true };
      }
      if (deps.supervisor.endForHealing(run.runId, `stalled again after its one restart: ${finding.summary}`, false)) {
        return { ok: true, stoppedRun, detail: 'ended the run and blocked the ticket: it stalled again after its one restart' };
      }
      return { ok: false, detail: 'the run was already ending' };
    },
  };
  return {
    id: 'stalled_run',
    cooldownMs: deps.cooldownMs,
    fixes: [stopCommands, restartOrBlock],
    giveUpAdvice: 'The run is still quiet after its commands were stopped and it was restarted or ended; check it, or stop it with Leon.',
    async detect() {
      const now = deps.now();
      const runs = deps.supervisor.runActivity().filter((run) => !run.ending);
      activity.clear();
      for (const run of runs) activity.set(run.runId, run);
      for (const runId of samples.keys()) if (!activity.has(runId)) samples.delete(runId);
      if (runs.length === 0) return [];
      const progress = await deps.guard.runProgress();
      const findings: Finding[] = [];
      for (const run of runs) {
        const current = progress.get(run.runId);
        // No live coordinator process (setup, between attempts): not this condition's business (the 2 h limit holds).
        if (current === undefined) {
          samples.delete(run.runId);
          continue;
        }
        const list = samples.get(run.runId) ?? [];
        list.push({ at: now, cpuTicks: current.cpuTicks });
        while (list.length > 1 && (list[1]?.at ?? now) <= now - deps.quietMs) list.shift();
        samples.set(run.runId, list);
        const oldest = list[0];
        const quietFor = now - run.lastOutputAtMs;
        if (oldest === undefined || quietFor < deps.quietMs || now - oldest.at < deps.quietMs) continue;
        const cpu = current.cpuTicks - oldest.cpuTicks;
        if (cpu >= deps.minCpuTicks) continue;
        findings.push({
          key: run.runId,
          project: run.project,
          ticket: run.ticket,
          summary: `${run.project} ${run.ticket}: no output for ${minutes(quietFor)} min and ${(cpu / CLOCK_TICKS_PER_SECOND).toFixed(1)} s of command CPU in the last ${minutes(deps.quietMs)} min`,
        });
      }
      return findings;
    },
  };
}

// ---- 3. Leftover processes or worktrees from ended runs -------------------------------------------------

export interface LeftoversConditionDeps {
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'leftoverWorkDirs' | 'cleanupLeftoverWorkDirs'>;
  guard: Pick<HealingGuard, 'leftoverProcesses' | 'stopLeftovers'>;
  /** A coordinator-uid process younger than this is never a leftover (Bullpen's own short git and kill commands). */
  minProcessAgeMs: number;
  cooldownMs: number;
}

/**
 * Leftover coordinator-uid processes are looked for only while no run is active: coordinators share a uid, so with a
 * run active Bullpen cannot tell a leftover from that run's own background process. Leftover work dirs are those no
 * active, running or awaiting-deploy run uses. Seen on two checks in a row, then cleaned up (unpushed commits saved
 * first); if they are still there after that, Kevin is alerted.
 */
export function leftoversCondition(deps: LeftoversConditionDeps): Condition {
  return {
    id: 'leftovers',
    sustain: 2,
    cooldownMs: deps.cooldownMs,
    fixes: [{
      name: 'clean_up',
      async apply() {
        const idle = deps.supervisor.runActivity().length === 0;
        const stopped = idle ? await deps.guard.stopLeftovers(deps.minProcessAgeMs, 'left over from an ended Bullpen run; Bullpen\'s self-check stopped it') : 0;
        const removed = await deps.supervisor.cleanupLeftoverWorkDirs();
        return { ok: stopped > 0 || removed.length > 0, detail: `stopped ${stopped} leftover process group(s), removed ${removed.length} leftover work dir(s)` };
      },
    }],
    giveUpAdvice: 'Check the leftover processes or work dirs named in the healing events (a work dir whose unpushed commits could not be saved is kept on purpose).',
    async detect() {
      const idle = deps.supervisor.runActivity().length === 0;
      const processes = idle ? await deps.guard.leftoverProcesses(deps.minProcessAgeMs) : [];
      const dirs = deps.supervisor.leftoverWorkDirs();
      if (processes.length === 0 && dirs.length === 0) return [];
      const named = [...processes.map((proc) => `${proc.comm}(${proc.pid})`), ...dirs.map((dir) => `${dir.project}--${dir.ticket}`)].slice(0, 5).join(', ');
      return [{ key: 'leftovers', summary: `${processes.length} leftover process group(s) and ${dirs.length} leftover work dir(s): ${named}` }];
    },
  };
}

// ---- 4. Data disk nearly full ---------------------------------------------------------------------------

export interface DiskUsage {
  usedBytes: number;
  totalBytes: number;
}

export interface DiskConditionDeps {
  usage(): Promise<DiskUsage | undefined>;
  /** Prunes under the existing retention rules (transcripts, leftover work dirs); returns what it did. */
  prune(): Promise<string>;
  thresholdPercent: number;
  /** Once detected, the disk has room again (and a hold lifts) only below this. */
  recoverPercent: number;
  cooldownMs: number;
}

/** First fix: prune under the existing retention rules. If the disk is still nearly full: hold dispatch, alert Kevin. */
export function diskCondition(deps: DiskConditionDeps): Condition {
  let full = false;
  return {
    id: 'disk',
    cooldownMs: deps.cooldownMs,
    holdOnGiveUp: true,
    fixes: [{
      name: 'prune',
      async apply() {
        return { ok: true, detail: await deps.prune() };
      },
    }],
    giveUpAdvice: 'Dispatch is held until the data disk has room again; free space on the volume.',
    forget() {
      full = false;
    },
    async detect() {
      const usage = await deps.usage();
      if (usage === undefined || usage.totalBytes <= 0) return [];
      const pct = percent(usage.usedBytes, usage.totalBytes);
      full = pct >= deps.thresholdPercent || (full && pct >= deps.recoverPercent);
      if (!full) return [];
      return [{ key: 'data', summary: `data disk at ${pct}% of ${mib(usage.totalBytes)} MiB (threshold ${deps.thresholdPercent}%)` }];
    },
  };
}

// ---- 5. Workbench, Keg or GitHub unreachable ------------------------------------------------------------

export interface ServiceProbe {
  name: string;
  /** True when the service answered (any HTTP status below 500). Must settle (bounded by the caller's timeout). */
  reachable(): Promise<boolean>;
}

export interface UnreachableConditionDeps {
  services: ServiceProbe[];
  now: () => number;
  /** Failed probes in a row before the service counts as unreachable. */
  failuresToDetect: number;
  /** Probe backoff while a service is down: doubles from one check up to this. */
  maxBackoffMs: number;
  /** How long dispatch is held (and probes retried) before Kevin is alerted. */
  alertAfterMs: number;
}

interface ProbeState {
  failures: number;
  delayMs: number;
  nextAt: number;
}

/**
 * Back off and retry; hold dispatch while a service is unreachable. Kevin is alerted once when it stays down past
 * `alertAfterMs`, and once more when it recovers.
 */
export function unreachableCondition(deps: UnreachableConditionDeps): Condition {
  const states = new Map<string, ProbeState>();
  return {
    id: 'unreachable',
    cooldownMs: deps.alertAfterMs,
    alertOnRecovery: true,
    fixes: [{
      name: 'hold_and_retry',
      async apply() {
        return { ok: true, hold: true, detail: 'dispatch held; retrying with backoff' };
      },
    }],
    giveUpAdvice: 'Dispatch stays held while it is unreachable; Bullpen keeps retrying and tells you when it is back.',
    async detect() {
      const now = deps.now();
      const due = deps.services.filter((service) => now >= (states.get(service.name)?.nextAt ?? 0));
      const results = await Promise.all(due.map(async (service) => ({ service, ok: await service.reachable().catch(() => false) })));
      for (const { service, ok } of results) {
        const state = states.get(service.name) ?? { failures: 0, delayMs: 0, nextAt: 0 };
        if (ok) {
          states.set(service.name, { failures: 0, delayMs: 0, nextAt: 0 });
          continue;
        }
        state.failures += 1;
        state.delayMs = state.delayMs === 0 ? MINUTE_MS : Math.min(state.delayMs * 2, deps.maxBackoffMs);
        state.nextAt = now + state.delayMs;
        states.set(service.name, state);
      }
      const findings: Finding[] = [];
      for (const service of deps.services) {
        const state = states.get(service.name);
        if (state === undefined || state.failures < deps.failuresToDetect) continue;
        findings.push({ key: service.name, summary: `${service.name} unreachable (${state.failures} failed probes in a row)` });
      }
      return findings;
    },
  };
}

// ---- 6. Telegram polling or scheduler loop stalled -------------------------------------------------------

export interface WatchedLoop {
  name: string;
  /** Epoch ms of the loop's last sign of life (Telegram's last good poll, the scheduler's last tick). */
  lastOkAt(): number | undefined;
  /** BULLPEN-215: why the loop's last try failed (e.g. "getUpdates failed: TypeError"), named in Kevin's alert. */
  lastFailure?(): string | undefined;
  /** Aborts the loop and starts a fresh one. */
  restart(): void;
}

export interface LoopConditionDeps {
  loops: WatchedLoop[];
  now: () => number;
  /** When this process started: a loop that has not reported yet is measured from here. */
  startedAt: number;
  maxAgeMs: number;
  cooldownMs: number;
  /**
   * Shuts Bullpen down cleanly and exits so the container restarts. Only set once the container's restart policy is
   * confirmed (BULLPEN_HEALING_EXIT_ON_STALL=1); otherwise healing gives up with an alert after the restart.
   */
  exit?: () => void;
  /** Bullpen already exited for a stalled loop recently (persisted, so a restart cannot loop). */
  exitedRecently?: () => boolean;
}

export function loopStalledCondition(deps: LoopConditionDeps): Condition {
  const byName = new Map(deps.loops.map((loop) => [loop.name, loop]));
  const fixes: Fix[] = [{
    name: 'restart_loop',
    async apply(finding) {
      const loop = byName.get(finding.key);
      if (loop === undefined) return { ok: false, detail: 'unknown loop' };
      loop.restart();
      return { ok: true, detail: `restarted the ${loop.name} loop` };
    },
  }];
  const exit = deps.exit;
  if (exit !== undefined) {
    fixes.push({
      name: 'exit_for_restart',
      async apply() {
        if (deps.exitedRecently?.() === true) return { ok: false, detail: 'Bullpen already exited for a stalled loop within the hour; not again' };
        exit();
        return { ok: true, detail: 'shutting down cleanly so the container restarts' };
      },
    });
  }
  return {
    id: 'loop_stalled',
    cooldownMs: deps.cooldownMs,
    fixes,
    giveUpAdvice: exit === undefined
      ? 'Restart the Bullpen container (exit-on-stall is off until its restart policy is confirmed).'
      : 'Check the Bullpen container: restarting the loop and the process did not help.',
    async detect() {
      const now = deps.now();
      const findings: Finding[] = [];
      for (const loop of deps.loops) {
        const age = now - (loop.lastOkAt() ?? deps.startedAt);
        if (age < deps.maxAgeMs) continue;
        const failure = loop.lastFailure?.();
        findings.push({ key: loop.name, summary: `${loop.name} loop silent for ${minutes(age)} min${failure === undefined ? '' : ` (${failure})`}` });
      }
      return findings;
    },
  };
}

// ---- 7. Same ticket keeps failing the same way ------------------------------------------------------------

export interface RepeatFailureConditionDeps {
  db: DatabaseSync;
  now: () => number;
  /** Failed runs in a row, with the same failure, before retries stop. */
  failures: number;
  windowMs: number;
  /** Epoch ms: runs that ended before this (before the self-check started) never count. */
  since: number;
  /** Tickets with an active run are left alone. */
  activeTickets(): Set<string>;
  /** Marks the ticket blocked in Workbench with the cause (never moves it to Ready). Returns what it did. */
  block(project: string, ticket: string, reason: string): Promise<string>;
}

/** Run outcomes that count as a failure (Kevin's or Leon's stop, a lost claim, a usage pause or a restart do not). */
const FAILURE_OUTCOMES = ['blocked', 'setup_failed', 'timed_out', 'requeued', 'healing_blocked'];

interface EndedRun {
  id: string;
  project: string;
  ticket: string;
  outcome: string;
  ended_at: string;
}

/** The failure's shape: outcome plus its reason with numbers, hashes and ids blurred, so retries compare equal. */
export function failureSignature(outcome: string, reason: string | undefined): string {
  const text = (reason ?? '').toLowerCase().replace(/[0-9a-f]{7,}/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 160);
  return text === '' ? outcome : `${outcome}: ${text}`;
}

/**
 * The last `failures` ended runs of a ticket (within the window, since the self-check last blocked it) all failed
 * with the same signature: retrying again would fail the same way, so the ticket is marked blocked with the cause.
 */
export function repeatFailureCondition(deps: RepeatFailureConditionDeps): Condition {
  const reasonOf = (runId: string): string | undefined => {
    const row = deps.db.prepare("SELECT payload FROM events WHERE kind IN ('blocked', 'error') AND json_extract(payload, '$.runId') = ? ORDER BY id DESC LIMIT 1").get(runId);
    if (row === undefined) return undefined;
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    const reason = payload['reason'] ?? payload['message'];
    return typeof reason === 'string' ? reason : undefined;
  };
  const lastBlockAt = (ticket: string): string | undefined => {
    const row = deps.db.prepare(`SELECT ts FROM events WHERE kind = ? AND ticket = ? AND json_extract(payload, '$.condition') = 'repeat_failure' AND json_extract(payload, '$.action') = 'fix' AND json_extract(payload, '$.ok') = 1 ORDER BY id DESC LIMIT 1`).get(HEALING_KIND, ticket);
    return row === undefined ? undefined : String(row['ts']);
  };
  return {
    id: 'repeat_failure',
    cooldownMs: 0,
    fixes: [{
      name: 'block_ticket',
      async apply(finding) {
        if (finding.project === undefined || finding.ticket === undefined) return { ok: false, detail: 'no ticket' };
        return { ok: true, detail: await deps.block(finding.project, finding.ticket, finding.summary) };
      },
    }],
    giveUpAdvice: 'Check the ticket in Workbench: Bullpen could not mark it blocked.',
    async detect() {
      const since = new Date(Math.max(deps.now() - deps.windowMs, deps.since)).toISOString();
      const rows = deps.db.prepare('SELECT id, project, ticket, outcome, ended_at FROM runs WHERE ended_at IS NOT NULL AND ended_at >= ? ORDER BY ended_at DESC').all(since) as unknown as EndedRun[];
      const byTicket = new Map<string, EndedRun[]>();
      for (const row of rows) {
        const list = byTicket.get(row.ticket) ?? [];
        list.push(row);
        byTicket.set(row.ticket, list);
      }
      const active = deps.activeTickets();
      const findings: Finding[] = [];
      for (const [ticket, runs] of byTicket) {
        if (active.has(ticket)) continue;
        const blockedAt = lastBlockAt(ticket);
        // A released cap allows exactly one attempt: one failure blocks again, the cap is not reset.
        const need = blockedAt !== undefined && capReleasedSince(deps.db, ticket, blockedAt) ? 1 : deps.failures;
        const recent = runs.filter((run) => blockedAt === undefined || run.ended_at > blockedAt).slice(0, need);
        if (recent.length < need || !recent.every((run) => FAILURE_OUTCOMES.includes(run.outcome))) continue;
        const signatures = new Set(recent.map((run) => failureSignature(run.outcome, reasonOf(run.id))));
        if (signatures.size !== 1) continue;
        const [signature] = [...signatures];
        const project = recent[0]?.project;
        if (project === undefined) continue;
        findings.push({ key: ticket, project, ticket, summary: `${ticket} failed ${recent.length} times in a row the same way (${signature ?? ''})` });
      }
      return findings;
    },
  };
}

export interface CappedTicket {
  project: string;
  ticket: string;
  /** The fingerprint of the ticket's text now (cap.ts capFingerprint). */
  fingerprint: string;
}

export interface CapReleaseConditionDeps {
  db: DatabaseSync;
  /** Capped tickets still blocked with the cap label, read from Workbench now. */
  cappedTickets(): Promise<CappedTicket[]>;
  /** Removes the cap label: the ticket's text changed, so it gets one new attempt. Returns the detail for the event. */
  release(ticket: string): Promise<string>;
}

/**
 * A capped ticket whose text changed since it was capped gets one new attempt: the cap label is removed (Workbench's
 * hold_cleared condition is then met, and the ticket returns to Ready at its next check). Released once per cap.
 */
export function capReleaseCondition(deps: CapReleaseConditionDeps): Condition {
  return {
    id: 'cap_release',
    cooldownMs: 0,
    fixes: [{
      name: 'release_cap',
      async apply(finding) {
        if (finding.ticket === undefined) return { ok: false, detail: 'no ticket' };
        return { ok: true, detail: await deps.release(finding.ticket) };
      },
    }],
    giveUpAdvice: 'Check the capped ticket in Workbench: Bullpen could not remove its cap label.',
    async detect() {
      const findings: Finding[] = [];
      for (const capped of await deps.cappedTickets()) {
        const last = lastCap(deps.db, capped.ticket);
        if (last === undefined || last.fingerprint === capped.fingerprint) continue;
        if (capReleasedSince(deps.db, capped.ticket, last.ts)) continue;
        findings.push({ key: capped.ticket, summary: `${capped.ticket}: its text changed since it was capped`, project: capped.project, ticket: capped.ticket });
      }
      return findings;
    },
  };
}
