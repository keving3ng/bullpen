import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKegPrototypesClient } from '../clients/keg-prototypes.js';
import type { CreateTicketInput, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { ackPrototypeMessages, findPrototype, listUnackedMessages, queuePrototypeMessage, recordPrototypeChange, setPrototypeBotStatus, setPrototypeState } from '../store/prototypes.js';
import { Redactor } from '../store/redact.js';
import { recordTicketSummary } from '../store/ticket-summaries.js';
import { refuseEditedPrototypeTicket } from './approval.js';
import { briefHash } from './brief.js';
import type { PrototypeBrief } from './brief.js';
import { workbenchProjectFor } from './project.js';
import { handlePrototypeReply } from './replies.js';
import { syncPrototypes } from './sync.js';

const BRIEF: PrototypeBrief = { does: 'log meals', leaves_out: 'login', stack: 'node-sqlite', effort: '3 tickets' };

const record = (name: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  service: `proto-${name}`,
  state: 'active',
  brief: BRIEF,
  brief_hash: briefHash(BRIEF),
  repo_url: `https://github.com/keg-protos/${name}.git`,
  url: `https://${name}.protos.example.test`,
  workbench_project_id: `proto-${name}`,
  health: null,
  ...over,
});

const OWN: ProjectConfig = { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'r', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };

function setup(db = openDatabase(':memory:'), tickets = new Map<string, WorkbenchTicket>()) {
  let items: Record<string, unknown>[] = [];
  const reads: string[] = [];
  const filed: CreateTicketInput[] = [];
  const told: Notice[] = [];
  const projects: ProjectConfig[] = [OWN];
  let clock = new Date('2026-12-08T10:00:00Z');
  const telegram = { refuses: '' };
  const keg = createKegPrototypesClient({
    baseUrl: 'http://keg',
    agent: 'bullpen',
    getToken: async () => 'minter',
    fetch: async () => new Response(JSON.stringify({ items }), { status: 200 }),
  });
  const sync = () => syncPrototypes({
    db,
    redactor: new Redactor(),
    now: () => clock,
    notify: async (notice) => {
      if (telegram.refuses !== '' && notice.text.includes(telegram.refuses)) throw new Error('telegram down');
      told.push(notice);
      return 'sent';
    },
    keg,
    saveProject: async () => {},
    workbench: {
      createTicket: async (input) => {
        filed.push(input);
        const ticket = { ...input, id: `P-${filed.length}`, status: 'ready' } as unknown as WorkbenchTicket;
        tickets.set(ticket.id, ticket);
        return ticket;
      },
      getTicket: async (id) => {
        reads.push(id);
        return tickets.get(id) as WorkbenchTicket;
      },
    },
    projects,
    prepareProject: () => {},
  });
  const finish = (id: string, what: string): void => {
    (tickets.get(id) as WorkbenchTicket).status = 'done';
    recordTicketSummary(db, { ticket: id, runId: 'r', what, why: undefined, codePrefixes: [], now: new Date() });
  };
  const advance = (minutes: number): void => void (clock = new Date(clock.getTime() + minutes * 60_000));
  const errors = (): string[] => db.prepare("SELECT payload FROM events WHERE actor = 'prototypes' AND kind = 'error' ORDER BY id").all().map((row) => String((JSON.parse(String(row['payload'])) as { message: string }).message));
  return { db, telegram, errors, projects, filed, told, tickets, reads, sync, finish, advance, list: (next: Record<string, unknown>[]) => void (items = next) };
}

test('an approved prototype becomes a fixed-shape project with three chained tickets, once (BULLPEN-214)', async () => {
  const app = setup();
  app.list([record('gut-check'), record('waiting', { state: 'pending_approval' })]);
  await app.sync();
  await app.sync();
  const [, project, ...rest] = app.projects;
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [project?.name, project?.repo, project?.testCommand, project?.deploy, project?.healthUrl, project?.deniedPaths, project?.githubTokenSecret],
    ['proto-gut-check', 'https://github.com/keg-protos/gut-check.git', ['npm', 'test'],
      { kind: 'keg', kegService: 'proto-gut-check', deployCommand: ['../jonas-config/scripts/manta', 'deploy'] }, undefined, undefined, undefined],
  );
  assert.equal(project?.workbenchProject, workbenchProjectFor('gut-check'));
  assert.match(workbenchProjectFor('gut-check'), /^p[a-z0-9]{1,15}$/);
  assert.deepEqual(app.filed.map((input) => [input.priority, input.dependsOn]), [[3, undefined], [3, ['P-1']], [3, ['P-2']]]);
});

test('a repo outside keg-protos, a brief that is not the approved one and a taken name are refused', async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['outside repo', record('gut-check', { repo_url: 'https://github.com/keving3ng/bullpen.git' })],
    ['changed brief', record('gut-check', { brief: { ...BRIEF, does: 'something else' } })],
    ['taken name', record('gut-check')],
  ];
  for (const [label, entry] of cases) {
    const app = setup();
    if (label === 'taken name') app.projects.push({ ...OWN, name: 'proto-gut-check' });
    const before = app.projects.length;
    app.list([entry]);
    await app.sync();
    assert.deepEqual([app.projects.length, app.filed.length], [before, 0], label);
  }
});

test('a first-version ticket starts only while it reads as filed from the brief whose full hash Keg holds (BULLPEN-83)', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  const ticket = app.tickets.get('P-2') as WorkbenchTicket, refused = (id: string | WorkbenchTicket) => refuseEditedPrototypeTicket(app.db, typeof id === 'string' ? app.tickets.get(id) as WorkbenchTicket : id) !== undefined;
  assert.deepEqual([refused(ticket), refused({ ...ticket, description: `${ticket.description}\nalso add a login` })], [false, true]);
  app.db.exec("UPDATE prototype_tickets SET brief_hash = NULL; DELETE FROM prototype_tickets WHERE step = 'smoke'");
  await app.sync();
  await app.sync();
  assert.deepEqual([app.filed.slice(3).map((input) => [input.title, input.dependsOn]), app.told.length, refused(ticket)], [[['Check gut-check', ['P-2']]], 0, false]);
  const other = { ...BRIEF, effort: '2 tickets' };
  app.list([record('gut-check', { brief: other, brief_hash: briefHash(other) })]);
  await app.sync();
  assert.deepEqual([app.filed.length, refused(ticket), refused('P-6')], [7, true, false], 'BULLPEN-83: a new brief from Keg has its own tickets; the old lose the tap');
  assert.deepEqual(app.told.map((notice) => notice.text.includes('P-1, P-2, P-4')), [true], 'Kevin hears once about the old open steps');
  app.list([record('gut-check', { brief: other, brief_hash: briefHash(other), state: 'archived' })]);
  await app.sync();
  assert.equal(refused('P-6'), true, 'not while dropped');
});

test('Kevin hears each stage once, the link only with a healthy deploy, and a drop removes the project', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.finish('P-1', 'It will log meals');
  app.finish('P-2', 'Try logging lunch');
  await app.sync();
  assert.deepEqual(app.told.map((notice) => notice.text.includes('https://')), [false], 'no link before Keg saw it healthy');
  app.list([record('gut-check', { health: { ok: true } })]);
  await app.sync();
  await app.sync();
  assert.deepEqual(app.told.map((notice) => notice.text.includes('https://gut-check.protos.example.test')), [false, true]);
  app.list([record('gut-check', { state: 'archived' })]);
  await app.sync();
  assert.deepEqual(app.projects.map((project) => project.name), ['bullpen']);
});

test('Kevin hears once that Bullpen will not go on by itself, and a drop stays listed for botkit with or without a bot (BULLPEN-84)', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  const ticket = app.tickets.get('P-1') as WorkbenchTicket;
  ticket.description = `${ticket.description}\nalso add a login`;
  await app.sync();
  await app.sync();
  assert.deepEqual(app.told.map((notice) => [notice.kind, notice.text.includes('edited')]), [['prototype_news', true]]);
  const asked: number[] = [];
  app.tickets.set('P-9', { id: 'P-9', status: 'ready' } as WorkbenchTicket);
  for (const [count, at] of [[6, '09:00'], [3, '09:40'], [1, '09:41']] as const) {
    if (at === '09:40') recordPrototypeChange(app.db, 'P-9', 'gut-check', new Date('2026-12-08T09:30:00.000Z'));
    for (let i = 0; i < count; i++) app.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, outcome) VALUES (?, 'proto-gut-check', 'P-2', 0, 'ended', ?, 'done')").run(`${at}-${i}`, `2026-12-08T${at}:00.000Z`);
    await app.sync();
    await app.sync();
    asked.push(app.told.filter((notice) => notice.text.includes('used the runs')).length);
  }
  assert.deepEqual(asked, [1, 1, 2]);
  app.list([record('gut-check', { state: 'archived' })]);
  await app.sync();
  assert.equal(findPrototype(app.db, 'gut-check')?.state, 'dropped');
});

test('BULLPEN-197: a done or cancelled prototype ticket is not read again, even after a restart; open ones still are', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bullpen-197-')), 'bullpen.db');
  const app = setup(openDatabase(path));
  app.list([record('gut-check')]);
  await app.sync();
  app.finish('P-1', 'It will log meals');
  (app.tickets.get('P-2') as WorkbenchTicket).status = 'cancelled';
  await app.sync();
  app.reads.length = 0;
  await app.sync();
  app.db.close();
  const restarted = setup(openDatabase(path), app.tickets);
  restarted.list([record('gut-check')]);
  await restarted.sync();
  assert.deepEqual([new Set(app.reads), new Set(restarted.reads)], [new Set(['P-3']), new Set(['P-3'])]);
  restarted.db.close();
  rmSync(dirname(path), { recursive: true, force: true });
});

test('BULLPEN-197: a finished prototype ticket that is reopened is followed again once its hourly check comes round', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.finish('P-1', 'It will log meals');
  await app.sync();
  (app.tickets.get('P-1') as WorkbenchTicket).status = 'ready';
  app.reads.length = 0;
  await app.sync();
  const beforeCheck = app.reads.includes('P-1');
  app.advance(120);
  await app.sync();
  app.reads.length = 0;
  await app.sync();
  assert.deepEqual([beforeCheck, app.reads.includes('P-1')], [false, true]);
});

test('BULLPEN-197: a prototype ticket that stays finished is read only at its hourly check', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.finish('P-1', 'It will log meals');
  await app.sync();
  const readsOfP1 = (): number => app.reads.filter((id) => id === 'P-1').length;
  const counts: number[] = [];
  for (const minutes of [10, 20, 20]) {
    app.reads.length = 0;
    app.advance(minutes);
    await app.sync();
    counts.push(readsOfP1());
  }
  app.reads.length = 0;
  app.advance(70);
  await app.sync();
  await app.sync();
  counts.push(readsOfP1());
  assert.deepEqual(counts, [0, 0, 0, 1]);
});

test('BULLPEN-197: a finished prototype ticket that cannot be read at its check is tried again at the next check, not every pass', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.finish('P-1', 'It will log meals');
  await app.sync();
  app.tickets.delete('P-1');
  app.reads.length = 0;
  app.advance(120);
  for (let pass = 0; pass < 3; pass += 1) await app.sync();
  assert.equal(app.reads.filter((id) => id === 'P-1').length, 1);
});

test('BULLPEN-847: a change asked of a stopped prototype files nothing and says it is stopped, until Keg runs it again', async () => {
  const app = setup();
  const changes: string[] = [];
  const dropped: string[] = [];
  const decisions: ('confirm' | 'file')[] = ['confirm', 'file'];
  let count = 0;
  const reply = async (text: string): Promise<string | undefined> => {
    count += 1;
    const outcome = await handlePrototypeReply({
      db: app.db, redactor: new Redactor(), now: () => new Date('2026-12-08T10:00:00Z'), ownerId: 1,
      workbench: { createTicket: async (input) => {
        changes.push(input.title);
        return { id: `C-${changes.length}` } as WorkbenchTicket;
      } },
      keep: async () => undefined,
      drop: async (name) => void dropped.push(name),
      route: async () => ({ action: decisions.shift() ?? 'file', reply: 'A chart.', title: 'Add a chart' }),
      facts: async () => [],
    }, { id: `1:${count}`, prototype: 'gut-check', text, from: 1 });
    assert.equal(outcome.kind, 'done', text);
    return listUnackedMessages(app.db, 'gut-check', 100).at(-1)?.text;
  };
  const become = async (state: string): Promise<void> => {
    app.list([record('gut-check', { state })]);
    await app.sync();
  };
  await become('active');
  await reply('chart?');
  await become('stopped');
  for (const text of ['yes', 'add a chart']) assert.match(await reply(text) ?? '', /^gut-check is stopped, so nothing was filed\./, text);
  assert.deepEqual(changes, []);
  await become('active');
  assert.match(await reply('add a chart') ?? '', /^Filed a change/);
  assert.deepEqual(changes, ['add a chart']);
  await become('stopped');
  await reply('drop');
  await reply('yes');
  assert.deepEqual(dropped, ['gut-check'], 'a stopped prototype can still be dropped');
  await become('archived');
  assert.equal(findPrototype(app.db, 'gut-check')?.state, 'dropped');
});

test('BULLPEN-848: news a released bot never collected reaches Kevin through Leon once; collected news and open questions do not', async () => {
  for (const state of ['active', 'dropped', 'released'] as const) {
    const app = setup();
    app.list([record('gut-check')]);
    await app.sync();
    setPrototypeBotStatus(app.db, 'gut-check', 'connected');
    queuePrototypeMessage(app.db, 'gut-check', 'gut-check: collected', new Date());
    ackPrototypeMessages(app.db, listUnackedMessages(app.db, 'gut-check', 1).map(({ id }) => id), new Date());
    app.finish('P-1', 'It will log meals');
    await app.sync();
    queuePrototypeMessage(app.db, 'gut-check', 'Filed it.', new Date());
    queuePrototypeMessage(app.db, 'gut-check', 'File this? (yes or no)', new Date(), [{ label: 'Yes', reply: 'yes' }]);
    assert.deepEqual(app.told, [], `${state}: the connected bot still has it`);
    setPrototypeBotStatus(app.db, 'gut-check', 'released');
    setPrototypeState(app.db, 'gut-check', state);
    app.list([]);
    app.telegram.refuses = 'the plan is ready';
    await app.sync();
    assert.deepEqual([app.told.map(({ text }) => text), app.errors().length], [['gut-check: Filed it.'], 1], `${state}: a failed send is logged and holds back nothing else`);
    app.telegram.refuses = '';
    await app.sync();
    await app.sync();
    assert.deepEqual(app.told.slice(1).map(({ kind, text }) => [kind, text]), [['prototype_news', 'gut-check: the plan is ready. It will log meals. Building the first version now.']], state);
  }
});

test('BULLPEN-848: an unreadable first ticket is logged and holds back neither a finished change nor a stall notice', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.tickets.delete('P-1');
  const edited = app.tickets.get('P-2') as WorkbenchTicket;
  edited.description = `${edited.description}\nalso add a login`;
  app.tickets.set('P-9', { id: 'P-9', status: 'ready' } as WorkbenchTicket);
  recordPrototypeChange(app.db, 'P-9', 'gut-check', new Date());
  app.finish('P-9', 'Lunch has a chart');
  await app.sync();
  assert.deepEqual(app.told.map(({ text }) => [text.includes('Lunch has a chart'), text.includes('was edited')]), [[true, false], [false, true]]);
  assert.deepEqual(app.errors().map((message) => message.startsWith('P-1: ')), [true], 'the failure names its ticket, once a pass');
});

test('BULLPEN-848: an unreadable step of an earlier brief is named in the notice about the steps still open', async () => {
  const app = setup();
  app.list([record('gut-check')]);
  await app.sync();
  app.tickets.delete('P-1');
  const other = { ...BRIEF, effort: '2 tickets' };
  app.list([record('gut-check', { brief: other, brief_hash: briefHash(other) })]);
  await app.sync();
  assert.deepEqual(app.told.map(({ text }) => [text.includes('(P-2, P-3)'), text.includes('could not read P-1')]), [[true, true]]);
});
