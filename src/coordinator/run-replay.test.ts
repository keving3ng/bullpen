import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { insertAgentRun, listStoredAgentRecords, readThroughOf, saveAgentRecords } from '../store/agent-runs.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createUsageRowSink } from '../usage/usage-rows.js';
import { quietRetries } from '../quiet-retries.js';
import { createWorkbenchOutbox } from '../workbench-outbox.js';
import { recordReadings } from '../usage/readings.js';
import type { LineSink } from './line-fold.js';
import type { AgentRecordBody } from './reporter/contract.js';
import { FirstCall } from './first-call.js';
import { OpenToolCalls } from './open-tool-calls.js';
import { RunCommands } from './run-commands.js';
import { replayAttempt } from './run-replay.js';
import { RunUsage } from './run-usage.js';
import type { RunOutcome } from './stream.js';
import { SuiteRuns } from './suite-runs.js';

const RUN_ID = 'run-1';
const START_MS = Date.parse('2026-12-26T12:00:00.000Z');
const PROJECT: ProjectConfig = {
  name: 'overpour',
  kind: 'code',
  workbenchProject: 'pour',
  repo: 'https://github.com/keving3ng/overpour.git',
  testCommand: ['npm', 'test'],
  deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] },
};

function toolUse(id: string, name: string, input: Record<string, string>): AgentRecordBody {
  const message = { id: `message-${id}`, model: 'claude-sonnet-5-6', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', id, name, input }] };
  return { kind: 'line', text: JSON.stringify({ type: 'assistant', session_id: 'session-1', message }) };
}

function toolResult(id: string, content: string, isError = false): AgentRecordBody {
  return { kind: 'line', text: JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } }) };
}

const RECORDED: AgentRecordBody[] = [
  toolUse('agent', 'Agent', { prompt: 'look' }),
  toolResult('agent', 'done'),
  toolUse('suite-1', 'Bash', { command: 'npm test' }),
  toolResult('suite-1', '✖ pours once\nℹ pass 1\nℹ fail 1', true),
  toolUse('edit', 'Edit', { file_path: 'web/app.css' }),
  { kind: 'line', text: '' },
  toolUse('suite-2', 'Bash', { command: 'npm test' }),
  toolResult('suite-2', 'ℹ pass 2\nℹ fail 0'),
  toolUse('ship', 'Bash', { command: 'git commit -m pour && git push && npm run deploy' }),
  { kind: 'line', text: JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: 1_798_300_000 } }) },
  { kind: 'line', text: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 1.25, num_turns: 7, session_id: 'session-1' }) },
  { kind: 'exit', code: 1, stderrTail: 'late warning' },
];

const RETRIED: AgentRecordBody[] = [
  toolUse('suite-3', 'Bash', { command: 'npm test' }),
  toolResult('suite-3', 'ℹ pass 2\nℹ fail 0'),
  { kind: 'line', text: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.5, num_turns: 2, session_id: 'session-2' }) },
  { kind: 'exit', code: 0, stderrTail: '' },
];

const ATTEMPTS = [{ agentRunId: 'agent-1', records: RECORDED }, { agentRunId: 'agent-2', records: RETRIED }];
const TOTAL = RECORDED.length + RETRIED.length;

interface Replayed {
  outcomes: Array<RunOutcome | undefined>;
  state: unknown;
}

interface Bullpen {
  db: DatabaseSync;
  save: (through: number) => void;
  replay: () => Replayed;
}

function bullpen(): Bullpen {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = (): Date => new Date(START_MS);
  for (const { agentRunId } of ATTEMPTS) insertAgentRun(db, agentRunId, `sha256:${'a'.repeat(64)}`, now());
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'overpour', 'POUR-3', 0, 'running', ?)").run(RUN_ID, now().toISOString());
  const stream = ATTEMPTS.flatMap(({ agentRunId, records }) => records.map((body, index) => ({ agentRunId, body, seq: index + 1 })));
  let saved = 0;
  const save = (through: number): void => {
    for (const [index, { agentRunId, body, seq }] of stream.slice(saved, through).entries()) {
      const records = [{ seq, json: JSON.stringify({ ...body, seq }) }];
      saveAgentRecords(db, agentRunId, { records, ackedThrough: seq, exited: body.kind === 'exit', receivedAt: new Date(START_MS + (saved + index) * 1_000) });
    }
    saved = Math.max(saved, through);
  };
  const event = (kind: Parameters<LineSink['event']>[0]['kind'], payload: Record<string, unknown>): void => {
    appendEvent(db, redactor, { actor: 'test', kind, payload });
  };
  const sink: LineSink = {
    event: (parsed) => event(parsed.kind, parsed.payload),
    notice: event,
    visualEdit: (path) => event('model_choice', { path }),
    readings: (readings) => recordReadings(db, readings),
    checkpoint: () => {},
  };
  const replay = (): Replayed => {
    const usage = new RunUsage({ db, usageRows: createUsageRowSink({ db, outbox: createWorkbenchOutbox(quietRetries(db)), poster: undefined, now }), now }, { runId: RUN_ID, ticketId: 'POUR-3', budgetUsd: 5 });
    const target = {
      lastOutputAtMs: 0, lastMilestone: undefined, lastCommand: undefined, deployCommandsSeen: 0, visualSwitch: undefined,
      outputCutShort: false, commands: new RunCommands(), suiteRuns: new SuiteRuns('test runner'), toolCalls: new OpenToolCalls(), firstCall: new FirstCall(), usage,
    };
    const context = { runId: RUN_ID, project: PROJECT, activeRuns: 1, model: 'claude-sonnet-5-6', ending: false };
    const started = ATTEMPTS.filter(({ agentRunId }) => listStoredAgentRecords(db, agentRunId).length > 0);
    const outcomes = started.map(({ agentRunId }) => replayAttempt({ db, redactor, now }, target, context, { agentRunId, grantedUsd: 5, offSubscription: false }, sink));
    const { commands, suiteRuns, usage: spent, ...progress } = target;
    const state = { ...progress, finishesFirst: commands.finishesFirst(), unsafe: commands.notKnownSafe(), suiteRuns, spentUsd: spent.spentUsd, turns: spent.tally().turns, toolCalls: spent.tally().toolCalls };
    return { outcomes, state };
  };
  return { db, save, replay };
}

function runRow(db: DatabaseSync): unknown {
  return { ...db.prepare('SELECT cost_usd, cost_complete FROM runs').get() };
}

function written(db: DatabaseSync): unknown {
  return {
    events: db.prepare('SELECT kind, payload FROM events ORDER BY id').all(),
    usageRows: db.prepare('SELECT * FROM usage_rows ORDER BY key').all(),
    windows: db.prepare('SELECT * FROM usage_windows ORDER BY window').all(),
    run: runRow(db),
    readThrough: ATTEMPTS.map(({ agentRunId }) => readThroughOf(db, agentRunId)),
  };
}

function uninterrupted(): { result: Replayed; written: unknown } {
  const whole = bullpen();
  whole.save(TOTAL);
  return { result: whole.replay(), written: written(whole.db) };
}

test('BULLPEN-525: a run replayed from any point ends with the same result and writes each event once', () => {
  const whole = uninterrupted();
  assert.deepEqual(whole.result.outcomes, [{ kind: 'error', message: 'claude exited with code 1' }, { kind: 'ok' }]);
  for (let stoppedAfter = 0; stoppedAfter <= TOTAL; stoppedAfter += 1) {
    const restarted = bullpen();
    restarted.save(stoppedAfter);
    restarted.replay();
    restarted.save(TOTAL);
    assert.deepEqual(restarted.replay(), whole.result, `stopped after record ${stoppedAfter}`);
    assert.deepEqual(written(restarted.db), whole.written, `stopped after record ${stoppedAfter}`);
  }
});

test('BULLPEN-684: each call ends with its time and failure, matched to its start; one still open at the end of the attempt is unfinished', () => {
  const run = bullpen();
  run.save(TOTAL);
  run.replay();
  const events = listEvents(run.db, 0, 100);
  const started = events.filter(({ kind }) => kind === 'tool_use' || kind === 'subagent_start').map(({ payload }) => [payload['callId'], payload['name'], payload['runId']]);
  const ends = events.filter(({ kind }) => kind === 'tool_end').map(({ payload }) => payload);
  const end = (callId: string, name: string, durationMs: number | null, failed: boolean | null): unknown => ({ callId, name, runId: RUN_ID, finished: durationMs !== null, durationMs, failed });
  assert.deepEqual(ends, [
    end('agent', 'Agent', 1_000, false), end('suite-1', 'Bash', 1_000, true), end('suite-2', 'Bash', 1_000, false),
    end('edit', 'Edit', null, null), end('ship', 'Bash', null, null), end('suite-3', 'Bash', 1_000, false),
  ]);
  assert.deepEqual(new Set(started.map(String)), new Set(ends.map(({ callId, name, runId }) => String([callId, name, runId]))));
});

test('BULLPEN-525: a replay during a later attempt leaves the run cost marked incomplete', () => {
  const restarted = bullpen();
  restarted.save(RECORDED.length + 1);
  restarted.replay();
  restarted.replay();
  assert.deepEqual(runRow(restarted.db), { cost_usd: 1.25, cost_complete: 0 });
});

test('BULLPEN-525: a death between writing a record’s effects and its read position writes neither', () => {
  const whole = uninterrupted();
  for (let failing = 1; failing <= RECORDED.length; failing += 1) {
    const restarted = bullpen();
    restarted.save(TOTAL);
    restarted.db.exec(`CREATE TRIGGER die BEFORE UPDATE OF read_through ON agent_runs WHEN NEW.id = 'agent-1' AND NEW.read_through = ${failing} BEGIN SELECT RAISE(ABORT, 'died'); END`);
    assert.throws(() => restarted.replay(), /died/);
    assert.equal(readThroughOf(restarted.db, 'agent-1'), failing - 1);
    restarted.db.exec('DROP TRIGGER die');
    assert.deepEqual(restarted.replay(), whole.result, `died at record ${failing}`);
    assert.deepEqual(written(restarted.db), whole.written, `died at record ${failing}`);
  }
});

const ALWAYS_THROWS = [
  { name: 'a line that is not JSON', spoil: (db: DatabaseSync) => db.prepare("UPDATE agent_run_records SET record = 'not json' WHERE run_id = 'agent-1' AND seq = 2").run() },
  { name: 'a line that no longer fits the record contract', spoil: (db: DatabaseSync) => db.prepare(`UPDATE agent_run_records SET record = '{"kind":"other","seq":2}' WHERE run_id = 'agent-1' AND seq = 2`).run() },
  { name: 'one event of a line that can never be written', spoil: (db: DatabaseSync) => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.kind = 'commit' BEGIN SELECT RAISE(ABORT, 'refused'); END") },
  { name: 'a line whose event can never be written', spoil: (db: DatabaseSync) => db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.kind = 'test' BEGIN SELECT RAISE(ABORT, 'refused'); END") },
];

test('BULLPEN-525: a saved record that always throws is warned about once and does not block the replay', () => {
  for (const { name, spoil } of ALWAYS_THROWS) {
    const spoiled = bullpen();
    spoiled.save(TOTAL);
    spoil(spoiled.db);
    const first = spoiled.replay();
    const events = spoiled.db.prepare('SELECT kind, payload FROM events ORDER BY id').all();
    assert.deepEqual(first.outcomes.at(-1), { kind: 'ok' }, name);
    assert.ok(events.some((event) => String(event['payload']).includes('not replayed')), name);
    assert.deepEqual(readThroughOf(spoiled.db, 'agent-1'), RECORDED.length, name);
    assert.ok(events.some((event) => event['kind'] === 'deploy'), name);
    assert.deepEqual(spoiled.replay().state, first.state, name);
    assert.deepEqual(spoiled.db.prepare('SELECT kind, payload FROM events ORDER BY id').all(), events, name);
  }
});
