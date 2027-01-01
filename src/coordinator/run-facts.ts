import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { redactDeep } from '../store/redact.js';
import type { Redactor } from '../store/redact.js';
import { parsedJson } from '../store/run-state.js';
import { CoordinatorResult } from './result.js';

const COMMIT = z.string().regex(/^[0-9a-f]{40}$/);
const UNRESULTED_KINDS = ['blocked', 'limit_hit', 'setup_failed', 'lost_claim', 'stopped', 'shutdown', 'timed_out', 'requeued', 'release_stop', 'healing_blocked'] as const;
const TAKEN = z.boolean();

const DECISION = z.union([
  z.looseObject({ kind: z.literal('done'), result: CoordinatorResult }),
  z.looseObject({ kind: z.enum(UNRESULTED_KINDS) }),
]);

const FACTS = {
  docsRefsBefore: z.array(z.tuple([z.string(), COMMIT])),
  docsGap: z.string().nullable(),
  liveBase: COMMIT,
  prBefore: COMMIT,
  deployOnly: z.strictObject({ commit: COMMIT, jobId: z.string().optional(), merge: z.literal(true).optional() }).nullable(),
  depsReady: z.boolean(),
  assumptionNote: z.string(),
  approvedFingerprint: z.string().nullable(),
  selfStart: z.boolean(),
  overflow: z.strictObject({ provider: z.enum(['anthropic', 'openrouter']), budgetUsd: z.number() }).nullable(),
  coordinatorDecision: DECISION,
  finishingBegun: DECISION,
  pushIntent: z.strictObject({ commit: COMMIT, base: COMMIT, count: z.number(), branch: z.string().optional() }),
  deliveredDecision: DECISION,
  checkedDecision: DECISION,
  finalDecision: DECISION,
  resultWritten: z.boolean(),
  testsPassed: z.boolean(),
  testsFailed: z.boolean(),
  proposalTaken: TAKEN,
  choiceTaken: TAKEN,
  picturesTaken: TAKEN,
};

export type RunFactName = keyof typeof FACTS;

export type RunFactValue<Name extends RunFactName> = z.infer<(typeof FACTS)[Name]>;

export type RunFact<Name extends RunFactName> = { known: true; value: RunFactValue<Name> } | { known: false; saved: boolean; why: string };

export function saveRunFact(db: DatabaseSync, redactor: Redactor, runId: string, name: RunFactName, value: unknown): void {
  const safe = redactDeep(value, (text) => redactor.redact(text));
  db.prepare('INSERT INTO run_facts (run_id, name, value) VALUES (?, ?, ?) ON CONFLICT(run_id, name) DO UPDATE SET value = excluded.value')
    .run(runId, name, JSON.stringify(safe));
}

export function readRunFact<Name extends RunFactName>(db: DatabaseSync, runId: string, name: Name): RunFact<Name> {
  const row = db.prepare('SELECT value FROM run_facts WHERE run_id = ? AND name = ?').get(runId, name);
  if (row === undefined) return { known: false, saved: false, why: `${name} was not saved` };
  const parsed = FACTS[name].safeParse(parsedJson(row['value']));
  if (!parsed.success) return { known: false, saved: true, why: `the saved ${name} cannot be read` };
  return { known: true, value: parsed.data as RunFactValue<Name> };
}

export function testsFailedInRun(db: DatabaseSync, runId: string): boolean {
  const failed = readRunFact(db, runId, 'testsFailed');
  return failed.known && failed.value;
}

export type TestResult = 'passed' | 'failed' | 'unreadable' | 'none';

function testResultOfRun(db: DatabaseSync, runId: string): TestResult {
  if (testsFailedInRun(db, runId)) return 'failed';
  const failed = readRunFact(db, runId, 'testsFailed');
  const passed = readRunFact(db, runId, 'testsPassed');
  if ([failed, passed].some((fact) => !fact.known && fact.saved)) return 'unreadable';
  return passed.known && passed.value ? 'passed' : 'none';
}

export function lastTestResult(db: DatabaseSync, ticketId: string): TestResult {
  const runs = db.prepare('SELECT id FROM runs WHERE ticket = ? ORDER BY started_at DESC, rowid DESC').all(ticketId);
  for (const run of runs) {
    const result = testResultOfRun(db, String(run['id']));
    if (result !== 'none') return result;
  }
  return 'none';
}
