import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentRunReport } from './run-report.js';
import type { CreateTicketInput } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { DIAGNOSTIC_RECURRENCE_THRESHOLD, escalateIfRecurring, recordRunDiagnostic, recoverableWorkOf, safeCommandSummary } from './run-diagnostic.js';
import type { EscalationDeps, RunDiagnostic } from './run-diagnostic.js';

const TALLY = { runId: 'run-9', ticketId: 'BENCH-1', turns: 4, toolCalls: 7, succeeded: true, startedAtMs: 1797000000000, endedAtMs: 1797000012500 };

test('BULLPEN-222: a finished run reports its id as the run key, its counts, a succeeded outcome and seconds', () => {
  assert.deepEqual(agentRunReport(TALLY), {
    runKey: 'run-9', taskId: 'BENCH-1', turns: 4, toolCalls: 7, outcome: 'succeeded', durationSeconds: 12.5, startedAt: 1797000000,
  });
});

test('BULLPEN-222: a run that did not finish done is reported as failed', () => {
  assert.equal(agentRunReport({ ...TALLY, succeeded: false }).outcome, 'failed');
});

test('BULLPEN-222: a clock that runs backwards reports no duration, never a negative one', () => {
  assert.equal(agentRunReport({ ...TALLY, endedAtMs: TALLY.startedAtMs - 1000 }).durationSeconds, 0);
});
const NOW = new Date('2026-12-20T12:00:00Z');
const SECRET = 'sk-live-very-secret-value';

function diagnostic(runId: string, overrides: Partial<RunDiagnostic> = {}): RunDiagnostic {
  return {
    runId, project: 'overpour', ticket: `POUR-${runId}`, kind: 'crash', stage: 'coordinator attempt 2 on opus, after test',
    lastCommand: { known: true, value: 'Bash: npm test' }, reason: `coordinator failed after 2 attempts: claude exited with code ${runId.length}`,
    elapsedSeconds: 42, costUsd: { known: false, why: 'no attempt reported a cost' }, recoverableWork: { known: true, value: 'none: no commits beyond the remote' },
    ...overrides,
  };
}

function harness(): { deps: EscalationDeps; filed: CreateTicketInput[] } {
  const redactor = new Redactor();
  redactor.register(SECRET);
  const filed: CreateTicketInput[] = [];
  return { deps: { db: openDatabase(':memory:'), redactor, now: () => NOW, createTicket: async (input) => { filed.push(input); return undefined; } }, filed };
}

test('BULLPEN-263: the last command summary keeps the command, never its values or a heredoc body', () => {
  const redact = (text: string): string => text.split(SECRET).join('[redacted]');
  const cases: [string, string][] = [
    ['npm test', 'npm test'],
    [`API_KEY=${SECRET} npm run deploy`, 'API_KEY=… npm run deploy'],
    [`curl --token ${SECRET} https://x`, 'curl --token … https://x'],
    [`echo ${SECRET}`, 'echo [redacted]'],
    ["cat <<'EOF' > a.txt\nsecret body\nEOF", "cat <<'EOF' > a.txt…"],
  ];
  for (const [command, expected] of cases) assert.equal(safeCommandSummary(command, redact), expected, command);
});

test('BULLPEN-263: recoverable work names saved commits and says when the work dir was not checked', () => {
  assert.deepEqual(recoverableWorkOf({ kind: 'saved', branches: ['bullpen-saved/POUR-1-r1'], commits: 2, uncommitted: true }, '/w'), { known: true, value: '2 commits (uncommitted changes included) kept on bullpen-saved/POUR-1-r1' });
  assert.equal(recoverableWorkOf(undefined, '/w').known, false, 'unavailable is named, never shown as none');
});

test('BULLPEN-263: a diagnostic is stored redacted once per run id; a repeated finalization stores nothing more', () => {
  const { deps } = harness();
  const leaky = diagnostic('r1', { reason: `push failed with ${SECRET}`, lastCommand: { known: false, why: `token ${SECRET} unreadable` } });
  assert.equal(recordRunDiagnostic(deps.db, deps.redactor, leaky, NOW), true);
  assert.equal(recordRunDiagnostic(deps.db, deps.redactor, diagnostic('r1', { kind: 'timeout' }), NOW), false);
  const events = listEvents(deps.db, 0, 100).filter((event) => event.kind === 'run_diagnostic');
  assert.equal(events.length, 1);
  const stored = JSON.stringify(deps.db.prepare('SELECT * FROM run_diagnostics').all());
  assert.equal(stored.includes(SECRET) || JSON.stringify(events).includes(SECRET), false, 'no secret in the row or the event');
  assert.equal(events[0]?.payload['kind'], 'crash');
  assert.deepEqual(events[0]?.payload['costUsd'], { known: false, why: 'no attempt reported a cost' });
});

test('BULLPEN-263: one cause recurring over runs is one escalation naming every run; another cause is counted apart', async () => {
  const { deps, filed } = harness();
  const runs = Array.from({ length: DIAGNOSTIC_RECURRENCE_THRESHOLD + 1 }, (_, index) => `run${'x'.repeat(index)}`);
  recordRunDiagnostic(deps.db, deps.redactor, diagnostic('other', { kind: 'timeout', reason: 'timed out after 2 h' }), NOW);
  const escalated: boolean[] = [];
  for (const runId of runs) {
    recordRunDiagnostic(deps.db, deps.redactor, diagnostic(runId), NOW);
    escalated.push(await escalateIfRecurring(deps, runId, 'overpour'));
  }
  assert.deepEqual(escalated, [false, false, true, false], 'filed once at the threshold, never again in the window');
  assert.equal(filed.length, 1);
  for (const runId of runs.slice(0, DIAGNOSTIC_RECURRENCE_THRESHOLD)) assert.match(filed[0]?.description ?? '', new RegExp(`run ${runId} `));
  assert.doesNotMatch(filed[0]?.description ?? '', /run other /);
  assert.equal(filed[0]?.status, 'needs_spec');
  assert.match(filed[0]?.idempotencyKey ?? '', /^diagnostic-for:overpour:/);
});
