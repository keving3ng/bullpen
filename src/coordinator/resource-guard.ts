import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { totalmem } from 'node:os';
import type { NewEvent } from '../store/events.js';

/**
 * BULLPEN-70: keeps one coordinator command from starving the whole container (incident 2026-12-06: a
 * `vitest run --root /` held 1.7 GB for 57 min, the container sat at 99% of its limit and Bullpen was in disk wait).
 *
 * Mechanism: the container's cgroup is mounted read-only, so Bullpen cannot give coordinators their own cgroup, and
 * RLIMIT_AS breaks Node/V8 (it reserves far more address space than it uses). Instead Bullpen itself (root) watches /proc
 * every few seconds:
 * - a "command" is one child subtree of a run's `claude` process (each Bash tool call, background ones included, and the
 *   CLI's own helpers such as a search), plus any process of a coordinator uid that left its run's tree (an orphan);
 * - time: any command older than the limit is stopped, whatever it is (a shell, or a process that exec'd in place or
 *   outlived its shell). Coordinators start no MCP servers (`--strict-mcp-config`, attempt.ts), so `claude` has no
 *   long-lived children that this would wrongly stop;
 * - memory: when the resident memory of all coordinator process trees together (the `claude` processes included)
 *   exceeds the cap, the command using the most memory is stopped if it holds at least 256 MiB. The cap is the
 *   container's memory limit minus headroom for Bullpen itself (an explicit setting may only lower it);
 * - stopping: a `[bullpen] ...` line saying why is appended to the command's stderr (written as the command's own
 *   user, so the coordinator sees it in the tool result), then SIGTERM to every process of the subtree and, after a
 *   grace period, SIGKILL to whatever is left (the incident's process survived SIGTERM). The coordinator itself is never
 *   stopped by the guard and can go on;
 * - every stop is a `resource_limit` event (Leon's heartbeat reports it; the weekly self-audit reads events);
 * - defence in depth for spikes between polls: each command root gets oom_score_adj 1000 and each `claude` 500, so the
 *   kernel's OOM killer picks a coordinator command, then a coordinator, before Bullpen (0);
 * - every /proc access runs in a worker thread with its own synchronous reads (createWorkerProcSource), bounded by a
 *   timeout, never on the event loop or in libuv's shared pool; the poll reads status and stat only (no mmap lock) in its
 *   own worker, a stopped command's cmdline (1 s bound) and oom writes in another, so a struggling process can block
 *   neither Bullpen, its SIGTERM, nor the next poll;
 * - processes are identified by pid + start time: a run's `claude` is pinned at first sight, and SIGTERM/SIGKILL go
 *   only to processes re-listed with the same start time, so a reused pid is never signalled.
 * `claude` is spawned directly with the coordinator uid (attempt.ts claudeSpawnOptions, no forking wrapper), so the
 * run's child pid is the `claude` process itself.
 * Bullpen's own git and kill commands as a coordinator user count too (they are short); nothing of those uids is exempt.
 */

export interface ProcEntry {
  pid: number;
  ppid: number;
  uid: number;
  /** The executable's short name from /proc/<pid>/stat (no mmap lock needed). */
  comm: string;
  rssBytes: number;
  /** Start time in clock ticks since boot: with the pid, identifies the process across polls (pid reuse). */
  startTicks: number;
  ageMs: number;
  /** utime + stime in clock ticks (BULLPEN-73: the self-check's progress test). Absent: 0. */
  cpuTicks?: number;
  /** cutime + cstime: CPU of children this process has reaped (a finished command counts in its parent). Absent: 0. */
  childCpuTicks?: number;
}

/**
 * /proc access; replaced in tests. Every method is best effort and never throws for a process that is gone. The real
 * source (createWorkerProcSource) reads in worker threads with bounded calls, never on the event loop or libuv's pool.
 */
export interface ProcSource {
  list(): Promise<ProcEntry[]>;
  /** The command line, NUL separators as spaces; '' when unreadable. */
  cmdline(pid: number): Promise<string>;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  /** Writes only if the process still has this start time (never a reused pid). */
  setOomScoreAdj(pid: number, startTicks: number, value: number): Promise<void>;
}

/** A run's `claude` process, with who it works for. */
export interface GuardRoot {
  pid: number;
  runId: string;
  project: string;
  ticket: string;
  agent: string;
  directive: number;
}

export interface ResourceLimits {
  memoryCapBytes: number;
  commandMaxMs: number;
  /** Where the cap came from, for the `limits` event (e.g. `cgroup`, `host`, `explicit`). */
  memorySource?: string;
}

export interface ResourceGuardDeps {
  proc: ProcSource;
  /** Read at every check: the cap follows the container's limit. */
  limits: () => Promise<ResourceLimits>;
  roots: () => GuardRoot[];
  /**
   * The coordinator uids (coord, guarded): every process of theirs outside the run trees counts as a command too (an
   * orphan, or one of Bullpen's own short coordinator-user commands such as git or kill-all; nothing is exempt).
   */
  coordUids: readonly number[];
  /** Bullpen's own pid: never signalled. */
  selfPid: number;
  /** A command smaller than this is never stopped for memory; default MIN_MEMORY_STOP_BYTES (tests use less). */
  minMemoryStopBytes?: number;
  /** Appends `message` to the process's stderr as the process's own user. Must settle; failures are ignored. */
  notify: (pid: number, uid: number, message: string) => Promise<void>;
  record: (event: NewEvent) => void;
  pollMs?: number;
  killGraceMs?: number;
  /** Longest wait for `notify` before the command is signalled anyway. */
  notifyWaitMs?: number;
}

/** `memory`/`time`: this guard's own limits; `healing`: a stop the self-check asked for (src/healing, BULLPEN-73). */
export type BreachReason = 'memory' | 'time' | 'healing';

/** One run's command CPU as of one /proc pass, for the self-check's stall test (BULLPEN-73). */
export interface RunProgress {
  /** Live commands (child subtrees of the run's `claude`). */
  commands: number;
  /**
   * CPU ticks of every command subtree (their own and their reaped children's) plus what `claude` has reaped from
   * finished commands. `claude`'s own CPU (its idle timers) is not counted.
   */
  cpuTicks: number;
  /** Resident memory of the whole tree, `claude` included. */
  rssBytes: number;
}

/** What one /proc pass sees: every run tree and every command. */
interface Snapshot {
  entries: ProcEntry[];
  roots: GuardRoot[];
  treeRoots: Array<{ entry: ProcEntry; owner: GuardRoot | undefined }>;
  commands: Command[];
  totalRss: number;
}

/** One command: the root of a subtree of a run's `claude` (or an orphan subtree) and every pid in it. */
interface Command {
  root: ProcEntry;
  pids: ProcEntry[];
  rssBytes: number;
  owner: GuardRoot | undefined;
}

interface Pending {
  key: string;
  members: ProcEntry[];
}

export const DEFAULT_POLL_MS = 2_000;
export const DEFAULT_KILL_GRACE_MS = 10_000;
const DEFAULT_NOTIFY_WAIT_MS = 2_000;
/** Longest wait for a stopped command's cmdline (for the event only) before SIGTERM goes out anyway. */
const CMDLINE_WAIT_MS = 1_000;
/** Commands: the OOM killer's first choice. */
const OOM_SCORE_ADJ_COMMAND = 1000;
/** `claude` itself: after its commands, still before Bullpen (0). */
const OOM_SCORE_ADJ_CLAUDE = 500;
/**
 * A command smaller than this is never stopped for memory. If the total is over the cap but no command is this big
 * (the `claude` processes themselves fill it), stopping small commands over and over would not help: one
 * `resource_limit` event with action `none` is recorded instead, until the total is under the cap again.
 */
export const MIN_MEMORY_STOP_BYTES = 256 * 1024 * 1024;
/** BULLPEN-73: the self-check's memory fix never stops a command smaller than this. */
export const HEALING_MIN_STOP_BYTES = 128 * 1024 * 1024;

const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const MAX_COMMAND_CHARS = 300;
const GUARD_ACTOR = 'bullpen';
export const MESSAGE_PREFIX = '[bullpen]';
/** The coordinator CLI's process name (/proc/<pid>/comm). */
const CLAUDE_COMM = 'claude';
const INIT_PID = 1;
export const RESOURCE_LIMIT_KIND = 'resource_limit';

function mib(bytes: number): number {
  return Math.round(bytes / MIB);
}

function minutes(ms: number): number {
  return Math.round((ms / MINUTE_MS) * 10) / 10;
}

function keyOf(entry: ProcEntry): string {
  return `${entry.pid}:${entry.startTicks}`;
}

/** What the coordinator reads in the tool result of the stopped command. */
export function breachMessage(reason: BreachReason, details: { commandRssBytes: number; totalRssBytes: number; limits: ResourceLimits; ageMs: number; why?: string }): string {
  const why = reason === 'healing'
    ? details.why ?? 'Bullpen\'s self-check found trouble'
    : reason === 'memory'
      ? `it used ${mib(details.commandRssBytes)} MiB and all coordinator processes together used ${mib(details.totalRssBytes)} MiB, over Bullpen's cap of ${mib(details.limits.memoryCapBytes)} MiB`
      : `it ran ${minutes(details.ageMs)} min, over Bullpen's limit of ${minutes(details.limits.commandMaxMs)} min for one command`;
  return `${MESSAGE_PREFIX} Bullpen stopped this command (SIGTERM, then SIGKILL): ${why}. `
    + 'Run tests from the worktree; never point a test runner, watcher or search at /. Run a narrower command (one test file, a smaller directory) and continue.';
}

export class ResourceGuard {
  private readonly pollMs: number;
  private readonly killGraceMs: number;
  private readonly notifyWaitMs: number;
  private readonly pending = new Map<string, Pending>();
  /**
   * Every process (pid + start time) of a command being stopped or already sent SIGKILL. A command rooted at one of them
   * (a survivor still in disk wait, or a child reparented when its parent died first) is not stopped or recorded
   * again and is not counted against the others; a key is dropped once its process is gone.
   */
  private readonly stopping = new Set<string>();
  private readonly oomAdjusted = new Set<string>();
  /** Each run's `claude` (pid + start time) as first seen: a later process with that pid and another start time is not it. */
  private readonly rootKeys = new Map<string, string>();
  /** Set while the total is over the cap with no command big enough to stop (recorded once per episode). */
  private overCapUnstoppable = false;
  private lastLimits: string | undefined;
  private lastError: string | undefined;
  private readonly escalations = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: ResourceGuardDeps) {
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
    this.killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.notifyWaitMs = deps.notifyWaitMs ?? DEFAULT_NOTIFY_WAIT_MS;
  }

  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => {
      if (this.checking !== undefined) return;
      this.checking = this.check().finally(() => {
        this.checking = undefined;
      });
    }, this.pollMs);
    this.timer.unref();
  }

  /** Stops polling; escalations already scheduled still send their SIGKILL. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.checking;
    await Promise.all([...this.escalations]);
  }

  /**
   * One pass. Never rejects: a failure is recorded as an `error` event (once per distinct message until a pass
   * succeeds, so a lasting failure does not write an event every 2 s) and the next poll tries again.
   */
  async check(): Promise<void> {
    try {
      await this.checkOnce();
      this.lastError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === this.lastError) return;
      this.lastError = message;
      this.safeRecord({ actor: GUARD_ACTOR, kind: 'error', payload: { stage: RESOURCE_LIMIT_KIND, message } });
    }
  }

  /** Resolves when every pending SIGKILL escalation has run (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.escalations]);
  }

  private async checkOnce(): Promise<void> {
    const { entries, roots, treeRoots, commands, totalRss } = await this.snapshot();
    await this.adjustOomScores(treeRoots.map((root) => root.entry), commands);
    const limits = await this.deps.limits();
    this.recordLimitsIfChanged(limits);
    this.forgetGone(entries);
    const handled = (command: Command): boolean => this.stopping.has(keyOf(command.root));
    const live = commands.filter((command) => !handled(command));
    for (const command of live) {
      if (command.root.ageMs > limits.commandMaxMs) await this.stopCommand(command, 'time', totalRss, limits);
    }
    const stillLive = live.filter((command) => !handled(command));
    // A command being stopped still holds its memory until it is gone; it is not counted against the others.
    const pendingRss = commands.filter(handled).reduce((sum, command) => sum + command.rssBytes, 0);
    if (totalRss - pendingRss <= limits.memoryCapBytes) {
      this.overCapUnstoppable = false;
      return;
    }
    const biggest = stillLive.reduce<Command | undefined>((best, command) => (best === undefined || command.rssBytes > best.rssBytes ? command : best), undefined);
    if (biggest !== undefined && biggest.rssBytes >= (this.deps.minMemoryStopBytes ?? MIN_MEMORY_STOP_BYTES)) {
      this.overCapUnstoppable = false;
      await this.stopCommand(biggest, 'memory', totalRss, limits);
      return;
    }
    if (this.overCapUnstoppable || pendingRss > 0) return;
    this.overCapUnstoppable = true;
    this.safeRecord({
      actor: GUARD_ACTOR,
      kind: RESOURCE_LIMIT_KIND,
      payload: {
        runId: null, orphan: false, reason: 'memory', action: 'none', runs: roots.length,
        biggestCommandMiB: biggest === undefined ? 0 : mib(biggest.rssBytes), totalRssMiB: mib(totalRss), capMiB: mib(limits.memoryCapBytes),
        note: 'over the cap, but no command is big enough to stop: the coordinators themselves fill it (too many at once for this container, or a cap set too low)',
      },
    });
  }

  /** Every run tree and command as of one /proc pass (the guard's own check and the self-check's requests). */
  private async snapshot(): Promise<Snapshot> {
    const entries = await this.deps.proc.list();
    const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
    const children = childrenOf(entries);
    const roots = this.pinRoots(this.deps.roots(), byPid);
    const treeRoots: Array<{ entry: ProcEntry; owner: GuardRoot | undefined }> = [];
    for (const root of roots) {
      const entry = byPid.get(root.pid);
      if (entry !== undefined) treeRoots.push({ entry, owner: root });
    }
    // A `claude` Bullpen spawned that no active run lists (the spawn window, or after its run left the active set) is
    // still a coordinator: it is a root too (its commands are limited, it never is), never an orphan command.
    const listed = new Set(roots.map((root) => root.pid));
    for (const entry of this.unlistedCoordinators(entries, listed)) treeRoots.push({ entry, owner: undefined });
    const inTrees = new Set<number>();
    const commands: Command[] = [];
    let totalRss = 0;
    for (const { entry: rootEntry, owner } of treeRoots) {
      inTrees.add(rootEntry.pid);
      totalRss += rootEntry.rssBytes;
      for (const child of children.get(rootEntry.pid) ?? []) {
        const command = subtree(child, children, owner);
        for (const member of command.pids) inTrees.add(member.pid);
        totalRss += command.rssBytes;
        commands.push(command);
      }
    }
    for (const orphan of this.orphanCommands(entries, byPid, children, inTrees)) {
      totalRss += orphan.rssBytes;
      commands.push(orphan);
    }
    return { entries, roots, treeRoots, commands, totalRss };
  }

  /** Drops the stop marks of processes that are gone. */
  private forgetGone(entries: ProcEntry[]): void {
    const present = new Set(entries.map(keyOf));
    for (const key of this.stopping) if (!present.has(key)) this.stopping.delete(key);
  }

  // ---- BULLPEN-73: requests from the self-check (src/healing) -------------------------------------------

  /** Each listed run's command CPU (see RunProgress), keyed by run id. Throws when /proc cannot be read. */
  async runProgress(): Promise<Map<string, RunProgress>> {
    const { treeRoots, commands } = await this.snapshot();
    const progress = new Map<string, RunProgress>();
    for (const { entry, owner } of treeRoots) {
      if (owner === undefined) continue;
      progress.set(owner.runId, { commands: 0, cpuTicks: entry.childCpuTicks ?? 0, rssBytes: entry.rssBytes });
    }
    for (const command of commands) {
      const runId = command.owner?.runId;
      const entry = runId === undefined ? undefined : progress.get(runId);
      if (entry === undefined) continue;
      entry.commands += 1;
      entry.rssBytes += command.rssBytes;
      for (const member of command.pids) entry.cpuTicks += (member.cpuTicks ?? 0) + (member.childCpuTicks ?? 0);
    }
    return progress;
  }

  /**
   * Stops the coordinator-owned command (a run's command, or a coordinator-uid orphan) using the most memory, with
   * `why` in its `[bullpen]` line. Never a `claude` process, never a process of another uid. Undefined: nothing to stop
   * (no command, or the largest holds less than `minBytes`: stopping a small shell would not relieve the container).
   */
  async stopLargestCommand(why: string, minBytes: number = HEALING_MIN_STOP_BYTES): Promise<{ runId: string | undefined; pid: number; rssMiB: number } | undefined> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const live = commands.filter((command) => !this.stopping.has(keyOf(command.root)));
    const biggest = live.reduce<Command | undefined>((best, command) => (best === undefined || command.rssBytes > best.rssBytes ? command : best), undefined);
    if (biggest === undefined || biggest.rssBytes < minBytes) return undefined;
    await this.stopCommand(biggest, 'healing', totalRss, await this.deps.limits(), why);
    return { runId: biggest.owner?.runId, pid: biggest.root.pid, rssMiB: mib(biggest.rssBytes) };
  }

  /** Stops every command of one run (its `claude` keeps running); returns how many were stopped. */
  async stopRunCommands(runId: string, why: string): Promise<number> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const targets = commands.filter((command) => command.owner?.runId === runId && !this.stopping.has(keyOf(command.root)));
    if (targets.length === 0) return 0;
    const limits = await this.deps.limits();
    for (const command of targets) await this.stopCommand(command, 'healing', totalRss, limits, why);
    return targets.length;
  }

  /**
   * Coordinator-uid processes in no run tree (left over from ended runs) whose top process is at least `minAgeMs` old,
   * so Bullpen's own short coordinator-user commands (git, kill-all) are not taken for leftovers.
   */
  async leftoverProcesses(minAgeMs: number): Promise<Array<{ pid: number; comm: string; ageMs: number; processes: number }>> {
    const { commands } = await this.snapshot();
    return commands
      .filter((command) => command.owner === undefined && command.root.ageMs >= minAgeMs)
      .map((command) => ({ pid: command.root.pid, comm: command.root.comm, ageMs: command.root.ageMs, processes: command.pids.length }));
  }

  /** Stops those leftovers (SIGTERM, then SIGKILL); returns how many were stopped. */
  async stopLeftovers(minAgeMs: number, why: string): Promise<number> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const targets = commands.filter((command) => command.owner === undefined && command.root.ageMs >= minAgeMs && !this.stopping.has(keyOf(command.root)));
    if (targets.length === 0) return 0;
    const limits = await this.deps.limits();
    for (const command of targets) await this.stopCommand(command, 'healing', totalRss, limits, why);
    return targets.length;
  }

  /**
   * One `resource_limit` event with action `limits` at the first pass and whenever the limits change, so the cap in
   * force (and a fallback to the host's memory, which makes it loose) is visible in the events.
   */
  private recordLimitsIfChanged(limits: ResourceLimits): void {
    const text = `${limits.memoryCapBytes}/${limits.commandMaxMs}/${limits.memorySource ?? ''}`;
    if (text === this.lastLimits) return;
    this.lastLimits = text;
    this.safeRecord({
      actor: GUARD_ACTOR,
      kind: RESOURCE_LIMIT_KIND,
      payload: { action: 'limits', capMiB: mib(limits.memoryCapBytes), limitMin: minutes(limits.commandMaxMs), memorySource: limits.memorySource ?? null },
    });
  }

  /** Coordinator-uid processes in no run tree, grouped by their topmost such process. */
  private orphanCommands(entries: ProcEntry[], byPid: Map<number, ProcEntry>, children: Map<number, ProcEntry[]>, inTrees: Set<number>): Command[] {
    const uids = new Set(this.deps.coordUids);
    if (uids.size === 0) return [];
    const isOrphan = (entry: ProcEntry): boolean =>
      uids.has(entry.uid) && !inTrees.has(entry.pid) && entry.pid !== this.deps.selfPid;
    const orphans: Command[] = [];
    for (const entry of entries) {
      if (!isOrphan(entry)) continue;
      const parent = byPid.get(entry.ppid);
      if (parent !== undefined && isOrphan(parent)) continue;
      orphans.push(subtree(entry, children, undefined));
    }
    return orphans;
  }

  /**
   * The listed roots whose process still has the start time first seen for that run and pid. Pinned per run AND pid:
   * a run's next attempt (a new `claude`, a new pid) is pinned afresh; only a reused pid (same pid, other start time)
   * is refused.
   */
  private pinRoots(roots: GuardRoot[], byPid: Map<number, ProcEntry>): GuardRoot[] {
    const pinned: GuardRoot[] = [];
    const listed = new Set<string>();
    for (const root of roots) {
      const pinKey = `${root.runId}:${root.pid}`;
      listed.add(pinKey);
      const entry = byPid.get(root.pid);
      if (entry === undefined) continue;
      const known = this.rootKeys.get(pinKey);
      if (known === undefined) this.rootKeys.set(pinKey, keyOf(entry));
      else if (known !== keyOf(entry)) continue;
      pinned.push(root);
    }
    for (const pinKey of this.rootKeys.keys()) if (!listed.has(pinKey)) this.rootKeys.delete(pinKey);
    return pinned;
  }

  /** Coordinator-uid processes named `claude` that Bullpen itself started (its direct children) and no run lists. */
  private unlistedCoordinators(entries: ProcEntry[], listed: Set<number>): ProcEntry[] {
    const uids = new Set(this.deps.coordUids);
    // Bullpen as PID 1 (no tini) would adopt every orphan: then nothing is taken for an unlisted coordinator.
    if (this.deps.selfPid === INIT_PID) return [];
    return entries.filter((entry) => uids.has(entry.uid) && entry.ppid === this.deps.selfPid && entry.comm === CLAUDE_COMM && !listed.has(entry.pid));
  }

  /** Each `claude` once at 500, each command root once at 1000 (inherited by what it starts later). */
  private async adjustOomScores(roots: ProcEntry[], commands: Command[]): Promise<void> {
    const live = new Set<string>();
    const writes: Array<Promise<void>> = [];
    const adjust = (entry: ProcEntry, value: number): void => {
      const key = keyOf(entry);
      live.add(key);
      if (this.oomAdjusted.has(key)) return;
      this.oomAdjusted.add(key);
      writes.push(this.deps.proc.setOomScoreAdj(entry.pid, entry.startTicks, value).catch(() => undefined));
    };
    for (const root of roots) adjust(root, OOM_SCORE_ADJ_CLAUDE);
    for (const command of commands) adjust(command.root, OOM_SCORE_ADJ_COMMAND);
    for (const key of this.oomAdjusted) if (!live.has(key)) this.oomAdjusted.delete(key);
    await withTimeout(Promise.all(writes).then(() => undefined), CMDLINE_WAIT_MS, undefined);
  }

  private async stopCommand(command: Command, reason: BreachReason, totalRss: number, limits: ResourceLimits, why?: string): Promise<void> {
    const key = keyOf(command.root);
    // The guard's own pass and a self-check request may pick the same command: it is stopped (and recorded) once.
    if (this.stopping.has(key)) return;
    this.pending.set(key, { key, members: command.pids });
    for (const member of command.pids) this.stopping.add(keyOf(member));
    const owner = command.owner;
    const message = breachMessage(reason, { commandRssBytes: command.rssBytes, totalRssBytes: totalRss, limits, ageMs: command.root.ageMs, ...(why === undefined ? {} : { why }) });
    // Both off the event loop and bounded (cmdline takes the process's mmap lock, which a process in reclaim may hold):
    // SIGTERM waits at most max(notifyWaitMs, 1 s), never indefinitely, and the command line falls back to comm.
    const [line, notified] = await Promise.all([this.cmdlineBounded(command.root), this.notifyBounded(command.root, message)]);
    // Re-listed after those waits: only processes with the same start time are signalled (never a reused pid).
    await this.signalSame(command.pids, 'SIGTERM');
    this.safeRecord({
      actor: owner?.agent ?? GUARD_ACTOR,
      kind: RESOURCE_LIMIT_KIND,
      ...(owner === undefined ? {} : { project: owner.project, ticket: owner.ticket, directive: owner.directive }),
      payload: {
        runId: owner?.runId ?? null,
        orphan: owner === undefined,
        reason,
        action: 'sigterm',
        pid: command.root.pid,
        processes: command.pids.length,
        command: line.slice(0, MAX_COMMAND_CHARS),
        commandRssMiB: mib(command.rssBytes),
        totalRssMiB: mib(totalRss),
        capMiB: mib(limits.memoryCapBytes),
        ageMin: minutes(command.root.ageMs),
        limitMin: minutes(limits.commandMaxMs),
        notified,
        ...(why === undefined ? {} : { why }),
      },
    });
    const escalation = this.escalateLater(key, owner, command.root.pid, reason);
    this.escalations.add(escalation);
    void escalation.finally(() => this.escalations.delete(escalation));
  }

  private async signalSame(members: ProcEntry[], signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    const current = new Set((await this.deps.proc.list()).map(keyOf));
    for (const member of members) if (current.has(keyOf(member))) this.deps.proc.signal(member.pid, signal);
  }

  private async cmdlineBounded(entry: ProcEntry): Promise<string> {
    const read = this.deps.proc.cmdline(entry.pid).then((line) => line, () => '');
    const line = await withTimeout(read, CMDLINE_WAIT_MS, '');
    return line === '' ? entry.comm : line;
  }

  private async notifyBounded(entry: ProcEntry, message: string): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.notifyWaitMs);
    });
    const sent = this.deps.notify(entry.pid, entry.uid, message).then(() => true, () => false);
    try {
      return await Promise.race([sent, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** After the grace period: SIGKILL every original member still alive (same start time) and anything they started since. */
  private async escalateLater(key: string, owner: GuardRoot | undefined, rootPid: number, reason: BreachReason): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, this.killGraceMs));
    const pending = this.pending.get(key);
    this.pending.delete(key);
    if (pending === undefined) return;
    try {
      const entries = await this.deps.proc.list();
      const alive = new Map(entries.map((entry) => [keyOf(entry), entry]));
      const children = childrenOf(entries);
      const targets = new Map<number, ProcEntry>();
      for (const member of pending.members) {
        const current = alive.get(keyOf(member));
        if (current === undefined) continue;
        for (const entry of subtree(current, children, undefined).pids) targets.set(entry.pid, entry);
      }
      if (targets.size === 0) return;
      for (const entry of targets.values()) this.stopping.add(keyOf(entry));
      for (const pid of targets.keys()) this.deps.proc.signal(pid, 'SIGKILL');
      this.safeRecord({
        actor: owner?.agent ?? GUARD_ACTOR,
        kind: RESOURCE_LIMIT_KIND,
        ...(owner === undefined ? {} : { project: owner.project, ticket: owner.ticket, directive: owner.directive }),
        payload: { runId: owner?.runId ?? null, orphan: owner === undefined, reason, action: 'sigkill', pid: rootPid, processes: targets.size },
      });
    } catch (error) {
      this.safeRecord({ actor: GUARD_ACTOR, kind: 'error', payload: { stage: RESOURCE_LIMIT_KIND, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  /** The DB may already be closed at shutdown: recording never throws. */
  private safeRecord(event: NewEvent): void {
    try {
      this.deps.record(event);
    } catch {
      // Nothing else to do: the stop itself already happened.
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function childrenOf(entries: ProcEntry[]): Map<number, ProcEntry[]> {
  const children = new Map<number, ProcEntry[]>();
  for (const entry of entries) {
    if (entry.pid === entry.ppid) continue;
    const list = children.get(entry.ppid);
    if (list === undefined) children.set(entry.ppid, [entry]);
    else list.push(entry);
  }
  return children;
}

function subtree(top: ProcEntry, children: Map<number, ProcEntry[]>, owner: GuardRoot | undefined): Command {
  const pids: ProcEntry[] = [];
  const seen = new Set<number>();
  const stack = [top];
  let rssBytes = 0;
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined || seen.has(entry.pid)) continue;
    seen.add(entry.pid);
    pids.push(entry);
    rssBytes += entry.rssBytes;
    stack.push(...(children.get(entry.pid) ?? []));
  }
  return { root: top, pids, rssBytes, owner };
}

// ---- limits ------------------------------------------------------------------------------------------

/** Headroom left to Bullpen itself (its own heap, SQLite, page cache for its files) under the container limit. */
export const BULLPEN_HEADROOM_BYTES = 512 * MIB;
/** The cap never goes below this, so a small container still runs one coordinator and its tests. */
export const MIN_MEMORY_CAP_BYTES = 512 * MIB;
const CGROUP_MEMORY_MAX = '/sys/fs/cgroup/memory.max';

export interface MemoryLimit {
  bytes: number;
  /** `cgroup` (the container's memory.max) or `host` (unlimited or unreadable: the cap is then loose). */
  source: 'cgroup' | 'host';
}

/** The container's memory limit (cgroup v2 memory.max), or the host's memory when unlimited or unreadable. */
export async function containerMemoryLimit(read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'), hostBytes: number = totalmem()): Promise<MemoryLimit> {
  try {
    const raw = (await read(CGROUP_MEMORY_MAX)).trim();
    const value = Number(raw);
    if (raw !== 'max' && Number.isSafeInteger(value) && value > 0 && value < hostBytes) return { bytes: value, source: 'cgroup' };
  } catch {
    // No cgroup v2 (local dev): the host's memory.
  }
  return { bytes: hostBytes, source: 'host' };
}

/**
 * The cap: the container limit minus Bullpen's headroom (never below the floor). BULLPEN_COORD_MEMORY_MB may lower it,
 * never raise it: a value above that is clamped, so a stale setting cannot switch the cap off after the limit shrinks.
 */
export function memoryCapBytes(explicitMiB: number | undefined, limitBytes: number): number {
  const derived = Math.max(limitBytes - BULLPEN_HEADROOM_BYTES, MIN_MEMORY_CAP_BYTES);
  return explicitMiB === undefined ? derived : Math.min(explicitMiB * MIB, derived);
}

// ---- the real /proc ------------------------------------------------------------------------------------

export { parseProcEntry } from './proc-ops.js';

/** Bounds on one worker call: a /proc read that blocks this long marks the worker stuck. */
const WORKER_LIST_TIMEOUT_MS = 5_000;
const WORKER_CALL_TIMEOUT_MS = 1_000;
/** Stuck worker threads (abandoned, still blocked in the kernel) tolerated at once per worker kind. */
const MAX_STUCK_WORKERS = 3;

type WorkerRequest = { op: 'list' } | { op: 'cmdline'; pid: number } | { op: 'oom'; pid: number; startTicks: number; value: number };

/**
 * One long-lived worker thread with bounded calls. On a timeout the worker is abandoned once (however many of its calls
 * time out together) and the next call starts a fresh one. An abandoned thread stuck in a syscall is counted until it
 * really exits; while MAX_STUCK_WORKERS are still stuck, calls fail at once instead of starting more threads, and calls
 * work again as soon as one of them exits (nothing is switched off for good).
 */
class BoundedWorker {
  private worker: Worker | undefined;
  private stuck = 0;
  private nextId = 0;
  private readonly waiting = new Map<number, { owner: Worker; resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(private readonly url: URL, private readonly name: string) {}

  call(request: WorkerRequest, timeoutMs: number): Promise<unknown> {
    if (this.stuck >= MAX_STUCK_WORKERS) return Promise.reject(new Error(`${this.name} /proc worker: ${this.stuck} stuck threads still blocked`));
    const target = this.current();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.abandon(target);
        reject(new Error(`${this.name} /proc worker: ${request.op} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiting.set(id, {
        owner: target,
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      target.postMessage({ id, ...request });
    });
  }

  /** Once per worker: counted as stuck until its thread actually exits. */
  private abandon(target: Worker): void {
    if (this.worker !== target) return;
    this.worker = undefined;
    this.stuck += 1;
    this.failAll(target, new Error(`${this.name} /proc worker abandoned`));
    void target.terminate().finally(() => {
      this.stuck -= 1;
    });
  }

  /** Fails the calls sent to `owner` only: an abandoned worker must not fail its replacement's calls. */
  private failAll(owner: Worker, error: Error): void {
    for (const [id, entry] of this.waiting) {
      if (entry.owner !== owner) continue;
      this.waiting.delete(id);
      entry.reject(error);
    }
  }

  private current(): Worker {
    if (this.worker !== undefined) return this.worker;
    const created = new Worker(this.url);
    created.on('message', (reply: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const entry = this.waiting.get(reply.id);
      if (entry === undefined) return;
      this.waiting.delete(reply.id);
      if (reply.ok) entry.resolve(reply.result);
      else entry.reject(new Error(reply.error ?? 'proc worker failed'));
    });
    const gone = (error: Error): void => {
      if (this.worker === created) this.worker = undefined;
      this.failAll(created, error);
    };
    created.on('error', gone);
    created.on('exit', () => gone(new Error(`${this.name} /proc worker exited`)));
    // After the listeners (adding a 'message' listener refs the port again): the worker never keeps Bullpen alive.
    created.unref();
    this.worker = created;
    return created;
  }
}

/**
 * /proc through worker threads (src/coordinator/proc-worker.ts) that read synchronously on their own threads: never on
 * Bullpen's event loop and never in libuv's shared thread pool. The poll (`list`: status and stat, no mmap lock) has
 * its own worker; a stopped command's `cmdline` (which takes the target's mmap lock, so a hog in reclaim can stall it)
 * and the oom_score_adj writes use a second one, so their stalls never hold up or count against the poll.
 */
export function createWorkerProcSource(workerUrl: URL = new URL('./proc-worker.js', import.meta.url)): ProcSource {
  const poll = new BoundedWorker(workerUrl, 'poll');
  const aux = new BoundedWorker(workerUrl, 'aux');
  return {
    async list() {
      return (await poll.call({ op: 'list' }, WORKER_LIST_TIMEOUT_MS)) as ProcEntry[];
    },
    async cmdline(pid) {
      return (await aux.call({ op: 'cmdline', pid }, WORKER_CALL_TIMEOUT_MS)) as string;
    },
    signal(pid, signal) {
      try {
        process.kill(pid, signal);
      } catch {
        // Gone already.
      }
    },
    async setOomScoreAdj(pid, startTicks, value) {
      await aux.call({ op: 'oom', pid, startTicks, value }, WORKER_CALL_TIMEOUT_MS);
    },
  };
}

export const realProcSource: ProcSource = createWorkerProcSource();

/**
 * The argv that appends `message` to `/proc/<pid>/fd/2`, run as the process's own user: Bullpen (root) never opens a
 * path a coordinator chose. O_APPEND (`>>`) adds the line after what the command wrote. Falls back to fd 1; when
 * neither can be reopened (closed, or a socket) the write fails and the stop goes ahead anyway. `timeout -s KILL`
 * ends the helper if the write blocks (a FIFO nobody reads), so no helper process is left behind.
 */
/** The notify helper is killed after this (a FIFO stderr nobody reads would block it forever). */
const NOTIFY_TIMEOUT_SECONDS = 2;

export function notifyCommand(pid: number, message: string): string[] {
  return ['timeout', '-s', 'KILL', String(NOTIFY_TIMEOUT_SECONDS), 'sh', '-c', 'printf "\\n%s\\n" "$1" 2>/dev/null >> "/proc/$2/fd/2" || printf "\\n%s\\n" "$1" >> "/proc/$2/fd/1"', 'sh', message, String(pid)];
}
