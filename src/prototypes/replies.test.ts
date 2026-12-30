import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createHealthServer } from '../health.js';
import { openDatabase } from '../store/db.js';
import { savePrototype } from '../store/prototypes.js';
import { Redactor } from '../store/redact.js';

const TOKEN = 'made-up-token';
const KEVIN = 4242;

async function postReply(...bodies: Record<string, unknown>[]): Promise<{ status: number; dropped: string[] }> {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const now = (): Date => new Date('2026-12-08T10:00:00Z');
  savePrototype(db, { name: 'gut-check', workbenchProject: 'gutcheck', state: 'active' }, now());
  const dropped: string[] = [];
  const server = createHealthServer({
    isDbOk: () => true, lastPollOkAt: () => undefined, lastSchedulerTickAt: () => undefined, startedAt: 0, now: () => 0,
    botkit: {
      db, redactor, now, token: async () => TOKEN,
      replies: {
        db, redactor, now, ownerId: KEVIN,
        workbench: { createTicket: async () => assert.fail('not used') },
        keep: async () => undefined,
        drop: async (name) => void dropped.push(name),
        route: async () => assert.fail('not used'),
        facts: async () => [],
      },
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let status = 0;
  for (const body of bodies) {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/botkit/replies`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
    });
    await response.json();
    status = response.status;
  }
  server.close();
  return { status, dropped };
}

test('BULLPEN-799: a prototype reply with no sender is refused', async () => {
  const seen = await postReply({ id: '1:1', prototype: 'gut-check', text: 'drop it' });
  assert.deepEqual([seen.status, seen.dropped], [422, []]);
});

test('BULLPEN-799: "drop it" from Kevin asks first and drops only after his yes', async () => {
  const seen = await postReply({ id: '1:2', prototype: 'gut-check', text: 'drop it', from: KEVIN });
  assert.deepEqual(seen.dropped, [], 'the prototype was dropped with no confirmation');
  const answers: Array<[string, string[]]> = [['yes', ['gut-check']], ['no', []]];
  for (const [answer, dropped] of answers) {
    const after = await postReply({ id: '1:2', prototype: 'gut-check', text: 'drop it', from: KEVIN }, { id: '1:3', prototype: 'gut-check', text: answer, from: KEVIN });
    assert.deepEqual(after.dropped, dropped, answer);
  }
});
