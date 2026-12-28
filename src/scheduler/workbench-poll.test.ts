import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchEventReader } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createWorkbenchPoll } from './workbench-poll.js';

interface Logged {
  id: number;
  kind: string;
  task_id: string | null;
}

interface World {
  log: Logged[];
  status: number;
  dispatches: number;
  reads: number;
}

const PAGE = 2;

function harness() {
  const db = openDatabase(':memory:');
  const world: World = { log: [], status: 200, dispatches: 0, reads: 0 };
  const fetchFn: typeof fetch = async (input) => {
    world.reads += 1;
    if (world.status !== 200) return new Response('{}', { status: world.status });
    const url = new URL(input instanceof Request ? input.url : input);
    const after = Number(url.searchParams.get('after'));
    const newer = world.log.filter((event) => event.id > after);
    const items = newer.slice(0, PAGE);
    return new Response(JSON.stringify({ items, next_cursor: items.at(-1)?.id ?? after, more: newer.length > PAGE }));
  };
  const boot = (): (() => Promise<void>) => createWorkbenchPoll({
    db,
    redactor: new Redactor(),
    readEvents: createWorkbenchEventReader({ baseUrl: 'http://workbench.test', agent: 'leon', fetch: fetchFn, retryDelaysMs: [] }),
    dispatchSoon: async () => { world.dispatches += 1; },
    stopping: new AbortController().signal,
  });
  const add = (kind: string, taskId: string | null = 'P-1'): void => { world.log.push({ id: world.log.length + 1, kind, task_id: taskId }); };
  const warnings = (): number => Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'warn'").get()?.['n']);
  return { world, boot, add, warnings };
}

test('BULLPEN-704: the first read only marks the newest event; a later ticket change dispatches, also after a restart', async () => {
  const h = harness();
  for (let i = 0; i < 5; i += 1) h.add('updated');
  const poll = h.boot();
  await poll();
  await poll();
  assert.equal(h.world.dispatches, 0, 'history is not a change');
  const cases: Array<[string, string | null, number]> = [
    ['comment', 'P-1', 0], ['checkpoint', 'P-1', 0], ['thread_posted', null, 0],
    ['updated', 'P-1', 1], ['dependencies_released', 'P-2', 1], ['project_status_changed', null, 1],
  ];
  for (const [kind, taskId, dispatched] of cases) {
    const before: number = h.world.dispatches;
    h.add(kind, taskId);
    await poll();
    assert.equal(h.world.dispatches - before, dispatched, kind);
  }
  h.add('created');
  h.add('comment');
  h.add('comment');
  const before: number = h.world.dispatches;
  await h.boot()();
  assert.equal(h.world.dispatches - before, 1, 'a change made while Bullpen was down, over several pages');
});

test('BULLPEN-704: a failed or refused read logs once, dispatches nothing and keeps the cursor', async () => {
  const h = harness();
  const poll = h.boot();
  h.add('updated');
  await poll();
  h.add('updated');
  h.world.status = 401;
  h.world.reads = 0;
  await poll();
  await poll();
  await poll();
  assert.deepEqual([h.world.reads, h.world.dispatches, h.warnings()], [3, 0, 1]);
  h.world.status = 200;
  await poll();
  assert.equal(h.world.dispatches, 1, 'the change made during the outage');
  h.world.status = 500;
  await poll();
  assert.equal(h.warnings(), 2, 'a new outage is logged again');
});
