import { closeSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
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
 * - time: a command older than the limit is stopped;
 * - memory: when the resident memory of all coordinator process trees together (the `claude` processes included)
 *   exceeds the cap, the command using the most memory is stopped. The cap is the container's memory limit minus
 *   headroom for Bullpen itself, unless set explicitly;
 * - stopping: a `[bullpen] ...` line saying why is appended to the command's stderr (written as the command's own
 *   user, so the coordinator sees it in the tool result), then SIGTERM to every process of the subtree and, after a
 *   grace period, SIGKILL to whatever is left (the incident's process survived SIGTERM). The coordinator itself is never
 *   stopped by the guard and can go on;
 * - every stop is a `resource_limit` event (Leon's heartbeat reports it; the weekly self-audit reads events);
 * - defence in depth for spikes between polls: each `claude` process gets oom_score_adj 1000 (inherited by every
 *   command it starts later), so the kernel's OOM killer picks a coordinator command before Bullpen.
 * Bullpen's own git and kill commands as the coordinator user (children of Bullpen, not of a `claude`) are not limited.
 */

export interface ProcEntry {
  pid: number;
  ppid: number;
  uid: number;
  rssBytes: number;
  /** Start time in clock ticks since boot: with the pid, identifies the process across polls (pid reuse). */
  startTicks: number;
  ageMs: number;
}

/** /proc access; replaced in tests. Every method is best effort and never throws for a process that is gone. */
export interface ProcSource {
  list(): ProcEntry[];
  /** The command line, NUL separators as spaces; '' when unreadable. */
  cmdline(pid: number): string;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  setOomScoreAdj(pid: number, value: number): void;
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
}

export interface ResourceGuardDeps {
  proc: ProcSource;
  /** Read at every check: the cap follows the container's limit. */
  limits: () => ResourceLimits;
  roots: () => GuardRoot[];
  /** The coordinator uids (coord, guarded): their processes outside every run tree and outside Bullpen's own children are orphans. */
  coordUids: readonly number[];
  /** Bullpen's own pid: its direct coordinator-user commands (git, kill-all) are not limited. */
  selfPid: number;
  /** Appends `message` to the process's stderr as the process's own user. Must settle; failures are ignored. */
  notify: (pid: number, uid: number, message: string) => Promise<void>;
  record: (event: NewEvent) => void;
  pollMs?: number;
  killGraceMs?: number;
  /** Longest wait for `notify` before the command is signalled anyway. */
  notifyWaitMs?: number;
}

export type BreachReason = 'memory' | 'time';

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
const OOM_SCORE_ADJ_MAX = 1000;
const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const MAX_COMMAND_CHARS = 300;
const GUARD_ACTOR = 'bullpen';
export const MESSAGE_PREFIX = '[bullpen]';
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
export function breachMessage(reason: BreachReason, details: { commandRssBytes: number; totalRssBytes: number; limits: ResourceLimits; ageMs: number }): string {
  const why = reason === 'memory'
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
   * Commands already sent SIGKILL. One that is still listed (e.g. in uninterruptible disk wait until the kernel lets
   * it die) is not stopped again or recorded again, and is not counted against the others; dropped once it is gone.
   */
  private readonly killed = new Set<string>();
  private readonly oomAdjusted = new Set<string>();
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

  /** One pass. Never rejects: a failure is recorded as an `error` event and the next poll tries again. */
  async check(): Promise<void> {
    try {
      await this.checkOnce();
    } catch (error) {
      this.safeRecord({ actor: GUARD_ACTOR, kind: 'error', payload: { stage: RESOURCE_LIMIT_KIND, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  /** Resolves when every pending SIGKILL escalation has run (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.escalations]);
  }

  private async checkOnce(): Promise<void> {
    const entries = this.deps.proc.list();
    const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
    const children = childrenOf(entries);
    const roots = this.deps.roots().filter((root) => byPid.has(root.pid));
    this.adjustOomScores(roots, byPid);
    const inTrees = new Set<number>();
    const commands: Command[] = [];
    let totalRss = 0;
    for (const root of roots) {
      const rootEntry = byPid.get(root.pid);
      if (rootEntry === undefined) continue;
      inTrees.add(root.pid);
      totalRss += rootEntry.rssBytes;
      for (const child of children.get(root.pid) ?? []) {
        const command = subtree(child, children, root);
        for (const member of command.pids) inTrees.add(member.pid);
        totalRss += command.rssBytes;
        commands.push(command);
      }
    }
    for (const orphan of this.orphanCommands(entries, byPid, children, inTrees)) {
      totalRss += orphan.rssBytes;
      commands.push(orphan);
    }
    const limits = this.deps.limits();
    const seen = new Set(commands.map((command) => keyOf(command.root)));
    for (const key of this.killed) if (!seen.has(key)) this.killed.delete(key);
    const handled = (command: Command): boolean => this.pending.has(keyOf(command.root)) || this.killed.has(keyOf(command.root));
    const live = commands.filter((command) => !handled(command));
    for (const command of live) {
      if (command.root.ageMs > limits.commandMaxMs) await this.stopCommand(command, 'time', totalRss, limits);
    }
    const stillLive = live.filter((command) => !handled(command));
    // A command being stopped still holds its memory until it is gone; it is not counted against the others.
    const pendingRss = commands.filter(handled).reduce((sum, command) => sum + command.rssBytes, 0);
    if (totalRss - pendingRss <= limits.memoryCapBytes) return;
    const biggest = stillLive.reduce<Command | undefined>((best, command) => (best === undefined || command.rssBytes > best.rssBytes ? command : best), undefined);
    if (biggest !== undefined) await this.stopCommand(biggest, 'memory', totalRss, limits);
  }

  /** Coordinator-uid processes in no run tree and not Bullpen's own direct commands, grouped by their topmost such process. */
  private orphanCommands(entries: ProcEntry[], byPid: Map<number, ProcEntry>, children: Map<number, ProcEntry[]>, inTrees: Set<number>): Command[] {
    const uids = new Set(this.deps.coordUids);
    if (uids.size === 0) return [];
    const isOrphan = (entry: ProcEntry): boolean =>
      uids.has(entry.uid) && !inTrees.has(entry.pid) && entry.pid !== this.deps.selfPid && !this.descendsFromSelf(entry, byPid);
    const orphans: Command[] = [];
    for (const entry of entries) {
      if (!isOrphan(entry)) continue;
      const parent = byPid.get(entry.ppid);
      if (parent !== undefined && isOrphan(parent)) continue;
      orphans.push(subtree(entry, children, undefined));
    }
    return orphans;
  }

  private descendsFromSelf(entry: ProcEntry, byPid: Map<number, ProcEntry>): boolean {
    const seen = new Set<number>();
    let current: ProcEntry | undefined = entry;
    while (current !== undefined && !seen.has(current.pid)) {
      if (current.ppid === this.deps.selfPid) return true;
      seen.add(current.pid);
      current = byPid.get(current.ppid);
    }
    return false;
  }

  private adjustOomScores(roots: GuardRoot[], byPid: Map<number, ProcEntry>): void {
    const live = new Set<string>();
    for (const root of roots) {
      const entry = byPid.get(root.pid);
      if (entry === undefined) continue;
      const key = keyOf(entry);
      live.add(key);
      if (this.oomAdjusted.has(key)) continue;
      this.oomAdjusted.add(key);
      this.deps.proc.setOomScoreAdj(root.pid, OOM_SCORE_ADJ_MAX);
    }
    for (const key of this.oomAdjusted) if (!live.has(key)) this.oomAdjusted.delete(key);
  }

  private async stopCommand(command: Command, reason: BreachReason, totalRss: number, limits: ResourceLimits): Promise<void> {
    const key = keyOf(command.root);
    this.pending.set(key, { key, members: command.pids });
    const owner = command.owner;
    const commandLine = this.deps.proc.cmdline(command.root.pid).slice(0, MAX_COMMAND_CHARS);
    const message = breachMessage(reason, { commandRssBytes: command.rssBytes, totalRssBytes: totalRss, limits, ageMs: command.root.ageMs });
    const notified = await this.notifyBounded(command.root, message);
    for (const member of command.pids) this.deps.proc.signal(member.pid, 'SIGTERM');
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
        command: commandLine,
        commandRssMiB: mib(command.rssBytes),
        totalRssMiB: mib(totalRss),
        capMiB: mib(limits.memoryCapBytes),
        ageMin: minutes(command.root.ageMs),
        limitMin: minutes(limits.commandMaxMs),
        notified,
      },
    });
    const escalation = this.escalateLater(key, owner, command.root.pid, reason);
    this.escalations.add(escalation);
    void escalation.finally(() => this.escalations.delete(escalation));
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
      const entries = this.deps.proc.list();
      const alive = new Map(entries.map((entry) => [keyOf(entry), entry]));
      const children = childrenOf(entries);
      const targets = new Map<number, ProcEntry>();
      for (const member of pending.members) {
        const current = alive.get(keyOf(member));
        if (current === undefined) continue;
        for (const entry of subtree(current, children, undefined).pids) targets.set(entry.pid, entry);
      }
      if (targets.size === 0) return;
      this.killed.add(key);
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

/** The container's memory limit (cgroup v2 memory.max), or the host's memory when unlimited or unreadable. */
export function containerMemoryLimitBytes(read: (path: string) => string = (path) => readFileSync(path, 'utf8'), hostBytes: number = totalmem()): number {
  try {
    const raw = read(CGROUP_MEMORY_MAX).trim();
    const value = Number(raw);
    if (raw !== 'max' && Number.isSafeInteger(value) && value > 0) return Math.min(value, hostBytes);
  } catch {
    // No cgroup v2 (local dev): the host's memory.
  }
  return hostBytes;
}

/** The cap: BULLPEN_COORD_MEMORY_MB when set, else the container limit minus Bullpen's headroom (never below the floor). */
export function memoryCapBytes(explicitMiB: number | undefined, limitBytes: number): number {
  if (explicitMiB !== undefined) return explicitMiB * MIB;
  return Math.max(limitBytes - BULLPEN_HEADROOM_BYTES, MIN_MEMORY_CAP_BYTES);
}

// ---- the real /proc ------------------------------------------------------------------------------------

/** Linux USER_HZ: /proc start times are in these ticks (100 on every architecture Bullpen runs on). */
const CLOCK_TICKS_PER_SECOND = 100;
const PROC = '/proc';
const NUMERIC = /^\d+$/;
/** Fields of /proc/<pid>/stat after the `(comm)` field: index 19 is starttime (field 22 overall). */
const STAT_STARTTIME_INDEX = 19;
const KIB = 1024;

function statusField(status: string, name: string): string | undefined {
  const line = status.split('\n').find((candidate) => candidate.startsWith(`${name}:`));
  return line?.slice(name.length + 1).trim();
}

/** One process, or undefined when it is gone or unreadable (a kernel thread has no VmRSS: 0). */
export function parseProcEntry(pid: number, status: string, stat: string, uptimeSeconds: number): ProcEntry | undefined {
  const ppid = Number(statusField(status, 'PPid'));
  const uid = Number(statusField(status, 'Uid')?.split(/\s+/)[0]);
  const rssKiB = Number(statusField(status, 'VmRSS')?.split(/\s+/)[0] ?? '0');
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const startTicks = Number(after[STAT_STARTTIME_INDEX]);
  if (![ppid, uid, rssKiB, startTicks].every(Number.isFinite)) return undefined;
  const ageMs = Math.max(0, Math.round((uptimeSeconds - startTicks / CLOCK_TICKS_PER_SECOND) * 1000));
  return { pid, ppid, uid, rssBytes: rssKiB * KIB, startTicks, ageMs };
}

function readOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export const realProcSource: ProcSource = {
  list() {
    const uptime = Number(readFileSync(`${PROC}/uptime`, 'utf8').split(' ')[0]);
    const entries: ProcEntry[] = [];
    for (const name of readdirSync(PROC)) {
      if (!NUMERIC.test(name)) continue;
      const status = readOrUndefined(`${PROC}/${name}/status`);
      const stat = readOrUndefined(`${PROC}/${name}/stat`);
      if (status === undefined || stat === undefined) continue;
      const entry = parseProcEntry(Number(name), status, stat, uptime);
      if (entry !== undefined) entries.push(entry);
    }
    return entries;
  },
  cmdline(pid) {
    // Read only for a command being stopped: cmdline takes the process's mmap lock, status and stat do not.
    return (readOrUndefined(`${PROC}/${pid}/cmdline`) ?? '').replaceAll('\0', ' ').trim();
  },
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone already.
    }
  },
  setOomScoreAdj(pid, value) {
    try {
      const fd = openSync(`${PROC}/${pid}/oom_score_adj`, 'w');
      try {
        writeSync(fd, String(value));
      } finally {
        closeSync(fd);
      }
    } catch {
      // Gone, or not permitted (unprivileged local dev): best effort.
    }
  },
};

/**
 * The argv that appends `message` to `/proc/<pid>/fd/2`, run as the process's own user: Bullpen (root) never opens a
 * path a coordinator chose. O_APPEND (`>>`) adds the line after what the command wrote. Falls back to fd 1; when
 * neither can be reopened (closed, or a socket) the write fails and the stop goes ahead anyway.
 */
export function notifyCommand(pid: number, message: string): string[] {
  return ['sh', '-c', 'printf "\\n%s\\n" "$1" 2>/dev/null >> "/proc/$2/fd/2" || printf "\\n%s\\n" "$1" >> "/proc/$2/fd/1"', 'sh', message, String(pid)];
}
