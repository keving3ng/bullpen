import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Linter } from 'eslint';
import type { Rule } from 'eslint';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './store/db.js';
import { tryWithLimit } from './retry-limit.js';
import type { LimitedTry, RetryLimit, RetryStore } from './retry-limit.js';

const DOWN = new Error('down');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const fail = async (): Promise<never> => {
  throw DOWN;
};

interface Harness {
  store: RetryStore;
  told: string[];
  errors: string[];
  advance: (ms: number) => void;
  tellFails: (fails: boolean) => void;
  counted: () => number;
}

function harness(): Harness {
  const db = openDatabase(':memory:');
  const told: string[] = [];
  const errors: string[] = [];
  let nowMs = Date.parse('2026-12-29T12:00:00Z');
  let isTellFailing = false;
  const store: RetryStore = {
    db,
    now: () => new Date(nowMs),
    tellLost: async (lost, tries) => {
      if (isTellFailing) throw new Error('nobody heard');
      told.push(`${lost} after ${tries}`);
    },
    reportError: (message) => errors.push(message),
  };
  return {
    store, told, errors,
    advance: (ms) => { nowMs += ms; },
    tellFails: (fails) => { isTellFailing = fails; },
    counted: () => Number(db.prepare('SELECT COUNT(*) AS n FROM retry_counts').get()?.['n']),
  };
}

function failing(limit: RetryLimit, overrides: Partial<LimitedTry<never>> = {}): LimitedTry<never> {
  return { key: 'report:1', lost: 'the report for T-1', limit, isRetryable: () => true, run: fail, ...overrides };
}

test('BULLPEN-776: a retry without a key, a lost text, a tries limit of at most 10,000 and a time limit of at most 7 days is refused before anything runs', async () => {
  const good = { tries: 3, within: HOUR_MS, atLeast: 1 };
  const cases: Array<[string, Partial<LimitedTry<void>>]> = [
    ['no limit at all', { limit: undefined as unknown as RetryLimit }],
    ['no time limit', { limit: { tries: 3 } as RetryLimit }],
    ['zero tries', { limit: { tries: 0, within: HOUR_MS, atLeast: 1 } }],
    ['no tries before the time limit', { limit: { tries: 3, within: HOUR_MS } as RetryLimit }],
    ['more tries before the time limit than tries', { limit: { tries: 3, within: HOUR_MS, atLeast: 4 } }],
    ['a huge tries limit', { limit: { tries: Number.MAX_SAFE_INTEGER, within: HOUR_MS, atLeast: 1 } }],
    ['over 7 days', { limit: { tries: 3, within: 8 * DAY_MS, atLeast: 1 } }],
    ['endless time', { limit: { tries: 3, within: Number.POSITIVE_INFINITY, atLeast: 1 } }],
    ['no lost text', { limit: good, lost: undefined as unknown as string }],
    ['an empty lost text', { limit: good, lost: ' ' }],
    ['no key', { limit: good, key: '' }],
  ];
  for (const [name, overrides] of cases) {
    let ran = false;
    const run = async (): Promise<void> => {
      ran = true;
    };
    await assert.rejects(tryWithLimit(harness().store, { key: 'k', lost: 'a thing', limit: good, isRetryable: () => true, run, ...overrides }), /a retry needs a/, name);
    assert.equal(ran, false, name);
  }
});

test('BULLPEN-776: the helper keeps the count itself, gives up at the tries limit and says what was lost once', async () => {
  const t = harness();
  const attempt = failing({ tries: 3, within: DAY_MS, atLeast: 1 });
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'again', tries: 1, cause: DOWN });
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'again', tries: 2, cause: DOWN });
  assert.deepEqual(await tryWithLimit(t.store, failing({ tries: 3, within: DAY_MS, atLeast: 1 }, { key: 'report:2' })), { kind: 'again', tries: 1, cause: DOWN }, 'another key has its own count');
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'gave_up', tries: 3, cause: DOWN });
  assert.deepEqual(t.told, ['the report for T-1 after 3']);
  assert.equal(t.counted(), 1, 'the given-up key is forgotten');
});

test('BULLPEN-776: a retry gives up after its time limit with only 10 tries, and a success in between starts the count again', async () => {
  const t = harness();
  const attempt = failing({ tries: 1440, within: DAY_MS, atLeast: 10 });
  for (let tries = 1; tries < 10; tries += 1) {
    assert.equal((await tryWithLimit(t.store, attempt)).kind, 'again');
    t.advance(2 * HOUR_MS);
  }
  t.advance(6 * HOUR_MS);
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'gave_up', tries: 10, cause: DOWN });
  assert.deepEqual(t.told, ['the report for T-1 after 10']);
  assert.equal((await tryWithLimit(t.store, attempt)).kind, 'again');
  assert.deepEqual(await tryWithLimit(t.store, { ...attempt, run: async () => 'sent' }), { kind: 'ok', value: 'sent' });
  assert.equal(t.counted(), 0);
});

test('BULLPEN-776: time alone never gives up: after a long stop with few tries the retry goes on until enough tries were made', async () => {
  const t = harness();
  const attempt = failing({ tries: 1440, within: DAY_MS, atLeast: 4 });
  assert.equal((await tryWithLimit(t.store, attempt)).kind, 'again');
  t.advance(25 * HOUR_MS);
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'again', tries: 2, cause: DOWN });
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'again', tries: 3, cause: DOWN });
  assert.deepEqual(t.told, []);
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'gave_up', tries: 4, cause: DOWN });
});

test('BULLPEN-776: a give-up that cannot be said is counted too, and after 5 it stops with an error record', async () => {
  const t = harness();
  t.tellFails(true);
  const attempt = failing({ tries: 1, within: DAY_MS, atLeast: 1 });
  for (let unsaid = 1; unsaid < 5; unsaid += 1)
    assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'again', tries: unsaid, cause: DOWN, unsaid: 'nobody heard' });
  assert.deepEqual(t.errors, []);
  assert.deepEqual(await tryWithLimit(t.store, attempt), { kind: 'gave_up', tries: 5, cause: DOWN, unsaid: 'nobody heard' });
  assert.equal(t.errors.length, 1);
  assert.match(t.errors[0] ?? '', /report:1.*the report for T-1.*nobody heard/);
  assert.equal(t.counted(), 0);
});

test('BULLPEN-763: a refusal that no retry can fix ends at once and is not reported as given up', async () => {
  const t = harness();
  assert.deepEqual(await tryWithLimit(t.store, failing({ tries: 1, within: DAY_MS, atLeast: 1 }, { isRetryable: () => false })), { kind: 'refused', cause: DOWN });
  assert.deepEqual(t.told, []);
});

test('BULLPEN-776: a sleep inside a loop is reported, wherever the sleep comes from; a single wait is not', async () => {
  const loaded = (await import(pathToFileURL(join(resolve(import.meta.dirname, '..'), 'scripts/sleep-loop-rule.mjs')).href)) as { sleepInLoop: Rule.RuleModule };
  const plugins = { bullpen: { rules: { 'no-sleep-in-loop': loaded.sleepInLoop } } };
  const cases: Array<[string, number]> = [
    ['async function f() { for (;;) { try { await push(); break; } catch { await sleep(1000); } } }', 1],
    ['async function f() { while (busy()) await sleepUnlessAborted(5, signal); }', 1],
    ['async function f() { do { await deps.sleep(5); } while (busy()); }', 1],
    ['async function f() { for (const item of items) await this.sleep(5); }', 1],
    ['async function f() { await sleep(5); await push(); }', 0],
    ['async function f() { for (const item of items) later(async () => { await sleep(5); }); }', 0],
  ];
  for (const [code, expected] of cases) {
    const messages = new Linter().verify(code, [{ plugins, rules: { 'bullpen/no-sleep-in-loop': 'error' } }]);
    assert.equal(messages.length, expected, code);
  }
});
