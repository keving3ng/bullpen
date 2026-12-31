import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createRunReports } from './run-report.js';
import type { RunReports, RunReportsDeps } from './run-report.js';
import { createWorkbenchRunReporter, WorkbenchError } from '../clients/workbench.js';
import type { AgentRunReport, CreateTicketInput } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { createUsageRowSink, unknownUsage } from '../usage/usage-rows.js';
import { quietRetries } from '../quiet-retries.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';
import type { WorkbenchOutbox } from '../workbench-outbox.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { DIAGNOSTIC_RECURRENCE_THRESHOLD, escalateIfRecurring, recordRunDiagnostic, recoverableWorkOf, safeCommandSummary } from './run-diagnostic.js';
import type { EscalationDeps, RunDiagnostic } from './run-diagnostic.js';

const REPORTED = { runKey: 'run-9', taskId: 'BENCH-1', turns: 4, toolCalls: 7, outcome: 'succeeded', durationSeconds: 12.5, startedAt: 1797000000 };
const STARTED_MS = REPORTED.startedAt * 1000;

function workbenchRuns(answers: Array<Error | undefined> = []): { held: Map<string, AgentRunReport>; posts: AgentRunReport[]; reporter: RunReportsDeps['reporter'] } {
  const held = new Map<string, AgentRunReport>();
  const posts: AgentRunReport[] = [];
  const fetchAs = (agent: string): typeof fetch => async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const report = { runKey: body['run_key'], taskId: body['task_id'], turns: body['turns'], toolCalls: body['tool_calls'], outcome: body['outcome'], durationSeconds: body['duration_seconds'], startedAt: body['started_at'] } as AgentRunReport;
    posts.push(report);
    const key = `${agent}/${report.runKey}`;
    const known = held.has(key);
    const answer = answers.shift();
    if (answer instanceof WorkbenchError) return new Response('{"error":"refused"}', { status: answer.status });
    if (!known) held.set(key, report);
    if (answer !== undefined) throw answer;
    return new Response('{}', { status: known ? 409 : 201 });
  };
  return { held, posts, reporter: (agent) => createWorkbenchRunReporter({ baseUrl: 'https://wb.test', agent, fetch: fetchAs(agent) }) };
}

function reportsOn(db: DatabaseSync, reporter: RunReportsDeps['reporter'], errors: string[] = [], outbox = createWorkbenchOutbox(quietRetries(db))): RunReports & Pick<WorkbenchOutbox, 'flush'> {
  const reports = createRunReports({ db, outbox, reporter, onError: (message) => { errors.push(message); }, now: () => new Date(STARTED_MS) });
  return { ...reports, flush: () => outbox.flush() };
}

function finishRun(reports: RunReports, runId = 'run-9', agent = 'coord-a'): void {
  reports.open({ runId, agent, ticketId: 'BENCH-1', startedAtMs: STARTED_MS });
  reports.checkpoint(runId, { turns: 4, toolCalls: 7, atMs: STARTED_MS + 12_500 });
  reports.close(runId, 'succeeded');
}

test('BULLPEN-222: a report whose answer was lost is replayed after a restart with the same key and numbers, and counts once', async () => {
  const db = openDatabase(':memory:');
  const errors: string[] = [];
  const workbench = workbenchRuns([new TypeError('fetch failed')]);
  const before = reportsOn(db, workbench.reporter, errors);
  finishRun(before);
  await before.flush();
  assert.equal(errors.length > 0, true, 'the lost answer is told');
  const after = reportsOn(db, workbench.reporter, errors);
  after.checkpoint('run-9', { turns: 99, toolCalls: 99, atMs: STARTED_MS + 9_000_000 });
  after.close('run-9', 'failed');
  await after.flush();
  assert.equal(workbench.posts.length >= 2, true, 'posted again');
  for (const post of workbench.posts) assert.deepEqual(post, REPORTED);
  assert.deepEqual([...workbench.held], [['coord-a/run-9', REPORTED]]);
  const settled = workbench.posts.length;
  await after.flush();
  assert.equal(workbench.posts.length, settled, 'the 409 settled it: not posted again');
});

test('BULLPEN-222: a report Workbench refuses for good is not sent again and holds up no other; a passing error is retried', async () => {
  const cases: Array<[number, number]> = [[400, 1], [503, 2]];
  for (const [status, posts] of cases) {
    const workbench = workbenchRuns([new WorkbenchError('no', status)]);
    const reports = reportsOn(openDatabase(':memory:'), workbench.reporter);
    finishRun(reports);
    await reports.flush();
    finishRun(reports, 'run-10', 'coord-b');
    await reports.flush();
    assert.equal(workbench.held.has('coord-b/run-10'), true, String(status));
    assert.equal(workbench.posts.filter((post) => post.runKey === 'run-9').length, posts, String(status));
  }
});

test('BULLPEN-222: a clock that runs backwards reports no duration, never a negative one', async () => {
  const workbench = workbenchRuns();
  const reports = reportsOn(openDatabase(':memory:'), workbench.reporter);
  reports.open({ runId: 'run-9', agent: 'coord-a', ticketId: 'BENCH-1', startedAtMs: STARTED_MS });
  reports.checkpoint('run-9', { turns: 0, toolCalls: 0, atMs: STARTED_MS - 1000 });
  reports.close('run-9', 'failed');
  await reports.flush();
  assert.equal(workbench.posts[0]?.durationSeconds, 0);
});

test('BULLPEN-382: a report and a usage row share one outbox: either one sends what an outage held back of the other, once, and neither blocks the other', async () => {
  const db = openDatabase(':memory:');
  const outbox = createWorkbenchOutbox(quietRetries(db));
  const lost = new TypeError('fetch failed');
  const workbench = workbenchRuns([lost]);
  const reports = reportsOn(db, workbench.reporter, [], outbox);
  let usageDown = false;
  const usagePosts: string[] = [];
  const usageRows = createUsageRowSink({
    db, outbox, now: () => new Date(STARTED_MS),
    poster: { async post(row) { if (usageDown) throw lost; usagePosts.push(row.key); return 'taken'; } },
  });
  const record = (key: string): void => usageRows.record({
    key, sessionId: key, ticketId: 'BENCH-1', source: 'coordinator', runId: 'run-9', attempt: 1, chosenModel: null, ...unknownUsage(), flags: [], recordedAt: new Date(STARTED_MS).toISOString(),
  });
  const settle = async (): Promise<void> => { await new Promise((resolve) => { setImmediate(resolve); }); };
  finishRun(reports);
  await settle();
  assert.equal(workbench.posts.length, 1, 'the outage held the report back');
  record('usage-1');
  await settle();
  assert.deepEqual([workbench.posts.length, usagePosts], [2, ['usage-1']], 'the next usage row sends the report too');
  usageDown = true;
  record('usage-2');
  await settle();
  usageDown = false;
  finishRun(reports, 'run-10');
  await settle();
  assert.deepEqual(usagePosts, ['usage-1', 'usage-2'], 'the next report sends the usage row too');
  usageDown = true;
  record('usage-3');
  finishRun(reports, 'run-11');
  await settle();
  assert.deepEqual([...workbench.held.keys()], ['coord-a/run-9', 'coord-a/run-10', 'coord-a/run-11'], 'a usage outage holds up no report');
  assert.equal(workbench.posts.length, 4, 'each report once after the outage');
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
