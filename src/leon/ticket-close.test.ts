import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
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
  const state = (): TicketState => ({ ticket: { ...ticket } as WorkbenchTicket, blocker: undefined, ...(status === 'blocked' ? { rawBlocker: BLOCKER } : {}) });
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
        ticket.status = next;
        ticket.version += 1;
        return { ...ticket } as WorkbenchTicket;
      },
    },
  };
  const close = (as: 'done' | 'cancelled'): Promise<void> => closeWithRecord(deps, state(), { status: as, actor: 'leon', reason: 'not needed' }, 'Reason.');
  return { db, deps, ticket, statuses, close };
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

test('BULLPEN-650: a half-done reopen is kept from triage and finishes on the next ask', async () => {
  let down = false;
  const h = setup('blocked', (next) => down && next === 'blocked');
  await h.close('done');
  down = true;
  assert.match(await reopenClosed(h.deps, 'T-1'), /only partly reopened/);
  assert.equal(isHalfReopened(h.db, 'T-1', h.ticket.version), true);
  assert.equal(isHalfReopened(h.db, 'T-1', h.ticket.version + 1), false, 'an edit by someone else frees it for triage');
  down = false;
  assert.equal(await reopenClosed(h.deps, 'T-1'), 'T-1 reopened as blocked');
  assert.equal(isHalfReopened(h.db, 'T-1', h.ticket.version), false);
});

test('BULLPEN-650: a refused close from needs_spec puts the ticket back', async () => {
  const h = setup('needs_spec', (next) => next === 'done');
  await assert.rejects(h.close('done'), /refused/);
  assert.deepEqual(h.statuses, ['blocked', 'needs_spec']);
});
