import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { openDatabase } from '../../store/db.js';
import { CONTRACT_VERSION } from './contract.js';
import type { SendBatch } from './contract.js';
import { Delivery } from './delivery.js';
import { Spool } from './spool.js';

const HOUR_MS = 60 * 60 * 1000;
const LONGEST_WAIT_MS = 5_000;

async function deliverWith(t: TestContext, send: SendBatch, msPerTry: number): Promise<{ failure: unknown; lost: string[]; hours: number }> {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spool = new Spool(join(dir, 'spool'));
  spool.append({ kind: 'line', text: 'hello' });
  const lost: string[] = [];
  let at = 0;
  const retries = { db: openDatabase(':memory:'), now: () => new Date(at), tellLost: async (text: string) => { lost.push(text); }, reportError: () => undefined };
  const delivery = new Delivery({
    spool, runId: 'run-1', retries, log: () => undefined,
    send: async (batch) => {
      at += msPerTry;
      return send(batch);
    },
  });
  delivery.finish();
  const outcome = { isOver: false, failure: undefined as unknown };
  const running = delivery.run().catch((error: unknown) => { outcome.failure = error; }).finally(() => { outcome.isOver = true; });
  for (let turn = 0; turn < 1_000 && !outcome.isOver; turn += 1) {
    await nextTurn();
    t.mock.timers.tick(LONGEST_WAIT_MS);
  }
  assert.ok(outcome.isOver, 'the delivery ends');
  await running;
  return { failure: outcome.failure, lost, hours: Math.floor(at / HOUR_MS) };
}

test('BULLPEN-791: output the receiver never takes is given up after 12 hours, with an error that says so', async (t) => {
  const cases: Array<[string, SendBatch, RegExp]> = [
    ['no answer', async () => { throw new TypeError('fetch failed'); }, /took nothing in \d+ tries: fetch failed/],
    ['an answer that takes no record', async () => ({ contractVersion: CONTRACT_VERSION, ackedThrough: 0 }), /took nothing in \d+ tries: the receiver still holds records only up to 0/],
  ];
  for (const [name, send, expected] of cases) {
    await t.test(name, async (inner) => {
      const { failure, lost, hours } = await deliverWith(inner, send, HOUR_MS / 3);
      assert.match(String(failure), expected);
      assert.equal(hours, 12);
      assert.deepEqual(lost, ['the output of run run-1 after record 0']);
    });
  }
});

test('BULLPEN-791: a receiver that is down for less than the limit still gets the output', async (t) => {
  let tries = 0;
  const { failure, lost } = await deliverWith(t, async () => {
    tries += 1;
    if (tries < 100) throw new TypeError('fetch failed');
    return { contractVersion: CONTRACT_VERSION, ackedThrough: 1 };
  }, LONGEST_WAIT_MS);
  assert.deepEqual([failure, lost, tries], [undefined, [], 100]);
});
