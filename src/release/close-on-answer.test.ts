import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { Notice } from '../messaging/notifier.js';
import { createShippedCloseHandler } from './close-on-answer.js';
import type { ShippedCloseDeps } from './close-on-answer.js';

const NOW = new Date('2026-12-12T15:00:00Z');
const HELD: Record<string, Partial<WorkbenchTicket>> = {
  'BULLPEN-1': { kevinHeld: true },
  'BULLPEN-2': { labels: ['human-step'] },
  'BULLPEN-3': { labels: ['hold'] },
};

const USERS_BLOCKER = { cause: 'user_input', reason: 'q', resolutionOwner: 'user' };

async function tapClose(held: Record<string, Partial<WorkbenchTicket>>, liveCommit: ShippedCloseDeps['liveCommit'], newer?: string): Promise<{ closed: string[]; report: string; fresh: Notice[]; tapAgain: () => Promise<unknown> }> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const tickets = Object.keys(held);
  db.prepare("INSERT INTO self_releases (id, started_at, head, tickets, anchor, state, reverted) VALUES ('r1', ?, 'h', ?, 'a', 'succeeded', '[]')")
    .run(NOW.toISOString(), JSON.stringify(tickets));
  if (newer !== undefined) db.prepare("INSERT INTO self_releases (id, started_at, head, tickets, anchor, state, reverted) VALUES ('r2', ?, 'i', '[]', 'a', ?, '[]')").run(NOW.toISOString(), newer);
  const eventId = appendEvent(db, redactor, { actor: 'release', kind: 'ask', payload: { shippedIn: 'r1', tickets, options: ['Close them', 'Leave them open'], question: 'Close?' } });
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'ask'").get();
  const read = (id: string): WorkbenchTicket => ({ id, projectId: 'bullpen', title: 't', description: '', acceptance: '', status: 'blocked', version: 1, labels: [], priority: 2, createdBy: 'human', ...held[id] });
  const closed: string[] = [];
  const reports: string[] = [];
  const fresh: Notice[] = [];
  const deps = {
    db, redactor, now: () => NOW, liveCommit, notify: async (notice: Notice) => void (notice.kind === 'command_reply' ? reports.push(notice.text) : fresh.push(notice)),
    workbench: {
      getTicketState: async (id: string) => ({ ticket: read(id), claimActive: false, blocker: USERS_BLOCKER, retypedByAgent: false }),
      updateTicket: async (id: string, _version: number, patch: Record<string, unknown>) => {
        if (patch['status'] === 'done') closed.push(id);
        return read(id);
      },
      comment: async () => undefined,
      kevinHold: { place: async () => undefined, lift: async () => undefined },
    },
  } as unknown as ShippedCloseDeps;
  const handler = createShippedCloseHandler<{ askTap?: { eventId: number; optionIndex: number } }>(deps, async () => 'passed on');
  const reply = await handler({ askTap: { eventId: Number(row?.['id'] ?? eventId), optionIndex: 0 } }, { kind: 'kevin_telegram', messageId: 1, text: 'Close them', tapped: true });
  assert.doesNotMatch(String(reply), /passed on|failed part way/, String(reply));
  const tapAgain = async (): Promise<unknown> => {
    const [, askId, optionIndex] = String(fresh.at(-1)?.buttons?.[0]?.data).split(':');
    return handler({ askTap: { eventId: Number(askId), optionIndex: Number(optionIndex) } }, { kind: 'kevin_telegram', messageId: 2, text: 'Close them', tapped: true });
  };
  return { closed, report: reports.join(' '), fresh, tapAgain };
}

test('BULLPEN-769: "Close them" leaves open a ticket Kevin has since taken back', async () => {
  const { closed, report } = await tapClose(HELD, async () => 'h');
  assert.deepEqual(closed, [], `closed tickets Kevin holds: ${report}`);
  assert.match(report, /^Not closed: BULLPEN-1 \(it is held for you/);
});

test('BULLPEN-769: his tap closes a ticket that only waits on him while the release is live, and nothing otherwise', async () => {
  const cases: Array<[string, ShippedCloseDeps['liveCommit'], string]> = [
    ['live', async () => 'h', 'Closed as done: BULLPEN-9.'],
    ['another release is live', async () => 'older', 'Not closed: BULLPEN-9 (that release is no longer what is live).'],
    ['no answer', async () => undefined, 'Not closed: BULLPEN-9 (what is live could not be read).'],
    ['BULLPEN-769: rolled back to an unrecorded release', async () => null, "Not closed: BULLPEN-9 (Keg's newest release records no commit, so what is live cannot be told until a release records one)."],
    ['the read fails', async () => { throw new Error('keg down'); }, 'Not closed: BULLPEN-9 (what is live could not be read).'],
  ];
  for (const [name, liveCommit, expected] of cases) {
    assert.equal((await tapClose({ 'BULLPEN-9': {} }, liveCommit)).report, expected, name);
  }
});

test('BULLPEN-769: a tap refused for a passing reason comes back with new buttons that close the ticket later', async () => {
  let running: string | undefined;
  const { closed, fresh, tapAgain } = await tapClose({ 'BULLPEN-9': {} }, async () => running);
  assert.deepEqual(fresh.map((notice) => notice.buttons?.map((button) => button.label)), [['Close them', 'Leave them open']]);
  assert.match(String(fresh[0]?.text), /Nothing was closed for BULLPEN-9: what is live could not be read\./);
  running = 'h';
  await tapAgain();
  assert.deepEqual(closed, ['BULLPEN-9']);
});

test('BULLPEN-769: a newer release still going out means wait, and a lasting refusal asks nothing again', async () => {
  const waiting = await tapClose({ 'BULLPEN-9': {} }, async () => 'h', 'submitted');
  assert.deepEqual(waiting.closed, []);
  assert.equal(waiting.report, 'Not closed: BULLPEN-9 (a newer release is still going out, so wait until it has finished).');
  assert.equal(waiting.fresh.length, 1);
  assert.equal((await tapClose({ 'BULLPEN-9': {} }, async () => 'older')).fresh.length, 0);
});
