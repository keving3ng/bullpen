import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunReports } from './coordinator/run-report.js';
import { openDatabase } from './store/db.js';
import { connectPreflightPosts } from './triage/preflight-post.js';
import { createUsageRowSink, unknownUsage } from './usage/usage-rows.js';
import { createWorkbenchOutbox } from './workbench-outbox.js';
import type { OutboxAnswer, OutboxPost } from './workbench-outbox.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-12-29T12:00:00Z');
const TRIES_BEFORE_TIME_COUNTS = 30;

function outboxHarness() {
  const db = openDatabase(':memory:');
  const clock = { at: START };
  const told: string[] = [];
  const now = (): Date => new Date(clock.at);
  const outbox = createWorkbenchOutbox({ db, now, tellLost: async (lost) => { told.push(lost); }, reportError: () => undefined });
  const flushTimes = async (times: number): Promise<void> => {
    for (let count = 0; count < times; count += 1) await outbox.flush();
  };
  return { db, clock, told, now, outbox, flushTimes };
}

test('BULLPEN-791: a post Workbench never takes is given up after 7 days and said to be lost, and the ones behind it still go out', async () => {
  for (const answer of ['unanswered', 'kept'] as const satisfies readonly OutboxAnswer[]) {
    const h = outboxHarness();
    const waiting = new Set(['bad', 'good']);
    const sent: string[] = [];
    const postOf = (name: string): OutboxPost => ({
      key: name, lost: `the ${name} one`,
      send: async () => {
        if (name === 'bad') return answer;
        sent.push(name);
        waiting.delete(name);
        return 'settled';
      },
      giveUp: () => { waiting.delete(name); },
    });
    h.outbox.add({ pending: () => [...waiting].map(postOf), tell: () => undefined });
    await h.flushTimes(TRIES_BEFORE_TIME_COUNTS);
    assert.deepEqual([h.told, waiting.has('bad')], [[], true], `${answer}: many tries on one day are not enough`);
    assert.deepEqual(sent, answer === 'kept' ? ['good'] : [], `${answer}: only a post without an answer ends the pass`);
    h.clock.at = START + 7 * DAY_MS - 1;
    await h.outbox.flush();
    assert.deepEqual([h.told, waiting.has('bad')], [[], true], `${answer}: it is still tried just before 7 days are over`);
    h.clock.at = START + 7 * DAY_MS;
    await h.outbox.flush();
    assert.deepEqual([h.told, [...waiting], sent], [['the bad one'], [], ['good']], answer);
  }
});

test('BULLPEN-791: usage rows, run reports and preflight results are each given up once and not sent again', async () => {
  const h = outboxHarness();
  const { db, now, outbox } = h;
  let posts = 0;
  const refuse = async (): Promise<never> => {
    posts += 1;
    throw new TypeError('fetch failed');
  };
  const onError = (): void => undefined;
  const usage = createUsageRowSink({ db, outbox, now, poster: { post: refuse }, onError });
  const reports = createRunReports({ db, outbox, now, reporter: () => ({ report: refuse }), onError });
  connectPreflightPosts({ db, outbox, now, poster: { record: refuse, invalidate: refuse }, fingerprint: () => 'f', everySeconds: 1, onError });
  const recordedAt = now().toISOString();
  usage.record({ key: 'u', sessionId: 's', ticketId: 'POUR-1', source: 'coordinator', runId: 'r', attempt: 1, chosenModel: null, ...unknownUsage(), flags: [], recordedAt });
  reports.open({ runId: 'r', agent: 'a', ticketId: 'POUR-1', startedAtMs: START });
  reports.close('r', 'succeeded');
  const check = (): void => {
    db.prepare("INSERT OR REPLACE INTO capability_verdicts (ticket, workbench_project, project, version, fingerprint, verdict, gaps, checked_at, changed_at) VALUES ('POUR-1', 'pour', 'pour', 1, 'f', 'supported', '[]', ?, ?)").run(now().toISOString(), recordedAt);
  };
  check();
  await h.flushTimes(TRIES_BEFORE_TIME_COUNTS);
  h.clock.at += 7 * DAY_MS;
  check();
  await outbox.flush();
  assert.deepEqual([...h.told].sort(), ['the report of a run on POUR-1', 'the token use of one session on POUR-1', 'which tickets a run can do right now']);
  const postsWhenGivenUp = posts;
  await outbox.flush();
  assert.deepEqual([posts, h.told.length], [postsWhenGivenUp, 3]);
});
