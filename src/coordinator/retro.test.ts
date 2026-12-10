import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CreateTicketInput } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { decisionFromResult } from './finalize.js';
import { CoordinatorResult } from './result.js';
import { fileTicketIfRetroRecurs, recordRetro, retroIdempotencyKey } from './retro.js';
import type { RetroDeps, RetroSubject } from './retro.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const SUBJECT: RetroSubject = { project: 'overpour', workbenchProject: 'overpour', ticket: 'POUR-1', outcome: 'done' };
const GAP = { wrong_or_missing: 'Proof block format is rejected with no hint of the missing line' };

function harness(): { deps: RetroDeps; filed: CreateTicketInput[] } {
  const filed: CreateTicketInput[] = [];
  const deps: RetroDeps = {
    db: openDatabase(':memory:'),
    redactor: new Redactor(),
    now: () => NOW,
    createTicket: async (input) => { filed.push(input); return undefined; },
  };
  return { deps, filed };
}

test('BULLPEN-130: a result carries its micro-retro through to the blocked and done decisions, and a malformed one is dropped', () => {
  const base = { summary: 'x', evidence: {} };
  const done = CoordinatorResult.parse({ ...base, status: 'done', retro: GAP });
  assert.deepEqual(done.retro, GAP);
  const blocked = decisionFromResult(CoordinatorResult.parse({ ...base, status: 'blocked', retro: GAP }), false);
  assert.equal(blocked.kind === 'blocked' ? blocked.retro?.wrong_or_missing : undefined, GAP.wrong_or_missing);
  assert.equal(CoordinatorResult.parse({ ...base, status: 'done', retro: { slowed_by: 7 } }).retro, undefined);
});

test('BULLPEN-130: a retro is stored as an event and an empty one is not', () => {
  const { deps } = harness();
  recordRetro(deps, SUBJECT, {});
  assert.deepEqual(listEvents(deps.db, 0, 10), []);
  recordRetro(deps, SUBJECT, { ...GAP, slowed_by: 'waited on CI' });
  const [event] = listEvents(deps.db, 0, 10);
  assert.equal(event?.kind, 'retro');
  assert.equal(event?.ticket, 'POUR-1');
  assert.deepEqual(event?.payload, { outcome: 'done', slowedBy: 'waited on CI', wrongOrMissing: GAP.wrong_or_missing });
});

test('BULLPEN-130: a gap seen once files nothing; seen twice in 7 days files one check ticket in the owning project', async () => {
  const { deps, filed } = harness();
  recordRetro(deps, SUBJECT, GAP);
  assert.equal(await fileTicketIfRetroRecurs(deps, SUBJECT, GAP), false);
  const second = { ...SUBJECT, ticket: 'POUR-2' };
  recordRetro(deps, second, { wrong_or_missing: 'Proof block FORMAT is rejected with no hint of the missing line' });
  assert.equal(await fileTicketIfRetroRecurs(deps, second, GAP), true);
  assert.equal(filed.length, 1);
  assert.equal(filed[0]?.projectId, 'overpour');
  assert.equal(filed[0]?.status, 'needs_spec');
  assert.match(filed[0]?.description ?? '', /POUR-1, POUR-2/);
  assert.equal(filed[0]?.idempotencyKey, retroIdempotencyKey('overpour', 'proof block format is rejected with no hint of the missing line'));
});

test('BULLPEN-130: a gap older than 7 days or in another project does not count', async () => {
  const { deps, filed } = harness();
  const old = new Date(NOW.getTime() - 8 * 86_400_000).toISOString();
  deps.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'retro', 'retro', 'overpour', 'POUR-0', NULL, ?)")
    .run(old, JSON.stringify({ wrongOrMissing: GAP.wrong_or_missing }));
  deps.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'retro', 'retro', 'other', 'OTH-1', NULL, ?)")
    .run(NOW.toISOString(), JSON.stringify({ wrongOrMissing: GAP.wrong_or_missing }));
  recordRetro(deps, SUBJECT, GAP);
  assert.equal(await fileTicketIfRetroRecurs(deps, SUBJECT, GAP), false);
  assert.deepEqual(filed, []);
});
