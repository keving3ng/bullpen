import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVENT_LOG_CAPACITY, EventLog } from './event-log.js';
import type { WebEvent } from './events.js';
import { toWebEvent, toWebEvents } from './events.js';
import { formatPercent } from './format.js';
import { INITIAL_BACKOFF_MS, MAX_BACKOFF_MS, nextBackoff } from './stream-client.js';

function event(id: number, ticket = 'T-1'): WebEvent {
  return { id, ts: '', actor: 'a', kind: 'test', project: 'p', ticket, payload: {} };
}

test('the event log dedupes by id and keeps the newest within capacity', () => {
  const log = new EventLog();
  assert.equal(log.add([event(1), event(2)]), 2);
  assert.equal(log.add([event(2), event(3)]), 1);
  assert.equal(log.maxId(), 3);
  assert.deepEqual(log.newest(2).map((item) => item.id), [3, 2]);
  log.add(Array.from({ length: EVENT_LOG_CAPACITY + 5 }, (_, index) => event(index + 10)));
  assert.equal(log.newest(EVENT_LOG_CAPACITY + 10).length, EVENT_LOG_CAPACITY);
  assert.equal(log.newest(1)[0]?.id, EVENT_LOG_CAPACITY + 14);
});

test('BULLPEN-684: the event log leaves tool call timings out of the feed', () => {
  const log = new EventLog();
  assert.equal(log.add([event(1), { ...event(2), kind: 'tool_end' }]), 1);
  assert.deepEqual(log.newest(2).map((item) => item.id), [1]);
});

test('a coordinator detail reads its ticket\'s newest events', () => {
  const log = new EventLog();
  log.add([event(1, 'A'), event(2, 'B'), event(3, 'A'), event(4, 'A')]);
  assert.deepEqual(log.newestForTicket('A', 2).map((item) => item.id), [4, 3]);
});

test('events from the API are checked before use', () => {
  assert.equal(toWebEvent({ ts: 'x' }), undefined);
  assert.equal(toWebEvent('nope'), undefined);
  const parsed = toWebEvent({ id: 5, ts: 't', actor: 'leon', kind: 'message', payload: { text: 'hi' }, project: 7 });
  assert.deepEqual(parsed, { id: 5, ts: 't', actor: 'leon', kind: 'message', project: '', ticket: '', payload: { text: 'hi' } });
  assert.equal(toWebEvents([{ id: 1 }, null, { id: 'x' }]).length, 1);
});

test('the stream reconnect backoff doubles from 1 s to a 30 s cap', () => {
  assert.equal(nextBackoff(INITIAL_BACKOFF_MS), 2_000);
  assert.equal(nextBackoff(16_000), MAX_BACKOFF_MS);
  assert.equal(nextBackoff(MAX_BACKOFF_MS), MAX_BACKOFF_MS);
});

test('usage utilization is a 0–1 fraction shown as a percentage', () => {
  assert.equal(formatPercent(0.01), '1%');
  assert.equal(formatPercent(0.42), '42%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatPercent(undefined), '');
});
