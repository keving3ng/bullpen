import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkbenchFollowUps } from '../clients/workbench.js';
import { proposeStandingDirective, setDirectiveActive } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { insertJob, setJobActive } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { createJobAgenda } from './job-agenda.js';
import { Scheduler } from './scheduler.js';

const TZ = 'America/Toronto';
const PROMPT = 'private prompt words';

type Row = Record<string, unknown>;

function fakeWorkbench(rows: Map<string, Row>) {
  const posts: Row[] = [];
  const state = { status: 200, refusedKey: '', loseAnswers: false };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (init?.method === 'GET') {
      assert.equal(url.pathname, '/api/upcoming');
      assert.equal(url.searchParams.get('kind'), 'follow_up');
      const offset = Number(url.searchParams.get('offset'));
      const open = [...rows].filter(([, row]) => row['done'] !== true).map(([id]) => ({ kind: 'follow_up', id }));
      return Response.json({ items: open.slice(offset, offset + Number(url.searchParams.get('limit'))) }, { status: state.status });
    }
    assert.equal(url.pathname, '/api/follow-ups');
    const body = JSON.parse(String(init?.body)) as Row;
    posts.push(body);
    const key = String(body['key']);
    if (key === state.refusedKey) return Response.json({ error: 'bad' }, { status: 400 });
    if (state.status !== 200) return Response.json({ error: 'down' }, { status: state.status });
    rows.set(key, { ...rows.get(key), ...body });
    if (state.loseAnswers) throw new Error('socket closed');
    return Response.json({});
  }) as typeof fetch;
  return { rows, posts, state, fetch: fetchFn };
}

function setup(rows = new Map<string, Row>()) {
  const db = openDatabase(':memory:');
  const clock = { now: new Date('2026-12-28T12:00:00Z') };
  const errors: string[] = [];
  const workbench = fakeWorkbench(rows);
  const start = (): Scheduler => new Scheduler({ db, redactor: new Redactor(), tz: TZ, now: () => clock.now, runners: { brief: async () => 'ok', prompt: async () => 'ok' }, syncAgenda: createJobAgenda({
    tz: TZ, now: () => clock.now, projectId: 'bullpen', onError: (message) => { errors.push(message); },
    followUps: createWorkbenchFollowUps({ baseUrl: 'http://wb.test', agent: 'bullpen', fetch: workbench.fetch }),
  }) });
  const add = (name: string, schedule: string, job: Partial<Job> = {}): Job =>
    insertJob(db, { name, kind: 'brief', schedule, prompt: PROMPT, delivery: 'none', active: true, directiveId: undefined, ...job });
  const listed = (): Array<[unknown, unknown, unknown]> =>
    [...workbench.rows.values()].filter((row) => row['done'] !== true).map((row) => [row['key'], row['title'], row['due']]);
  return { db, clock, errors, workbench, start, add, listed };
}

test('BULLPEN-606: a job is listed once with its next run, moves after it runs and disappears when paused, without its prompt', async () => {
  const { db, workbench, clock, start, add, listed } = setup();
  const brief = add('morning-brief', 'daily 08:00');
  add('beat', 'every 30m');
  add('broken', 'whenever');
  add('no-runner', 'daily 09:00', { kind: 'blog' });
  const scheduler = start();
  const beat = ['bullpen-job:beat', 'Bullpen job: beat, every 30 minutes', '2026-12-28'];

  await scheduler.tick();
  assert.deepEqual(listed(), [['bullpen-job:morning-brief', 'Bullpen job: morning-brief, 08:00', '2026-12-28'], beat]);
  assert.deepEqual(workbench.posts[0], {
    key: 'bullpen-job:morning-brief', project_id: 'bullpen', title: 'Bullpen job: morning-brief, 08:00', due: '2026-12-28',
    source: 'Bullpen scheduled jobs (times in America/Toronto)', done: false,
  });

  await scheduler.tick();
  assert.equal(workbench.posts.length, 2, 'nothing is sent when nothing changed');

  clock.now = new Date('2026-12-28T13:00:30Z');
  await scheduler.tick();
  assert.deepEqual(listed(), [['bullpen-job:morning-brief', 'Bullpen job: morning-brief, 08:00', '2026-12-29'], beat]);

  setJobActive(db, brief.id, false);
  await scheduler.tick();
  assert.deepEqual(listed(), [beat]);
  assert.equal(JSON.stringify(workbench.posts).includes(PROMPT), false);
});

test('BULLPEN-606: a Leon job is listed only while Kevin approves it', async () => {
  const { db, start, add, listed } = setup();
  const directive = proposeStandingDirective(db, new Redactor(), 'Scheduled job');
  add('leon-job', 'once 2027-01-03 09:00', { kind: 'prompt', directiveId: directive.id });
  const scheduler = start();
  for (const [active, count] of [[undefined, 0], [true, 1], [false, 0]] as const) {
    if (active !== undefined) setDirectiveActive(db, directive.id, active);
    await scheduler.tick();
    assert.equal(listed().length, count, `active ${String(active)}`);
  }
});

test('BULLPEN-606: a restart removes a job deleted meanwhile, past the first page, and leaves other follow-ups alone', async () => {
  const others = Array.from({ length: 200 }, (_, index): [string, Row] => [`other-${index}`, { key: `other-${index}` }]);
  const { workbench, start, add, listed } = setup(new Map([...others, ['bullpen-job:gone', { key: 'bullpen-job:gone' }]]));
  add('beat', 'every 30m');
  await start().tick();
  assert.deepEqual(workbench.posts.map((post) => [post['key'], post['done']]), [['bullpen-job:gone', true], ['bullpen-job:beat', false]]);
  assert.equal(listed().length, 201);
});

test('BULLPEN-606: an outage is told once and made up on the next round, a lost answer included', async () => {
  const { db, errors, workbench, start, add, listed } = setup();
  const job = add('beat', 'every 30m');
  const scheduler = start();
  workbench.state.status = 503;
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(errors.length, 1);
  workbench.state.status = 200;
  workbench.state.loseAnswers = true;
  await scheduler.tick();
  assert.equal(listed().length, 1);
  setJobActive(db, job.id, false);
  workbench.state.loseAnswers = false;
  await scheduler.tick();
  assert.deepEqual(listed(), []);
});

test('BULLPEN-606: a refused entry is told, not repeated, and does not hold up the others', async () => {
  const { errors, workbench, start, add, listed } = setup();
  add('bad', 'every 30m');
  add('good', 'every 30m');
  workbench.state.refusedKey = 'bullpen-job:bad';
  const scheduler = start();
  await scheduler.tick();
  await scheduler.tick();
  assert.deepEqual(listed().map(([key]) => key), ['bullpen-job:good']);
  assert.equal(workbench.posts.length, 2);
  assert.match(errors.join('\n'), /^agenda entry bullpen-job:bad refused/);
});
