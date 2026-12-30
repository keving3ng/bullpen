import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { seedDirectiveZero } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildLeonTools } from './tools.js';
import { TurnContext } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';

const PROJECTS: ProjectConfig[] = [
  { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'r', testCommand: ['t'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['d'] }, healthUrl: 'https://example.invalid/' },
];

async function cappedDispatch(origin: TurnOrigin): Promise<number> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const turn = new TurnContext();
  const dispatched: { autonomous?: boolean }[] = [];
  const ticket: WorkbenchTicket = { id: 'POUR-1', projectId: 'pour', title: 't', description: '', acceptance: '', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human' };
  for (let i = 0; i < 3; i += 1) appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'overpour', ticket: 'POUR-1', directive: 0, payload: { auto: true } });
  const deps = {
    db, redactor, projects: PROJECTS, turn, tz: 'UTC', selfTrustedCreators: [], authCutover: async () => ({}),
    notify: async () => 'sent', ticketStarts: { status: async () => 'unasked' },
    workbench: { getTicket: async () => ticket, listTasks: async () => [] } as unknown as WorkbenchClient,
    supervisor: { dispatch: async (input: { autonomous?: boolean }) => (dispatched.push(input), { ok: true, directiveId: 0, runId: 'run-1' }), activeRuns: () => [] },
  } as unknown as LeonToolDeps;
  const tool = buildLeonTools(deps).find((each) => each.name === 'dispatch');
  assert.ok(tool);
  const args = { project: 'overpour', ticket: 'POUR-1', directive_id: 0 };
  turn.begin({ kind: 'heartbeat' });
  const control = await tool.handler(args, {});
  turn.end();
  assert.match(JSON.stringify(control.content), /autonomous dispatch cap reached/, 'setup: the auto cap stops this ticket without Kevin');
  turn.begin(origin);
  await tool.handler(args, {});
  turn.end();
  return dispatched.filter((input) => input.autonomous === false).length;
}

test("BULLPEN-798: a typed message is Kevin's own start only when it names the ticket or asks for a start", async () => {
  const cases: Array<[string, number]> = [
    ["how's it going?", 0], ['how is it going', 0], ['the last run failed', 0], ['start POUR-2', 0], ["don't start POUR-1", 0], ['start the next one later', 0],
    ['start POUR-1', 1], ['POUR-1 next please: start it now', 0], ['ok, start POUR-1', 1], ['please start the next one', 1], ['kick it off', 1], ['get POUR-1 going', 1],
  ];
  for (const [text, started] of cases) assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text }), started, text);
});

test('BULLPEN-798: his fresh Start tap is still his own start', async () => {
  const answered = { tickets: ['POUR-1'], option: 'Start now' };
  assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text: 'Start now', tapped: true, answered }), 1);
});
