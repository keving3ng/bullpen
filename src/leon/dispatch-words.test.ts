import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Notice } from '../messaging/notifier.js';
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

async function cappedDispatch(origin: TurnOrigin, options: { capped?: boolean; description?: string; notices?: Notice[] } = {}): Promise<number> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const turn = new TurnContext();
  const dispatched: { autonomous?: boolean }[] = [];
  const ticket: WorkbenchTicket = { id: 'POUR-1', projectId: 'pour', title: 't', description: options.description ?? '', acceptance: '', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human' };
  const capped = options.capped ?? options.description === undefined;
  for (let i = 0; capped && i < 3; i += 1) appendEvent(db, redactor, { actor: 'supervisor', kind: 'dispatch', project: 'overpour', ticket: 'POUR-1', directive: 0, payload: { auto: true } });
  const deps = {
    db, redactor, projects: PROJECTS, turn, tz: 'UTC', selfTrustedCreators: [], authCutover: async () => ({}),
    notify: async (notice: Notice) => (options.notices?.push(notice), 'sent'), ticketStarts: { status: async () => 'unasked' },
    workbench: { getTicket: async () => ticket, listTasks: async () => [] } as unknown as WorkbenchClient,
    supervisor: { dispatch: async (input: { autonomous?: boolean }) => (dispatched.push(input), { ok: true, directiveId: 0, runId: 'run-1' }), activeRuns: () => [] },
  } as unknown as LeonToolDeps;
  const tool = buildLeonTools(deps).find((each) => each.name === 'dispatch');
  assert.ok(tool);
  const args = { project: 'overpour', ticket: 'POUR-1', directive_id: 0 };
  if (capped || options.description !== '') {
    turn.begin({ kind: 'heartbeat' });
    const control = await tool.handler(args, {});
    turn.end();
    assert.match(JSON.stringify(control.content), /autonomous dispatch cap reached|capability_mismatch/, 'setup: something stops this ticket without Kevin');
  }
  turn.begin(origin);
  await tool.handler(args, {});
  turn.end();
  return dispatched.filter((input) => options.description === '' || input.autonomous === false).length;
}

test("BULLPEN-798: a typed message is Kevin's own start only when it orders one, of that ticket when it names tickets", async () => {
  const started = [
    'start POUR-1', 'ok, start POUR-1', 'please start POUR-1 now', 'go ahead and start POUR-1', 'POUR-1: start', 'POUR-1 go', 'POUR-1, start it',
    'run POUR-1 again', 'do POUR-1', 'start work on POUR-1', 'can you please start on POUR-1. thanks', 'start POUR-2 and POUR-1', 'get POUR-1 going',
    'kick POUR-1 off', 'start pour 1', 'please start the next one', 'kick it off', 'great, start POUR-1', 'ship it, start POUR-1',
    'I want you to start POUR-1', 'start both POUR-1 and POUR-2',
    'start POUR-1 first', 'asap start POUR-1', 'start POUR-1 asap', 'start POUR-2 then POUR-1',
    'start POUR-1 thanks', 'can you start POUR-1', "let's start POUR-1", 'start POUR-1 👍', 'start POUR-1👍🏽', 'start POUR-1 🚀', 'start POUR-1 :)',
    '**start** `POUR-1`', 'start POUR-1 & POUR-2', '@leon start POUR-1...', 'start POUR-1 (please)', 'start POUR-1 ❤️', 'start POUR-1 -> thanks',
  ];
  const refused = [
    "how's it going?", "how's POUR-1 going", 'how is it going', 'the last run failed', 'run failed on POUR-1', 'POUR-1 run failed', 'POUR-1 failed to start',
    "don't start POUR-1", 'do not start POUR-1', 'POUR-1: never start it', 'start POUR-2', 'start POUR-2 and close POUR-1', 'POUR-1 is broken, start the next one',
    'how did the start of POUR-1 go', 'start POUR-1?', '"start POUR-1"', 'start POUR-1 tomorrow', 'start the next one later', 'POUR-1',
    'run POUR-1 failed', 'work on POUR-1 is done', 'start POUR-1 was a mistake', 'work on POUR-1 looks good', 'work on the timer looks great',
    'run 3 failed', 'launch went well',
  ];
  for (const [texts, expected] of [[started, 1], [refused, 0]] as const) {
    for (const text of texts) assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text }), expected, text);
  }
});

test('BULLPEN-798: his fresh Start tap is still his own start', async () => {
  const answered = { tickets: ['POUR-1'], option: 'Start now' };
  assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text: 'Start now', tapped: true, answered }), 1);
});

test('BULLPEN-798: a long list of ticket ids is read at once', async () => {
  const ids = Array.from({ length: 2000 }, (_, index) => `POUR-${index + 10}`);
  const startedAt = performance.now();
  for (const separator of ['\n', ', ', ' and ']) {
    assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text: `Start ${ids.join(separator)}\nLeave POUR-1 alone` }), 0, separator);
  }
  assert.ok(performance.now() - startedAt < 5000, 'reading the list took too long');
});

test('BULLPEN-798: a typed message refused by the start cap or a capability check gets a Start button', async () => {
  const cases: Array<[string, TurnOrigin, number]> = [
    ['typed', { kind: 'kevin_telegram', messageId: 1, text: 'POUR-1 when you can' }, 1],
    ['voice', { kind: 'kevin_telegram', messageId: 1, text: 'POUR-1 when you can', voice: true }, 0],
    ['heartbeat', { kind: 'heartbeat' }, 0],
  ];
  for (const [name, origin, buttons] of cases) {
    for (const stop of [{ capped: true }, { description: 'Run the timer skill on Kevin\'s Mac.' }]) {
      const notices: Notice[] = [];
      await cappedDispatch(origin, { ...stop, notices });
      assert.equal(notices.filter((notice) => notice.buttons?.[0]?.label === 'Start POUR-1').length, buttons, `${name} ${JSON.stringify(stop)}`);
    }
  }
});

test('BULLPEN-812: a start carrying a refusal in another language, script or sign is not his start, and Kevin is asked with a button', async () => {
  const words = ['non', 'nein', 'nicht', 'não', 'nao', 'nie', 'nej', 'niet', 'nyet', 'arrête', 'ikke', 'pas', 'inte', 'ei', 'nee', 'nu', 'pare', 'para', 'nei', 'không', 'halt', 'hayır', 'no lo hagas'];
  const signs = ['不要', 'やめて', 'нет', 'لا', '안돼', '❌', '🚫', '✋', '✋🏽', '🛑', '👎', '⛔', '⛔️', '✖️', '🙅‍♀️', '⚠️', '⏸️', '🔴', '☒'];
  for (const refusal of [...words, ...signs]) {
    const spaced = [`start POUR-1 ${refusal}`, `${refusal} start POUR-1`, `start it ${refusal}`, `POUR-1 go ${refusal}`];
    const unspaced = signs.includes(refusal) ? [`${refusal}start POUR-1`, `POUR-1 go${refusal}`, `start${refusal} POUR-1`, `start it${refusal}`] : [];
    const compounds = refusal === 'non' ? ['non-start POUR-1', 'start POUR-1 non-merci'] : [];
    for (const text of [...spaced.filter((text) => !['pare', 'para'].includes(refusal) || text.endsWith(refusal)), ...unspaced, ...compounds]) {
      const notices: Notice[] = [];
      assert.equal(await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text }, { capped: false, description: '', notices }), 0, text);
      assert.deepEqual(notices.map((notice) => notice.buttons?.[0]?.label), ['Start POUR-1'], text);
    }
  }
});

test('BULLPEN-812: ordinary English extra words and friendly emoji need no new tap', async () => {
  const texts = [
    "start POUR-1, it's important", 'close POUR-2 and start POUR-1', 'start POUR-1 cheers', 'start POUR-1 ❤️', 'start POUR-1 -> thanks',
    'start POUR-1 when you can', 'start POUR-1, the notes are in the doc', 'start POUR-1 🎉🔥', 'start POUR-1 😊 👏',
    "start POUR-1, it's non-urgent", 'start POUR-1, non-blocking work first', 'start POUR-1 and pare it down', 'start POUR-1 per the para above',
  ];
  for (const text of texts) {
    const notices: Notice[] = [];
    await cappedDispatch({ kind: 'kevin_telegram', messageId: 1, text }, { capped: false, description: '', notices });
    assert.deepEqual(notices, [], text);
  }
});
