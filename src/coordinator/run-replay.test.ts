import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { insertAgentRun, readThroughOf, saveAgentRecords } from '../store/agent-runs.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createUsageRowSink } from '../usage/usage-rows.js';
import { recordReadings } from '../usage/readings.js';
import type { LineSink } from './line-fold.js';
import type { AgentRecordBody } from './reporter/contract.js';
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

interface Bullpen {
  db: DatabaseSync;
  save: (through: number) => void;
  replay: () => { outcome: RunOutcome | undefined; state: unknown };
}

function bullpen(): Bullpen {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = (): Date => new Date(START_MS);
  insertAgentRun(db, 'agent-1', `sha256:${'a'.repeat(64)}`, now());
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at) VALUES (?, 'overpour', 'POUR-3', 0, 'running', ?)").run(RUN_ID, now().toISOString());
  let saved = 0;
  const save = (through: number): void => {
    for (const [index, body] of RECORDED.slice(saved, through).entries()) {
      const seq = saved + index + 1;
      const record = { seq, json: JSON.stringify({ ...body, seq }) };
      saveAgentRecords(db, 'agent-1', { records: [record], ackedThrough: seq, exited: body.kind === 'exit', receivedAt: new Date(START_MS + seq * 1_000) });
    }
    saved = Math.max(saved, through);
  };
  const event = (kind: 'warn' | 'error' | Parameters<LineSink['event']>[0]['kind'], payload: Record<string, unknown>): void => {
    appendEvent(db, redactor, { actor: 'test', kind, payload });
  };
  const sink: LineSink = {
    event: (parsed) => event(parsed.kind, parsed.payload),
    notice: event,
    visualEdit: (path) => event('model_choice', { path }),
    readings: (readings) => recordReadings(db, readings),
    checkpoint: () => {},
  };
  const replay = (): ReturnType<Bullpen['replay']> => {
    const usage = new RunUsage({ db, usageRows: createUsageRowSink({ db, poster: undefined, now }), now }, { runId: RUN_ID, ticketId: 'POUR-3', budgetUsd: 5 });
    const target = {
      lastOutputAtMs: 0, lastMilestone: undefined, lastCommand: undefined, deployCommandsSeen: 0, visualSwitch: undefined,
      outputCutShort: false, commands: new RunCommands(), suiteRuns: new SuiteRuns('test runner'), usage,
    };
    const context = { runId: RUN_ID, project: PROJECT, activeRuns: 1, model: 'claude-sonnet-5-6', ending: false };
    const outcome = replayAttempt({ db, redactor, now }, target, context, { agentRunId: 'agent-1', grantedUsd: 5, offSubscription: false }, sink);
    const { commands, suiteRuns, usage: spent, ...progress } = target;
    const state = { ...progress, finishesFirst: commands.finishesFirst(), unsafe: commands.notKnownSafe(), suiteRuns, spentUsd: spent.spentUsd, turns: spent.tally().turns, toolCalls: spent.tally().toolCalls };
    return { outcome, state };
  };
  return { db, save, replay };
}

function written(db: DatabaseSync): unknown {
  return {
    events: db.prepare('SELECT kind, payload FROM events ORDER BY id').all(),
    usageRows: db.prepare('SELECT * FROM usage_rows ORDER BY key').all(),
    windows: db.prepare('SELECT * FROM usage_windows ORDER BY window').all(),
    runs: db.prepare('SELECT cost_usd, cost_complete FROM runs').all(),
    readThrough: readThroughOf(db, 'agent-1'),
  };
}

function uninterrupted(): { result: ReturnType<Bullpen['replay']>; written: unknown } {
  const whole = bullpen();
  whole.save(RECORDED.length);
  return { result: whole.replay(), written: written(whole.db) };
}

test('BULLPEN-525: a run replayed from any point ends with the same result and writes each event once', () => {
  const whole = uninterrupted();
  assert.deepEqual(whole.result.outcome, { kind: 'error', message: 'claude exited with code 1' });
  for (let stoppedAfter = 0; stoppedAfter <= RECORDED.length; stoppedAfter += 1) {
    const restarted = bullpen();
    restarted.save(stoppedAfter);
    restarted.replay();
    restarted.save(RECORDED.length);
    assert.deepEqual(restarted.replay(), whole.result, `stopped after record ${stoppedAfter}`);
    assert.deepEqual(written(restarted.db), whole.written, `stopped after record ${stoppedAfter}`);
  }
});

test('BULLPEN-525: a death between writing a record’s effects and its read position writes neither', () => {
  const whole = uninterrupted();
  for (let failing = 1; failing <= RECORDED.length; failing += 1) {
    const restarted = bullpen();
    restarted.save(RECORDED.length);
    restarted.db.exec(`CREATE TRIGGER die BEFORE UPDATE OF read_through ON agent_runs WHEN NEW.read_through = ${failing} BEGIN SELECT RAISE(ABORT, 'died'); END`);
    assert.throws(() => restarted.replay(), /died/);
    assert.equal(readThroughOf(restarted.db, 'agent-1'), failing - 1);
    restarted.db.exec('DROP TRIGGER die');
    assert.deepEqual(restarted.replay(), whole.result, `died at record ${failing}`);
    assert.deepEqual(written(restarted.db), whole.written, `died at record ${failing}`);
  }
});
