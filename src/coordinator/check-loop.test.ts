import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CreateTicketInput } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { checkIdempotencyKey, fileCheckTicketIfRecurring, isCheckFix, MISSING_CHECK_NOTE, missingCheckNote, normalizeReason, RECURRENCE_WINDOW_DAYS } from './check-loop.js';

const PROJECT = 'bullpen';
const NOW = new Date('2026-12-10T12:00:00Z');
const SELF_DEPLOY_BLOCKER = 'self-deploy failed: the reviewer blocked the change';

function blockedEvent(db: ReturnType<typeof openDatabase>, ticket: string, reason: string, extra: Record<string, unknown> = {}): void {
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'blocked', project: PROJECT, ticket, payload: { reason, ...extra } });
}

function fakeWorkbench(): { filed: Map<string, CreateTicketInput>; createTicket: (input: CreateTicketInput) => Promise<unknown> } {
  const filed = new Map<string, CreateTicketInput>();
  return { filed, createTicket: async (input) => { if (!filed.has(input.idempotencyKey)) filed.set(input.idempotencyKey, input); return input; } };
}

function loop(db: ReturnType<typeof openDatabase>, createTicket: (input: CreateTicketInput) => Promise<unknown>): Parameters<typeof fileCheckTicketIfRecurring>[0] {
  return { db, redactor: new Redactor(), now: () => NOW, createTicket };
}

const BLOCKER = { project: PROJECT, workbenchProject: 'bullpen', reason: SELF_DEPLOY_BLOCKER };

test('BULLPEN-115: the same blocker twice files exactly one check ticket naming both evidence tickets, even when it keeps coming back', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  blockedEvent(db, 'BULLPEN-40', `${SELF_DEPLOY_BLOCKER}\n\nDetails: reviewing HEAD~1..${'a'.repeat(40)}`);
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), BLOCKER), false, 'once is not a pattern');
  blockedEvent(db, 'BULLPEN-54', `${SELF_DEPLOY_BLOCKER}\n\nDetails: reviewing HEAD~1..${'b'.repeat(40)}`);
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), BLOCKER), true);
  blockedEvent(db, 'BULLPEN-89', SELF_DEPLOY_BLOCKER);
  await fileCheckTicketIfRecurring(loop(db, bench.createTicket), BLOCKER);
  assert.equal(bench.filed.size, 1, 'one idempotency key, one ticket');
  const ticket = [...bench.filed.values()][0];
  assert.equal(ticket?.title, `Add a check for: ${SELF_DEPLOY_BLOCKER}`);
  assert.deepEqual(ticket?.labels, ['slop-proof', 'check']);
  assert.equal(ticket?.status, 'needs_spec', 'coordinator-written text never starts a run by itself');
  assert.match(ticket?.description ?? '', /Evidence tickets: BULLPEN-40, BULLPEN-54/);
  assert.match(ticket?.description ?? '', /<untrusted source="coordinator">/);
  assert.equal(ticket?.idempotencyKey, checkIdempotencyKey(PROJECT, normalizeReason(SELF_DEPLOY_BLOCKER)));
  db.close();
});

test('BULLPEN-115: only the same project\'s coordinator blockers inside the window count', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  blockedEvent(db, 'BULLPEN-40', SELF_DEPLOY_BLOCKER, { cause: 'user_input' });
  blockedEvent(db, 'BULLPEN-41', 'Bullpen could not start the coordinator: no disk');
  blockedEvent(db, 'BULLPEN-42', 'a different blocker entirely');
  appendEvent(db, new Redactor(), { actor: 'bullpen', kind: 'blocked', project: 'overpour', ticket: 'POUR-1', payload: { reason: SELF_DEPLOY_BLOCKER } });
  const old = new Date(NOW.getTime() - (RECURRENCE_WINDOW_DAYS + 1) * 86_400_000).toISOString();
  db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'bullpen', 'blocked', ?, 'BULLPEN-43', ?)").run(old, PROJECT, JSON.stringify({ reason: SELF_DEPLOY_BLOCKER }));
  blockedEvent(db, 'BULLPEN-44', SELF_DEPLOY_BLOCKER);
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), BLOCKER), false, 'one counted blocker only');
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), { ...BLOCKER, reason: 'Bullpen could not start the coordinator: no disk' }), false, 'Bullpen\'s own reasons are not coordinator findings');
  assert.equal(bench.filed.size, 0);
  db.close();
});

test('BULLPEN-218: a run that waits for the release job or other work files no check ticket, however often it comes back', async () => {
  const db = openDatabase(':memory:');
  const bench = fakeWorkbench();
  const reason = 'The fix is merged but not live yet: it ships with the next release of everything waiting on main.';
  for (const ticket of ['BULLPEN-214', 'BULLPEN-178']) blockedEvent(db, ticket, reason, { cause: 'dependency' });
  for (const ticket of ['BULLPEN-300', 'BULLPEN-301']) blockedEvent(db, ticket, `BENCH-441 ${reason}`, { cause: 'release' });
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), { ...BLOCKER, reason: `BENCH-441 ${reason}` }), false, 'BENCH-441');
  assert.equal(await fileCheckTicketIfRecurring(loop(db, bench.createTicket), { ...BLOCKER, reason }), false);
  assert.equal(bench.filed.size, 0);
  db.close();
});

test('BULLPEN-115: the reason is reduced to its cause, so ids, hashes, paths and numbers do not split a recurrence', () => {
  const cases: [string, string][] = [
    ['The reviewer blocked BULLPEN-54: diff base 94419ca3 is wrong', 'the reviewer blocked #: diff base # is wrong'],
    ['tests fail in src/web/health.ts (3 failing)\n\nDetails: stack', 'tests fail in # (# failing)'],
  ];
  for (const [reason, expected] of cases) assert.equal(normalizeReason(reason), expected, reason);
});

test('BULLPEN-115: a fix for a recorded blocker that changes no test or check is flagged; one that does, or an unlisted diff, is not', () => {
  const cases: [string, boolean, string[] | undefined, string | undefined][] = [
    ['no check changed', true, ['src/web/health.ts', 'docs/OPERATIONS.md'], MISSING_CHECK_NOTE],
    ['a test changed', true, ['src/web/health.ts', 'src/web/health.test.ts'], undefined],
    ['a check script changed', true, ['scripts/check-tests.mjs'], undefined],
    ['not a fix', false, ['src/web/health.ts'], undefined],
    ['paths unknown', true, undefined, undefined],
  ];
  for (const [label, fix, paths, expected] of cases) assert.equal(missingCheckNote(fix, paths), expected, label);
  assert.equal(isCheckFix(['correction-check'], false), true, 'by label');
  assert.equal(isCheckFix(['feature'], true), true, 'by an earlier blocked run');
  assert.equal(isCheckFix(['feature'], false), false);
});
