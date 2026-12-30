import type { DatabaseSync } from 'node:sqlite';
import type { RunActivity } from '../coordinator/supervisor.js';
import type { RunProgress } from '../coordinator/resource-guard.js';
import { capReleasedSince, lastCap } from './cap.js';
import { HEALING_KIND } from './healer.js';
import type { Condition, Finding, Fix, FixResult } from './healer.js';
import { isReleaseWaitEvent } from '../coordinator/finalize.js';

const MINUTE_MS = 60_000;
const SHARED_OUTAGE_MS = 5 * MINUTE_MS;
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

export interface HealingSupervisor {
  runActivity(): RunActivity[];
  restartAttempt(runId: string, reason: string): boolean;
  endForHealing(runId: string, reason: string, requeue: boolean): boolean;
  leftoverWorkDirs(): Array<{ project: string; ticket: string; workDir: string }>;
  cleanupLeftoverWorkDirs(): Promise<string[]>;
}

export interface HealingGuard {
  runProgress(): Promise<Map<string, RunProgress>>;
  stopLargestCommand(why: string): Promise<{ runId: string | undefined; pid: number; rssMiB: number } | undefined>;
  stopRunCommands(runId: string, why: string): Promise<number>;
  leftoverProcesses(minAgeMs: number): Promise<Array<{ pid: number; comm: string; ageMs: number; processes: number }>>;
  stopLeftovers(minAgeMs: number, why: string): Promise<number>;
}

export function healedRecently(db: DatabaseSync, ticket: string, condition: string, sinceIso: string): boolean {
  const row = db.prepare(
    `SELECT 1 FROM events WHERE kind = ? AND ticket = ? AND ts >= ? AND json_extract(payload, '$.condition') = ?
       AND json_extract(payload, '$.action') = 'fix' AND json_extract(payload, '$.retried') = 1 LIMIT 1`,
  ).get(HEALING_KIND, ticket, sinceIso, condition);
  return row !== undefined;
}

export interface MemoryUsage {
  usedBytes: number;
  limitBytes: number;
}

export interface MemoryConditionDeps {
  usage(): Promise<MemoryUsage | undefined>;
  guard: Pick<HealingGuard, 'stopLargestCommand' | 'runProgress'>;
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'endForHealing'>;
  retriedBefore(ticket: string): boolean;
  thresholdPercent: number;
  recoverPercent: number;
  sustainChecks: number;
  cooldownMs: number;
}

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

export interface StalledRunConditionDeps {
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'restartAttempt' | 'endForHealing'>;
  guard: Pick<HealingGuard, 'runProgress' | 'stopRunCommands'>;
  now: () => number;
  quietMs: number;
  awaitingTurn?: (runId: string) => boolean;
  minCpuTicks: number;
  cooldownMs: number;
}

interface CpuSample {
  at: number;
  cpuTicks: number;
}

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
        if (current === undefined || deps.awaitingTurn?.(run.runId) === true) {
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

export interface LeftoversConditionDeps {
  supervisor: Pick<HealingSupervisor, 'runActivity' | 'leftoverWorkDirs' | 'cleanupLeftoverWorkDirs'>;
  guard: Pick<HealingGuard, 'leftoverProcesses' | 'stopLeftovers'>;
  minProcessAgeMs: number;
  cooldownMs: number;
}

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

export interface DiskUsage {
  usedBytes: number;
  totalBytes: number;
}

export interface DiskConditionDeps {
  usage(): Promise<DiskUsage | undefined>;
  prune(): Promise<string>;
  thresholdPercent: number;
  recoverPercent: number;
  cooldownMs: number;
}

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

export interface ServiceProbe {
  name: string;
  reachable(): Promise<boolean>;
}

export interface UnreachableConditionDeps {
  services: ServiceProbe[];
  now: () => number;
  failuresToDetect: number;
  maxBackoffMs: number;
  alertAfterMs: number;
}

interface ProbeState {
  failures: number;
  delayMs: number;
  nextAt: number;
}

export function unreachableCondition(deps: UnreachableConditionDeps): Condition {
  const states = new Map<string, ProbeState>();
  return {
    id: 'unreachable',
    cooldownMs: deps.alertAfterMs,
    alertOnRecovery: true,
    sharedAlertMs: SHARED_OUTAGE_MS,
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

export interface WatchedLoop {
  name: string;
  lastOkAt(): number | undefined;
  lastFailure?(): string | undefined;
  restart(): void;
}

export interface LoopConditionDeps {
  loops: WatchedLoop[];
  now: () => number;
  startedAt: number;
  maxAgeMs: number;
  cooldownMs: number;
  exit?: () => void;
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

export interface RepeatFailureConditionDeps {
  db: DatabaseSync;
  now: () => number;
  failures: number;
  windowMs: number;
  since: number;
  activeTickets(): Set<string>;
  block(project: string, ticket: string, reason: string): Promise<string>;
}

const FAILURE_OUTCOMES = ['blocked', 'setup_failed', 'timed_out', 'requeued', 'healing_blocked'];

interface EndedRun {
  id: string;
  project: string;
  ticket: string;
  outcome: string;
  ended_at: string;
}

export function failureSignature(outcome: string, reason: string | undefined): string {
  const text = (reason ?? '').toLowerCase().replace(/[0-9a-f]{7,}/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 160);
  return text === '' ? outcome : `${outcome}: ${text}`;
}

export function repeatFailureCondition(deps: RepeatFailureConditionDeps): Condition {
  const lastPayloadOf = (runId: string): Record<string, unknown> => {
    const row = deps.db.prepare("SELECT payload FROM events WHERE kind IN ('blocked', 'error') AND json_extract(payload, '$.runId') = ? ORDER BY id DESC LIMIT 1").get(runId);
    return row === undefined ? {} : JSON.parse(String(row['payload'])) as Record<string, unknown>;
  };
  const isFailure = (run: EndedRun): boolean => FAILURE_OUTCOMES.includes(run.outcome) && !isReleaseWaitEvent(lastPayloadOf(run.id));
  const reasonOf = (runId: string): string | undefined => {
    const payload = lastPayloadOf(runId);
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
        const need = blockedAt !== undefined && capReleasedSince(deps.db, ticket, blockedAt) ? 1 : deps.failures;
        const recent = runs.filter((run) => blockedAt === undefined || run.ended_at > blockedAt).slice(0, need);
        if (recent.length < need || !recent.every(isFailure)) continue;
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
  fingerprint: string;
}

export interface CapReleaseConditionDeps {
  db: DatabaseSync;
  cappedTickets(): Promise<CappedTicket[]>;
  release(ticket: string): Promise<string>;
}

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
