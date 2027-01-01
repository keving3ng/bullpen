import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { totalmem } from 'node:os';
import type { NewEvent } from '../store/events.js';
import { maskCommandSecrets } from '../web/command-mask.js';
import type { MemorySample } from './command-gate.js';
import { sleep, withTimeoutFallback } from '../async.js';

export interface ProcEntry {
  pid: number;
  ppid: number;
  uid: number;
  comm: string;
  rssBytes: number;
  startTicks: number;
  ageMs: number;
  cpuTicks?: number;
  childCpuTicks?: number;
}

export interface ProcSource {
  list(): Promise<ProcEntry[]>;
  cmdline(pid: number): Promise<string>;
  signal(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  setOomScoreAdj(pid: number, startTicks: number, value: number): Promise<void>;
}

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
  memorySource?: string;
}

export interface ResourceGuardDeps {
  proc: ProcSource;
  limits: () => Promise<ResourceLimits>;
  roots: () => GuardRoot[];
  coordUids: readonly number[];
  countedUids?: readonly number[];
  selfPid: number;
  minMemoryStopBytes?: number;
  notify: (pid: number, uid: number, message: string) => Promise<void>;
  record: (event: NewEvent) => void;
  observed?: (sample: MemorySample) => void;
  pollMs?: number;
  killGraceMs?: number;
  notifyWaitMs?: number;
}

export type BreachReason = 'memory' | 'time' | 'healing';

export interface RunProgress {
  commands: number;
  cpuTicks: number;
  rssBytes: number;
}

interface Snapshot {
  entries: ProcEntry[];
  roots: GuardRoot[];
  treeRoots: Array<{ entry: ProcEntry; owner: GuardRoot | undefined }>;
  commands: Command[];
  totalRss: number;
  releaseTestRss: number;
}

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
const CMDLINE_WAIT_MS = 1_000;
const OOM_SCORE_ADJ_COMMAND = 1000;
const OOM_SCORE_ADJ_CLAUDE = 500;
export const MIN_MEMORY_STOP_BYTES = 256 * 1024 * 1024;
export const HEALING_MIN_STOP_BYTES = 128 * 1024 * 1024;

const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const MAX_COMMAND_CHARS = 300;
const GUARD_ACTOR = 'bullpen';
export const MESSAGE_PREFIX = '[bullpen]';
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

export function breachMessage(reason: BreachReason, details: { commandRssBytes: number; totalRssBytes: number; limits: ResourceLimits; ageMs: number; why?: string }): string {
  const why = reason === 'healing'
    ? details.why ?? 'Bullpen\'s self-check found trouble'
    : reason === 'memory'
      ? `it used ${mib(details.commandRssBytes)} MiB and all coordinator processes together used ${mib(details.totalRssBytes)} MiB, over Bullpen's cap of ${mib(details.limits.memoryCapBytes)} MiB`
      : `it ran ${minutes(details.ageMs)} min, over Bullpen's limit of ${minutes(details.limits.commandMaxMs)} min for one command`;
  const next = reason === 'memory'
    ? 'All runs share this memory, so other runs may have filled it. Run the command again as its own Bash call: test, build, lint and install commands wait for room before they start. If it is stopped again, run a narrower one'
    : 'Run a narrower command';
  return `${MESSAGE_PREFIX} Bullpen stopped this command (SIGTERM, then SIGKILL): ${why}. `
    + `Run tests from the worktree; never point a test runner, watcher or search at /. ${next} (one test file, a smaller directory) and continue.`;
}

export class ResourceGuard {
  private readonly pollMs: number;
  private readonly killGraceMs: number;
  private readonly notifyWaitMs: number;
  private readonly pending = new Map<string, Pending>();
  private readonly stopping = new Set<string>();
  private readonly oomAdjusted = new Set<string>();
  private readonly rootKeys = new Map<string, string>();
  private overCapUnstoppable = false;
  private lastLimits: string | undefined;
  private lastError: string | undefined;
  private lastObserverError: string | undefined;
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

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.checking;
    await Promise.all([...this.escalations]);
  }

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

  async settled(): Promise<void> {
    await Promise.all([...this.escalations]);
  }

  private async checkOnce(): Promise<void> {
    const { entries, roots, treeRoots, commands, totalRss, releaseTestRss } = await this.snapshot();
    await this.adjustOomScores(treeRoots.map((root) => root.entry), commands);
    const limits = await this.deps.limits();
    this.recordLimitsIfChanged(limits);
    this.forgetGone(entries);
    await this.enforce(commands, totalRss, limits, roots.length);
    this.tellObserver(commands, totalRss, releaseTestRss, limits);
  }

  private tellObserver(commands: Command[], totalRss: number, releaseTestRss: number, limits: ResourceLimits): void {
    const owned = commands.flatMap((command) => (command.owner === undefined ? [] : [{ key: keyOf(command.root), runId: command.owner.runId, rssBytes: command.rssBytes, ageMs: command.root.ageMs }]));
    try {
      this.deps.observed?.({ capBytes: limits.memoryCapBytes, totalBytes: totalRss, releaseTestBytes: releaseTestRss, commands: owned });
      this.lastObserverError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === this.lastObserverError) return;
      this.lastObserverError = message;
      this.safeRecord({ actor: GUARD_ACTOR, kind: 'error', payload: { stage: 'command_gate', message } });
    }
  }

  private async enforce(commands: Command[], totalRss: number, limits: ResourceLimits, runs: number): Promise<void> {
    const handled = (command: Command): boolean => this.stopping.has(keyOf(command.root));
    const live = commands.filter((command) => !handled(command));
    for (const command of live) {
      if (command.root.ageMs > limits.commandMaxMs) await this.stopCommand(command, 'time', totalRss, limits);
    }
    const stillLive = live.filter((command) => !handled(command));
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
        runId: null, orphan: false, reason: 'memory', action: 'none', runs,
        biggestCommandMiB: biggest === undefined ? 0 : mib(biggest.rssBytes), totalRssMiB: mib(totalRss), capMiB: mib(limits.memoryCapBytes),
        note: 'over the cap, but no command is big enough to stop: the coordinators themselves fill it (too many at once for this container, or a cap set too low)',
      },
    });
  }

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
        addPids(inTrees, command);
        totalRss += command.rssBytes;
        commands.push(command);
      }
    }
    for (const orphan of this.orphanCommands(entries, byPid, children, inTrees)) {
      totalRss += orphan.rssBytes;
      commands.push(orphan);
    }
    const releaseTestRss = this.countedRss(entries, inTrees);
    return { entries, roots, treeRoots, commands, totalRss: totalRss + releaseTestRss, releaseTestRss };
  }

  private forgetGone(entries: ProcEntry[]): void {
    const present = new Set(entries.map(keyOf));
    for (const key of this.stopping) if (!present.has(key)) this.stopping.delete(key);
  }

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

  async stopLargestCommand(why: string, minBytes: number = HEALING_MIN_STOP_BYTES): Promise<{ runId: string | undefined; pid: number; rssMiB: number } | undefined> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const live = commands.filter((command) => !this.stopping.has(keyOf(command.root)));
    const biggest = live.reduce<Command | undefined>((best, command) => (best === undefined || command.rssBytes > best.rssBytes ? command : best), undefined);
    if (biggest === undefined || biggest.rssBytes < minBytes) return undefined;
    await this.stopCommand(biggest, 'healing', totalRss, await this.deps.limits(), why);
    return { runId: biggest.owner?.runId, pid: biggest.root.pid, rssMiB: mib(biggest.rssBytes) };
  }

  async stopRunCommands(runId: string, why: string): Promise<number> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const targets = commands.filter((command) => command.owner?.runId === runId && !this.stopping.has(keyOf(command.root)));
    if (targets.length === 0) return 0;
    const limits = await this.deps.limits();
    for (const command of targets) await this.stopCommand(command, 'healing', totalRss, limits, why);
    return targets.length;
  }

  async leftoverProcesses(minAgeMs: number): Promise<Array<{ pid: number; comm: string; ageMs: number; processes: number }>> {
    const { commands } = await this.snapshot();
    return commands
      .filter((command) => command.owner === undefined && command.root.ageMs >= minAgeMs)
      .map((command) => ({ pid: command.root.pid, comm: command.root.comm, ageMs: command.root.ageMs, processes: command.pids.length }));
  }

  async stopLeftovers(minAgeMs: number, why: string): Promise<number> {
    const { entries, commands, totalRss } = await this.snapshot();
    this.forgetGone(entries);
    const targets = commands.filter((command) => command.owner === undefined && command.root.ageMs >= minAgeMs && !this.stopping.has(keyOf(command.root)));
    if (targets.length === 0) return 0;
    const limits = await this.deps.limits();
    for (const command of targets) await this.stopCommand(command, 'healing', totalRss, limits, why);
    return targets.length;
  }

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

  private countedRss(entries: ProcEntry[], inTrees: Set<number>): number {
    const uids = new Set(this.deps.countedUids);
    return entries.filter((entry) => uids.has(entry.uid) && !inTrees.has(entry.pid)).reduce((sum, entry) => sum + entry.rssBytes, 0);
  }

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

  private unlistedCoordinators(entries: ProcEntry[], listed: Set<number>): ProcEntry[] {
    const uids = new Set(this.deps.coordUids);
    if (this.deps.selfPid === INIT_PID) return [];
    return entries.filter((entry) => uids.has(entry.uid) && entry.ppid === this.deps.selfPid && entry.comm === CLAUDE_COMM && !listed.has(entry.pid));
  }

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
    await withTimeoutFallback(Promise.all(writes).then(() => undefined), CMDLINE_WAIT_MS, undefined);
  }

  private async stopCommand(command: Command, reason: BreachReason, totalRss: number, limits: ResourceLimits, why?: string): Promise<void> {
    const key = keyOf(command.root);
    if (this.stopping.has(key)) return;
    this.pending.set(key, { key, members: command.pids });
    for (const member of command.pids) this.stopping.add(keyOf(member));
    const owner = command.owner;
    const message = breachMessage(reason, { commandRssBytes: command.rssBytes, totalRssBytes: totalRss, limits, ageMs: command.root.ageMs, ...(why === undefined ? {} : { why }) });
    const [line, notified] = await Promise.all([this.cmdlineBounded(command.root), this.notifyBounded(command.root, message)]);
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
        command: maskCommandSecrets(line).slice(0, MAX_COMMAND_CHARS),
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
    const line = await withTimeoutFallback(read, CMDLINE_WAIT_MS, '');
    return line === '' ? entry.comm : line;
  }

  private async notifyBounded(entry: ProcEntry, message: string): Promise<boolean> {
    const sent = this.deps.notify(entry.pid, entry.uid, message).then(() => true, () => false);
    return withTimeoutFallback(sent, this.notifyWaitMs, false);
  }

  private async escalateLater(key: string, owner: GuardRoot | undefined, rootPid: number, reason: BreachReason): Promise<void> {
    await sleep(this.killGraceMs);
    const pending = this.pending.get(key);
    this.pending.delete(key);
    if (pending === undefined) return;
    try {
      const entries = await this.deps.proc.list();
      const alive = new Map(entries.map((entry) => [keyOf(entry), entry]));
      const children = childrenOf(entries);
      const targets = killTargets(pending.members, alive, children);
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

  private safeRecord(event: NewEvent): void {
    try {
      this.deps.record(event);
    } catch {}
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

function killTargets(members: ProcEntry[], alive: Map<string, ProcEntry>, children: Map<number, ProcEntry[]>): Map<number, ProcEntry> {
  const targets = new Map<number, ProcEntry>();
  for (const member of members) {
    const current = alive.get(keyOf(member));
    if (current === undefined) continue;
    for (const entry of subtree(current, children, undefined).pids) targets.set(entry.pid, entry);
  }
  return targets;
}

function addPids(into: Set<number>, command: Command): void {
  for (const member of command.pids) into.add(member.pid);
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

export const BULLPEN_HEADROOM_BYTES = 512 * MIB;
export const MIN_MEMORY_CAP_BYTES = 512 * MIB;
const CGROUP_MEMORY_MAX = '/sys/fs/cgroup/memory.max';

export interface MemoryLimit {
  bytes: number;
  source: 'cgroup' | 'host';
}

export async function containerMemoryLimit(read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8'), hostBytes: number = totalmem()): Promise<MemoryLimit> {
  try {
    const raw = (await read(CGROUP_MEMORY_MAX)).trim();
    const value = Number(raw);
    if (raw !== 'max' && Number.isSafeInteger(value) && value > 0 && value < hostBytes) return { bytes: value, source: 'cgroup' };
  } catch {}
  return { bytes: hostBytes, source: 'host' };
}

export function memoryCapBytes(explicitMiB: number | undefined, limitBytes: number): number {
  const derived = Math.max(limitBytes - BULLPEN_HEADROOM_BYTES, MIN_MEMORY_CAP_BYTES);
  return explicitMiB === undefined ? derived : Math.min(explicitMiB * MIB, derived);
}

export { parseProcEntry } from './proc-ops.js';

const WORKER_SCAN_TIMEOUT_MS = 5_000;
const WORKER_CALL_TIMEOUT_MS = 1_000;
const MAX_STUCK_WORKERS = 3;
const PROC_WORKER_URL = new URL('./proc-worker.js', import.meta.url);

type WorkerRequest = { op: 'list' } | { op: 'cmdline'; pid: number } | { op: 'treeCpu'; pid: number } | { op: 'oom'; pid: number; startTicks: number; value: number };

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

  private abandon(target: Worker): void {
    if (this.worker !== target) return;
    this.worker = undefined;
    this.stuck += 1;
    this.failAll(target, new Error(`${this.name} /proc worker abandoned`));
    void target.terminate().finally(() => {
      this.stuck -= 1;
    });
  }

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
    created.unref();
    this.worker = created;
    return created;
  }
}

export function createWorkerProcSource(workerUrl: URL = PROC_WORKER_URL): ProcSource {
  const poll = new BoundedWorker(workerUrl, 'poll');
  const aux = new BoundedWorker(workerUrl, 'aux');
  return {
    async list() {
      return (await poll.call({ op: 'list' }, WORKER_SCAN_TIMEOUT_MS)) as ProcEntry[];
    },
    async cmdline(pid) {
      return (await aux.call({ op: 'cmdline', pid }, WORKER_CALL_TIMEOUT_MS)) as string;
    },
    signal(pid, signal) {
      try {
        process.kill(pid, signal);
      } catch {}
    },
    async setOomScoreAdj(pid, startTicks, value) {
      await aux.call({ op: 'oom', pid, startTicks, value }, WORKER_CALL_TIMEOUT_MS);
    },
  };
}

export const realProcSource: ProcSource = createWorkerProcSource();

const traceWorker = new BoundedWorker(PROC_WORKER_URL, 'trace');

export async function readTreeCpuMs(pid: number): Promise<number | undefined> {
  return (await traceWorker.call({ op: 'treeCpu', pid }, WORKER_SCAN_TIMEOUT_MS)) as number | undefined;
}

const NOTIFY_TIMEOUT_SECONDS = 2;

export function notifyCommand(pid: number, message: string): string[] {
  return ['timeout', '-s', 'KILL', String(NOTIFY_TIMEOUT_SECONDS), 'sh', '-c', 'printf "\\n%s\\n" "$1" 2>/dev/null >> "/proc/$2/fd/2" || printf "\\n%s\\n" "$1" >> "/proc/$2/fd/1"', 'sh', message, String(pid)];
}
