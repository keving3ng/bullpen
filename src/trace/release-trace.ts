import type { DatabaseSync } from 'node:sqlite';
import { LOOP_TRACE, spansOf } from './spans.js';
import type { Span } from './spans.js';

const COMPUTING_SHARE = 0.5;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SECOND_MS = 1000;
const PERCENT = 100;
const SHORT_COMMIT = 12;
const RELEASES_SHOWN = 3;

export type StepKind = 'waiting' | 'computing' | 'unmeasured';

export interface TraceStep {
  label: string;
  kind: StepKind;
  startMs: number;
  endMs: number;
  cpuMs?: number;
}

export type ProfileAnswer = 'yes' | 'no' | 'unknown';

export interface ReleaseTrace {
  commit: string;
  changes: number;
  startMs: number;
  endMs: number;
  steps: TraceStep[];
  totals: Record<StepKind, number>;
  largest: string;
  profile: ProfileAnswer;
  evidence: string;
}

export interface LoopStep {
  label: string;
  runs: number;
  totalMs: number;
  medianMs: number;
  longestMs: number;
  cpuMs: number;
}

export interface LoopTrace {
  windowMs: number;
  busyMs: number;
  cpuMs: number;
  steps: LoopStep[];
  profile: ProfileAnswer;
  evidence: string;
}

const RELEASE_LABELS: Record<string, string> = {
  copy: 'Copying the new version',
  install: 'Installing its packages',
  tests: 'Running the whole test suite',
  review: 'The AI reviewer reading the change',
  swap_wait: 'Waiting for running agents to finish',
  find_culprit: 'Finding which change broke a test',
};

const OUTSIDE_STEPS: readonly string[] = ['review', 'swap_wait'];

const LOOP_LABELS: Record<string, string> = {
  release_look: 'Checking whether to release',
  unblock: 'Unblocking tickets whose prerequisites are done',
  handoffs: 'Checking hand-offs',
  ordering: 'Working out ticket order',
  answers: 'Applying Kevin\'s start answers',
  collect: 'Reading tickets, services and checks',
  start: 'Starting agents',
  ask: 'Asking about protected tickets',
  leon: 'Leon reading the news',
};

const WAIT_STAGES: Record<string, string> = {
  release_waiting: 'Waiting for running agents to finish',
  release_no_test_memory: 'Waiting for enough memory to test',
  release_pacer_denied: 'Waiting for Claude usage to free up',
  release_no_credential: 'Waiting for a Claude sign-in',
};

const WAIT_GATES: Record<string, string> = {
  retry_window: 'Waiting for the next try',
  autonomy: 'Paused by Kevin',
  sprint_batch: 'Collecting changes during a sprint',
};

const SUBMITTED_STAGE = 'release_submitted';
const GATE_STAGE = 'release_gate';
const FAILED_TRY = 'An earlier try that did not ship';
const BUILDING = 'Keg building and testing the new version';
const SWAPPING = 'The rest of the way to live: approval if asked, starting, health watch, closing tickets';
const UNTIMED = 'Tests, review, agents finishing and Keg\'s build (not timed apart)';

interface Mark {
  atMs: number;
  label: string | undefined;
}

interface Attempt {
  id: string;
  head: string;
  changes: number;
  state: string;
  startMs: number;
  endMs: number;
}

interface StageEvent {
  atMs: number;
  stage: string;
  gate: string;
  release: string;
}

function isComputing(wallMs: number, cpuMs: number): boolean {
  return cpuMs >= wallMs * COMPUTING_SHARE;
}

function kindOf({ step, startMs, endMs, cpuMs }: Span): StepKind {
  if (OUTSIDE_STEPS.includes(step)) return 'waiting';
  if (cpuMs === undefined) return 'unmeasured';
  return isComputing(endMs - startMs, cpuMs) ? 'computing' : 'waiting';
}

function attemptsSince(db: DatabaseSync, startedAt: string): Attempt[] {
  return db.prepare("SELECT id, head, tickets, state, started_at, ended_at FROM self_releases WHERE ended_at IS NOT NULL AND started_at >= ? AND anchor != '' ORDER BY started_at, rowid").all(startedAt).map((row) => ({
    id: String(row['id']),
    head: String(row['head']),
    changes: (JSON.parse(String(row['tickets'])) as unknown[]).length,
    state: String(row['state']),
    startMs: Date.parse(String(row['started_at'])),
    endMs: Date.parse(String(row['ended_at'])),
  }));
}

function stageEvents(db: DatabaseSync, sinceMs: number): StageEvent[] {
  const stages = [SUBMITTED_STAGE, GATE_STAGE, ...Object.keys(WAIT_STAGES)];
  return db.prepare(`SELECT ts, json_extract(payload, '$.stage') AS stage, json_extract(payload, '$.gate') AS gate, json_extract(payload, '$.release') AS release
    FROM events WHERE kind = 'deploy' AND ts >= ? AND json_extract(payload, '$.stage') IN (${stages.map(() => '?').join(', ')}) ORDER BY id`).all(new Date(sinceMs).toISOString(), ...stages).map((row) => ({
    atMs: Date.parse(String(row['ts'])),
    stage: String(row['stage']),
    gate: String(row['gate'] ?? ''),
    release: String(row['release'] ?? ''),
  }));
}

function waitLabel({ stage, gate }: StageEvent): string | undefined {
  if (stage !== GATE_STAGE) return WAIT_STAGES[stage];
  return gate.startsWith('keg_') ? 'Waiting for Keg to be free' : WAIT_GATES[gate];
}

function waitsBefore(release: Attempt, previousEndMs: number, tries: readonly Attempt[], events: readonly StageEvent[]): TraceStep[] {
  const before = ({ atMs }: { atMs: number }): boolean => atMs >= previousEndMs && atMs < release.startMs;
  const insideTry = ({ atMs }: StageEvent): boolean => tries.some((each) => atMs >= each.startMs && atMs < each.endMs);
  const marks: Mark[] = [
    ...events.filter((event) => event.stage !== SUBMITTED_STAGE && before(event) && !insideTry(event)).map((event) => ({ atMs: event.atMs, label: waitLabel(event) })),
    ...tries.map((each) => ({ atMs: each.endMs, label: undefined })).filter(before),
  ].sort((one, other) => one.atMs - other.atMs);
  const waits = marks.flatMap(({ atMs, label }, index): TraceStep[] => {
    const nextTry = tries.find((each) => each.startMs >= atMs)?.startMs ?? release.startMs;
    const endMs = Math.min(marks[index + 1]?.atMs ?? release.startMs, nextTry);
    return label === undefined || endMs <= atMs ? [] : [{ label, kind: 'waiting', startMs: atMs, endMs }];
  });
  const failed = tries.map((each): TraceStep => ({ label: FAILED_TRY, kind: 'unmeasured', startMs: each.startMs, endMs: each.endMs }));
  return [...waits, ...failed].sort((one, other) => one.startMs - other.startMs);
}

function merged(spans: readonly Span[]): Span[] {
  const byStep = new Map<string, Span>();
  for (const span of spans) {
    const known = byStep.get(span.step);
    const cpuMs = known === undefined ? span.cpuMs : span.cpuMs === undefined || known.cpuMs === undefined ? undefined : known.cpuMs + span.cpuMs;
    byStep.set(span.step, { step: span.step, startMs: known?.startMs ?? span.startMs, endMs: Math.max(known?.endMs ?? 0, span.endMs), cpuMs });
  }
  return [...byStep.values()];
}

function stepsInside(db: DatabaseSync, release: Attempt, events: readonly StageEvent[]): TraceStep[] {
  const submittedMs = events.find((event) => event.stage === SUBMITTED_STAGE && event.release === release.id)?.atMs ?? release.endMs;
  const spans = merged(spansOf(db, release.id));
  if (spans.length === 0) {
    return [
      { label: UNTIMED, kind: 'unmeasured', startMs: release.startMs, endMs: submittedMs },
      { label: SWAPPING, kind: 'waiting', startMs: submittedMs, endMs: release.endMs },
    ];
  }
  const timed = spans.map((span): TraceStep => ({ label: RELEASE_LABELS[span.step] ?? span.step, kind: kindOf(span), startMs: span.startMs, endMs: span.endMs, ...(span.cpuMs === undefined ? {} : { cpuMs: span.cpuMs }) }));
  const sentMs = spans.find(({ step }) => step === 'swap_wait')?.endMs;
  if (sentMs === undefined) return timed;
  return [
    ...timed,
    { label: BUILDING, kind: 'waiting', startMs: sentMs, endMs: submittedMs },
    { label: SWAPPING, kind: 'waiting', startMs: submittedMs, endMs: release.endMs },
  ];
}

function totalsOf(steps: readonly TraceStep[], startMs: number, endMs: number): Record<StepKind, number> {
  const totals: Record<StepKind, number> = { waiting: 0, computing: 0, unmeasured: 0 };
  const edges = [...new Set([startMs, endMs, ...steps.flatMap((step) => [step.startMs, step.endMs])])].sort((one, other) => one - other);
  edges.slice(1).forEach((edgeMs, index) => {
    const fromMs = edges[index] ?? edgeMs;
    const running = steps.filter((step) => step.startMs <= fromMs && step.endMs >= edgeMs).map(({ kind }) => kind);
    const kind = running.includes('computing') ? 'computing' : running.length === 0 || running.includes('unmeasured') ? 'unmeasured' : 'waiting';
    totals[kind] += edgeMs - fromMs;
  });
  return totals;
}

function durationOf(step: TraceStep): number {
  return step.endMs - step.startMs;
}

function longest(steps: readonly TraceStep[]): TraceStep | undefined {
  return [...steps].sort((one, other) => durationOf(other) - durationOf(one))[0];
}

function timeWords(ms: number): string {
  if (ms < SECOND_MS) return `${Math.round(ms)} ms`;
  if (ms < MINUTE_MS) return `${Math.round(ms / SECOND_MS)} s`;
  const minutes = Math.round(ms / MINUTE_MS);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function judge(steps: readonly TraceStep[], wallMs: number): Pick<ReleaseTrace, 'largest' | 'profile' | 'evidence'> {
  const top = longest(steps);
  if (top === undefined) return { largest: '', profile: 'unknown', evidence: 'No step of this release was recorded.' };
  const share = Math.round((durationOf(top) / wallMs) * PERCENT);
  const size = `${timeWords(durationOf(top))}, ${share}% of the release`;
  if (top.kind === 'unmeasured') return { largest: top.label, profile: 'unknown', evidence: `The longest stretch (${size}) was not timed step by step, so this release cannot say.` };
  const busiest = longest(steps.filter(({ kind }) => kind === 'computing'));
  const cpu = (step: TraceStep): string => `${timeWords(step.cpuMs ?? 0)} of processor time in ${timeWords(durationOf(step))}`;
  if (top.kind === 'computing') return { largest: top.label, profile: 'yes', evidence: `The largest step (${size}) is busy computing: ${cpu(top)}.` };
  const untimed = longest(steps.filter(({ kind }) => kind === 'unmeasured'));
  const none = untimed === undefined ? 'No step was busy computing.' : `Computing can only hide in the ${timeWords(durationOf(untimed))} that was not timed step by step, which is shorter.`;
  const computing = busiest === undefined ? none : `The longest computing step is "${busiest.label}": ${cpu(busiest)}.`;
  return { largest: top.label, profile: 'no', evidence: `The largest step (${size}) is waiting, which a processor profile cannot show. ${computing}` };
}

function traceOf(db: DatabaseSync, release: Attempt, previousEndMs: number, tries: readonly Attempt[], events: readonly StageEvent[]): ReleaseTrace {
  const steps = [...waitsBefore(release, previousEndMs, tries, events), ...stepsInside(db, release, events)].filter((step) => durationOf(step) > 0);
  const startMs = Math.min(release.startMs, ...steps.map((step) => step.startMs));
  return { commit: release.head.slice(0, SHORT_COMMIT), changes: release.changes, startMs, endMs: release.endMs, steps, totals: totalsOf(steps, startMs, release.endMs), ...judge(steps, release.endMs - startMs) };
}

export function releaseTraces(db: DatabaseSync): ReleaseTrace[] {
  const starts = db.prepare("SELECT started_at FROM self_releases WHERE state = 'succeeded' ORDER BY started_at DESC LIMIT ?").all(RELEASES_SHOWN + 1).map((row) => String(row['started_at']));
  const oldest = starts.at(-1);
  if (oldest === undefined) return [];
  const attempts = attemptsSince(db, oldest);
  const events = stageEvents(db, Date.parse(oldest));
  const live = attempts.filter(({ state }) => state === 'succeeded');
  const traces = live.map((release, index) => {
    const previous = live[index - 1];
    const tries = previous === undefined ? [] : attempts.filter((each) => each.state !== 'succeeded' && each.startMs >= previous.endMs && each.startMs < release.startMs);
    return traceOf(db, release, previous?.endMs ?? release.startMs, tries, events);
  });
  return traces.reverse().slice(0, RELEASES_SHOWN);
}

function loopStep(step: string, spans: readonly Span[]): LoopStep {
  const lengths = spans.map(({ startMs, endMs }) => endMs - startMs).sort((one, other) => one - other);
  return {
    label: LOOP_LABELS[step] ?? step,
    runs: spans.length,
    totalMs: lengths.reduce((sum, ms) => sum + ms, 0),
    medianMs: lengths[Math.floor(lengths.length / 2)] ?? 0,
    longestMs: lengths.at(-1) ?? 0,
    cpuMs: spans.reduce((sum, { cpuMs }) => sum + (cpuMs ?? 0), 0),
  };
}

export function loopTrace(db: DatabaseSync, now: Date): LoopTrace | undefined {
  const sinceMs = now.getTime() - DAY_MS;
  const spans = spansOf(db, LOOP_TRACE, sinceMs);
  const first = spans[0];
  if (first === undefined) return undefined;
  const names = [...new Set(spans.map(({ step }) => step))];
  const steps = names.map((name) => loopStep(name, spans.filter(({ step }) => step === name))).sort((one, other) => other.totalMs - one.totalMs);
  const busyMs = steps.reduce((sum, { totalMs }) => sum + totalMs, 0);
  const cpuMs = steps.reduce((sum, step) => sum + step.cpuMs, 0);
  const windowMs = now.getTime() - Math.max(sinceMs, first.startMs);
  const top = steps[0];
  const computing = top !== undefined && isComputing(top.totalMs, top.cpuMs);
  const evidence = `Its largest step, "${top?.label ?? ''}", took ${timeWords(top?.totalMs ?? 0)} and used at most ${timeWords(top?.cpuMs ?? 0)} of processor time.`;
  return { windowMs, busyMs, cpuMs, steps, profile: computing ? 'yes' : 'no', evidence };
}
