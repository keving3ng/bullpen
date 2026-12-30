import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient, WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { createShippedCloseHandler, LEFT_OPEN_OPTIONS } from '../release/close-on-answer.js';
import { endRelease, insertRelease } from '../release/store.js';
import { RELEASE_ACTOR } from '../scheduler/self-start-rule.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { closeWithRecord, isHalfReopened, reopenClosed } from './ticket-close.js';
import type { CloseDeps } from './ticket-close.js';

const ALLOWED: Record<string, readonly string[]> = {
  needs_spec: ['ready', 'blocked', 'cancelled'],
  ready: ['needs_spec', 'blocked', 'done', 'cancelled'],
  blocked: ['ready', 'needs_spec', 'done', 'cancelled'],
  done: ['ready', 'needs_spec'],
  cancelled: ['ready', 'needs_spec'],
};
const BLOCKER = { cause: 'user_input', reason: 'Ship it?', resolution: { owner: 'user', action: 'Answer', user_action: 'Answer' } };

function setup(status: string, refuse: (next: string) => boolean = () => false) {
  const db = openDatabase(':memory:');
  const ticket = { id: 'T-1', status, version: 1, labels: [] as string[] };
  const statuses: unknown[] = [];
  const results: string[] = [];
  let stored: typeof BLOCKER | undefined = status === 'blocked' ? BLOCKER : undefined;
  const state = (): TicketState => ({ ticket: { ...ticket } as WorkbenchTicket, blocker: stored, ...(stored === undefined ? {} : { rawBlocker: stored }) });
  const deps: CloseDeps = {
    db,
    redactor: new Redactor(),
    now: () => new Date(),
    workbench: {
      getTicketState: async () => state(),
      comment: async () => undefined,
      updateTicket: async (_id, version, patch) => {
        const next = String(patch['status']);
        assert.equal(version, ticket.version);
        if (refuse(next)) throw new WorkbenchError('refused', 400);
        assert.ok(next === ticket.status || ALLOWED[ticket.status]?.includes(next), `strict refuses ${ticket.status} to ${next}`);
        statuses.push(next);
        if (next === 'done') results.push(String(patch['result']));
        ticket.status = next;
        if ('blocker' in patch) stored = (patch['blocker'] ?? undefined) as typeof BLOCKER | undefined;
        ticket.version += 1;
        return { ...ticket } as WorkbenchTicket;
      },
    },
  };
  const close = (as: 'done' | 'cancelled'): Promise<void> => closeWithRecord(deps, state(), { status: as, actor: 'leon', reason: 'not needed' }, 'Reason.');
  return { db, deps, ticket, statuses, results, close };
}

test('BULLPEN-650: closing and reopening only use status moves Workbench allows', async () => {
  for (const [from, as, moves] of [
    ['needs_spec', 'done', ['blocked', 'done', 'needs_spec']],
    ['blocked', 'done', ['done', 'needs_spec', 'blocked']],
    ['blocked', 'cancelled', ['cancelled', 'needs_spec', 'blocked']],
    ['ready', 'cancelled', ['cancelled', 'ready']],
  ] as const) {
    const h = setup(from);
    await h.close(as);
    assert.equal(await reopenClosed(h.deps, 'T-1'), `T-1 reopened as ${from}`);
    assert.deepEqual(h.statuses, moves, `${from} ${as}`);
  }
});

test('BULLPEN-650: a ticket Bullpen closes as done carries a full Proof block', async () => {
  for (const [ending, change] of [
    [undefined, 'n/a: closed by Bullpen without a coordinator run or release'],
    ['Its work shipped in a Bullpen release.', 'n/a: Bullpen ran no check of its own when it closed this ticket'],
  ] as const) {
    const h = setup('blocked');
    const closure = { status: 'done', actor: 'kevin', reason: 'not needed', ...(ending === undefined ? {} : { ending }) } as const;
    await closeWithRecord(h.deps, await h.deps.workbench.getTicketState('T-1'), closure, 'Reason.');
    const [prose = '', proof = ''] = String(h.results[0]).split('\n## Proof\n');
    assert.match(prose, /^Closed by Bullpen/, change);
    const lines = proof.split('\n');
    assert.equal(lines[0], `change: ${change}`);
    for (const name of ['slop', 'tests', 'red/green', 'ui', 'live', 'not verified']) assert.ok(lines.some((line) => line.startsWith(`${name}: `) && line.length > name.length + 2), `${change}: ${name}`);
  }
});

test('BENCH-309: reopening restores Kevin\'s block as his hold, and only Kevin\'s own close lifts one', async () => {
  const h = setup('blocked');
  const held: string[] = [];
  h.deps.workbench.kevinHold = {
    place: async (id) => { held.push(`place ${id}`); h.ticket.status = 'blocked'; return true; },
    lift: async (id, version) => { held.push(`lift ${id}`); return version; },
  };
  await h.close('done');
  assert.deepEqual(held, []);
  assert.equal(await reopenClosed(h.deps, 'T-1'), 'T-1 reopened as blocked');
  await closeWithRecord(h.deps, await h.deps.workbench.getTicketState('T-1'), { status: 'cancelled', actor: 'kevin', reason: 'no' }, 'Reason.');
  assert.deepEqual(held, ['place T-1', 'lift T-1']);
});

test('BULLPEN-650: a half-done reopen is kept from triage and finishes on the next ask', async () => {
  for (const [name, lost, edited] of [['refused second write', 'blocked', false], ['lost reply to the first write', 'needs_spec', false], ['a later edit', 'blocked', true]] as const) {
    let down = false;
    const h = setup('blocked');
    await h.close('done');
    const write = h.deps.workbench.updateTicket;
    h.deps.workbench.updateTicket = async (id, version, patch) => {
      if (down && patch['status'] === lost && lost === 'blocked') throw new WorkbenchError('down', 0);
      const written = await write(id, version, patch);
      if (down && patch['status'] === lost) throw new WorkbenchError('reply lost', 0);
      return written;
    };
    down = true;
    assert.match(await reopenClosed(h.deps, 'T-1'), /not fully reopened/, name);
    if (edited) h.ticket.version += 1;
    assert.equal(isHalfReopened(h.db, 'T-1'), true, name);
    down = false;
    assert.equal(await reopenClosed(h.deps, 'T-1'), 'T-1 reopened as blocked', name);
    assert.equal(isHalfReopened(h.db, 'T-1'), false, name);
    assert.equal(h.ticket.status, 'blocked', name);
  }
});

test('BULLPEN-650: Kevin\'s own decision ends the half-reopen exclusion', async () => {
  const h = setup('blocked', (next) => next === 'blocked');
  await h.close('done');
  await reopenClosed(h.deps, 'T-1');
  appendEvent(h.db, h.deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket: 'T-1', payload: { result: 'ready' } });
  assert.equal(isHalfReopened(h.db, 'T-1'), false);
});

test('BULLPEN-650: a refused close from needs_spec puts the ticket back', async () => {
  const h = setup('needs_spec', (next) => next === 'done');
  await assert.rejects(h.close('done'), /refused/);
  assert.deepEqual(h.statuses, ['blocked', 'needs_spec']);
});

test('BULLPEN-711: a close from needs_spec sends the reason on the write that lifts its momentary wait, and on the take-back when refused', async () => {
  for (const refused of [false, true]) {
    const h = setup('needs_spec', (next) => refused && next === 'done');
    const sent: unknown[] = [];
    const write = h.deps.workbench.updateTicket;
    h.deps.workbench.updateTicket = async (id, version, patch) => {
      sent.push(patch['off_kevin_list']);
      return write(id, version, patch);
    };
    const why = { answer: { message_id: 9, words: 'done T-1' } };
    const closing = closeWithRecord(h.deps, await h.deps.workbench.getTicketState('T-1'), { status: 'done', actor: 'kevin', reason: 'done', offKevinList: why }, 'Reason.');
    if (!refused) {
      await closing;
      assert.deepEqual(sent, [undefined, why]);
      continue;
    }
    await assert.rejects(closing, /refused/);
    assert.deepEqual(sent, [undefined, why, { withdrawn: 'Bullpen could not close the ticket, so it took back the wait it had only set for that close' }]);
  }
});

test('BULLPEN-488: "Close them" takes every closed ticket out of the ready queue, and one that fails or is not live does not stop the rest', async () => {
  const named = ['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3'];
  const at = '2026-12-25T12:00:00.000Z';
  for (const [name, shipped, unreachable, stillReady, report] of [
    ['all closed', named, undefined, [], 'Closed as done: BULLPEN-1, BULLPEN-2, BULLPEN-3.'],
    ['one failing', named, 'BULLPEN-1', ['BULLPEN-1'], 'Closed as done: BULLPEN-2, BULLPEN-3.\nNot closed: BULLPEN-1 (Workbench answered 0).'],
    ['one not live', ['BULLPEN-2', 'BULLPEN-3'], undefined, ['BULLPEN-1'], 'Closed as done: BULLPEN-2, BULLPEN-3.\nNot closed: BULLPEN-1 (its work is not in the live release).'],
  ] as const) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    insertRelease(db, { id: 'r1', startedAt: at, head: 'abc', tickets: shipped, anchor: 'BULLPEN-2', closable: [], untrusted: named, reverted: [] });
    endRelease(db, 'r1', { state: 'succeeded', reason: 'live', at });
    const eventId = appendEvent(db, redactor, { actor: RELEASE_ACTOR, kind: 'ask', payload: { question: 'Close them?', options: LEFT_OPEN_OPTIONS, tickets: named, shippedIn: 'r1' } });
    const statuses = new Map([...named, 'BULLPEN-9'].map((id) => [id, 'ready']));
    const taskOf = (id: string) => ({ id, project_id: 'bullpen', status: statuses.get(id), version: 1, labels: [], held_for_human: [] });
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const id = url.pathname.split('/')[3];
      if (id === undefined) return Response.json({ items: [...statuses.keys()].map(taskOf).filter((task) => task.status === url.searchParams.get('status')) });
      if (id === unreachable) throw new Error('connection reset');
      if (init?.method === 'PATCH') statuses.set(id, String((JSON.parse(String(init.body)) as { status: string }).status));
      return Response.json(taskOf(id));
    }) as typeof fetch;
    const workbench = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fakeFetch, retryDelaysMs: [] });
    const reports: string[] = [];
    const handler = createShippedCloseHandler({ db, redactor, workbench, now: () => new Date(at), liveCommit: async () => 'abc', notify: async (notice) => { if (notice.kind === 'command_reply') reports.push(notice.text); } }, async (_reply: { askTap?: { eventId: number; optionIndex: number } }) => 'passed on');
    await handler({ askTap: { eventId, optionIndex: 0 } }, { kind: 'kevin_telegram', messageId: 1, text: 'Close them', tapped: true });
    assert.deepEqual(reports, [report], name);
    assert.deepEqual((await workbench.listReady('bullpen')).map((ticket) => ticket.id), [...stillReady, 'BULLPEN-9'], name);
  }
});
