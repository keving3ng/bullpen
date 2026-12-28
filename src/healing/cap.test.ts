import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { CAP_CONDITION, CAP_LABEL, capFingerprint } from './cap.js';
import { capReleaseCondition, repeatFailureCondition, type CappedTicket } from './conditions.js';
import { Healer } from './healer.js';
import { blockRepeatedTicket, cappedTicketReader, releaseCap } from './build.js';

const TEXT = { description: 'Fix the parser', acceptance: 'Tests pass' };

test('capFingerprint changes only when the ticket text changes', () => {
  assert.equal(capFingerprint(TEXT), capFingerprint({ ...TEXT }));
  assert.notEqual(capFingerprint(TEXT), capFingerprint({ ...TEXT, acceptance: 'Tests pass and lint is clean' }));
  assert.notEqual(capFingerprint(TEXT), capFingerprint({ ...TEXT, description: 'Fix the lexer' }));
});

test('a capped ticket whose text did not change is not released (no loop)', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const fingerprint = capFingerprint(TEXT);
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-9', payload: { condition: CAP_CONDITION, action: 'cap', ok: 1, fingerprint } });
  const released: string[] = [];
  const condition = capReleaseCondition({
    db,
    cappedTickets: async (): Promise<CappedTicket[]> => [{ project: 'vivi', ticket: 'VIVI-9', fingerprint }],
    release: async (ticket) => { released.push(ticket); return 'released'; },
  });
  assert.deepEqual(await condition.detect(), []);
  assert.deepEqual(released, []);
});

test('a capped ticket whose text changed gets exactly one release per cap', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-9', payload: { condition: CAP_CONDITION, action: 'cap', ok: 1, fingerprint: capFingerprint(TEXT) } });
  const changed: CappedTicket = { project: 'vivi', ticket: 'VIVI-9', fingerprint: capFingerprint({ ...TEXT, acceptance: 'new' }) };
  const condition = capReleaseCondition({ db, cappedTickets: async () => [changed], release: async () => 'released' });
  const findings = await condition.detect();
  assert.deepEqual(findings.map((finding) => finding.ticket), ['VIVI-9']);
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-9', payload: { condition: 'cap_release', action: 'fix', ok: 1, fix: 'release_cap' } });
  assert.deepEqual(await condition.detect(), [], 'the same cap is not released twice');
});

test('BULLPEN-457: a capped ticket with unreadable labels is blocked until Kevin looks, without writing labels or recording a cap', async () => {
  const updates: Array<{ patch: Record<string, unknown> }> = [];
  const workbench = {
    getTicketState: async () => ({ ticket: { id: 'VIVI-9', status: 'ready', version: 3, labels: [], labelsUnreadable: true, description: TEXT.description, acceptance: TEXT.acceptance } }),
    updateTicket: async (_id: string, _version: number, patch: Record<string, unknown>) => { updates.push({ patch }); return {} as never; },
  };
  const fingerprints: string[] = [];
  await blockRepeatedTicket(workbench as never, 'VIVI-9', 'failed 3 times', 1_000_000_000, (fingerprint) => fingerprints.push(fingerprint));
  const patch = updates[0]?.patch ?? {};
  assert.equal('labels' in patch, false);
  assert.equal(JSON.stringify(patch).includes('hold_cleared'), false);
  const { check_after: checkAfter, ...blocker } = patch.blocker as Record<string, unknown>;
  assert.equal(typeof checkAfter, 'number');
  assert.deepEqual(blocker, { cause: 'resource', reason: "Bullpen's self-check stopped retrying: failed 3 times", resolution: { owner: 'agent', action: 'Waits for Kevin to say what happens next' } });
  assert.deepEqual(fingerprints, [], 'no cap label was set, so no cap is recorded');
  assert.ok(!JSON.stringify(patch).includes(CAP_LABEL));
});

test('after a cap is released, one failed attempt blocks the ticket again', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = Date.now();
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', project: 'vivi', ticket: 'VIVI-9', payload: { condition: 'repeat_failure', action: 'fix', ok: 1, fix: 'block_ticket' } });
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-9', payload: { condition: 'cap_release', action: 'fix', ok: 1, fix: 'release_cap' } });
  const attemptEnd = new Date(Date.now() + 1_000).toISOString();
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('after', 'vivi', 'VIVI-9', 0, 'blocked', ?, ?, 'blocked')")
    .run(attemptEnd, attemptEnd);
  appendEvent(db, redactor, { actor: 'coord', kind: 'blocked', project: 'vivi', ticket: 'VIVI-9', payload: { runId: 'after', reason: 'npm test failed' } });
  const blocks: string[] = [];
  const condition = repeatFailureCondition({
    db, now: () => now, failures: 3, windowMs: 7 * 24 * 3_600_000, since: 0, activeTickets: () => new Set(),
    block: async (_project, ticket) => { blocks.push(ticket); return 'blocked'; },
  });
  const healer = new Healer({ conditions: [condition], record: (event) => appendEvent(db, redactor, event), notify: async () => undefined, now: () => now });
  await healer.check();
  assert.deepEqual(blocks, ['VIVI-9'], 'one failure after the release is enough');
});

test('BULLPEN-461: one unreadable capped ticket stops no other, is reported once, and closed or released tickets are not read again', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  for (const ticket of ['VIVI-1', 'VIVI-2', 'VIVI-3', 'VIVI-4']) {
    appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket, payload: { condition: CAP_CONDITION, action: 'cap', ok: 1, fingerprint: capFingerprint(TEXT) } });
  }
  appendEvent(db, redactor, { actor: 'bullpen', kind: 'healing', ticket: 'VIVI-4', payload: { condition: 'cap_release', action: 'fix', ok: 1, fix: 'release_cap' } });
  const reads: string[] = [];
  const workbench = {
    getTicketState: async (id: string) => {
      reads.push(id);
      if (id === 'VIVI-1') throw new Error('not found');
      return { ticket: { id, projectId: 'vivi', status: id === 'VIVI-2' ? 'done' : 'blocked', labels: [CAP_LABEL], ...TEXT } };
    },
  };
  const events: unknown[] = [];
  const read = cappedTicketReader(db, workbench as never, (event) => events.push(event));
  for (const pass of [1, 2]) assert.deepEqual((await read()).map((capped) => capped.ticket), ['VIVI-3'], `pass ${pass}`);
  assert.deepEqual(reads, ['VIVI-1', 'VIVI-2', 'VIVI-3', 'VIVI-1', 'VIVI-3']);
  assert.equal(events.length, 1);
});

test('BULLPEN-464: the capped blocker names only the edits that release the cap', async () => {
  const actions: string[] = [];
  const workbench = {
    getTicketState: async () => ({ ticket: { id: 'VIVI-9', status: 'ready', version: 3, labels: [], ...TEXT } }),
    updateTicket: async (_id: string, _version: number, patch: { blocker: { resolution: { action: string } } }) => { actions.push(patch.blocker.resolution.action); return {} as never; },
  };
  await blockRepeatedTicket(workbench as never, 'VIVI-9', 'failed 3 times', 1_000_000_000, () => undefined);
  assert.deepEqual(actions, ["Waits until the ticket's description or acceptance is edited, which removes the cap label"]);
});

test('BULLPEN-455: a cap release says whether the ticket returns to Ready, and unreadable labels are not a release', async () => {
  const workbenchWith = (ticket: Record<string, unknown>, rawBlocker?: Record<string, unknown>) => ({
    getTicketState: async () => ({ ticket: { id: 'VIVI-9', status: 'blocked', version: 3, labels: [CAP_LABEL], ...ticket }, rawBlocker }),
    updateTicket: async () => ({}) as never,
  });
  const capBlocker = { resolution: { condition: { kind: 'hold_cleared', label: CAP_LABEL } } };
  assert.equal(await releaseCap(workbenchWith({}, capBlocker) as never, 'VIVI-9'), 'removed the cap label; the ticket returns to Ready at its next weekly check');
  assert.equal(await releaseCap(workbenchWith({}, { resolution: { owner: 'user' } }) as never, 'VIVI-9'), "removed the cap label; the ticket's own blocker stays");
  await assert.rejects(releaseCap(workbenchWith({ labelsUnreadable: true }) as never, 'VIVI-9'), /labels are unreadable/);
});
