import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Notice } from './messaging/notifier.js';
import { createOwnerMessageRouter } from './owner-router.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';
import { createTelegram } from './telegram.js';
import type { OwnerMessage } from './telegram.js';
import { areStartsPaused, isBeckwithAlways, liveBeckwithRunLimit } from './usage/live-limits.js';
import { currentRunCeiling, Pacer } from './usage/pacer.js';
import { dailyCap } from './usage/weekly-pace.js';

const OWNER = 42;
const STRANGER = 99;
const TZ = 'America/Toronto';
const LIMITS = { daytime: 3, sprint: 3 };
const DAYTIME = new Date('2026-12-15T17:00:00Z');
const CODED_SPRINT_DAY = new Date('2026-12-09T17:00:00Z');
const LIMIT_REFUSAL = 'The run limit must be a whole number from 1 to 16, or auto, for example /runlimit 5. Nothing changed.';

interface Bot {
  db: DatabaseSync;
  notices: Notice[];
  leonTexts: string[];
  route: (message: OwnerMessage) => Promise<void>;
  type: (text: string, extra?: Partial<OwnerMessage>) => Promise<string>;
  pacer: Pacer;
}

function startBot(now: Date = DAYTIME, db: DatabaseSync = openDatabase(':memory:'), beckwithConfigured = false): Bot {
  const redactor = new Redactor();
  const notices: Notice[] = [];
  const leonTexts: string[] = [];
  const route = createOwnerMessageRouter({
    db,
    redactor,
    leon: { handle: async (text) => { leonTexts.push(text); return 'leon reply'; } },
    notifier: { notify: async (notice) => { notices.push(notice); return 'sent'; } },
    holds: { tz: TZ, now: () => now, lookupTicket: async () => 'exists' },
    liveOverrides: { limits: LIMITS, tz: TZ, now: () => now, beckwithConfigured },
  });
  const type = async (text: string, extra: Partial<OwnerMessage> = {}): Promise<string> => {
    await route({ text, messageId: 1, ...extra });
    return notices.at(-1)?.text ?? '';
  };
  const pacer = new Pacer({ db, redactor, tz: TZ, now: () => now, probe: undefined, limits: LIMITS });
  return { db, notices, leonTexts, route, type, pacer };
}

function useFiveHour(bot: Bot, utilization: number, now: Date = DAYTIME): void {
  bot.pacer.observe([{ window: 'five_hour', utilization, resetsAt: undefined, status: 'allowed', observedAt: now.toISOString(), source: 'coordinator' }]);
}

async function verdict(bot: Bot, activeRuns: number): Promise<string> {
  const decision = await bot.pacer.admit({ priority: 2, activeRuns });
  return decision.allow ? 'allowed' : decision.reason;
}

function answers(db: DatabaseSync): unknown[] {
  return listEvents(db, 0, 50).filter((event) => event.kind === 'answer').map((event) => [event.actor, event.payload]);
}

test('BULLPEN-428: only Kevin\'s account can change the live overrides; anyone else is rejected (security)', async () => {
  for (const [sender, expected] of [[OWNER, 7], [STRANGER, LIMITS.daytime]] as const) {
    const bot = startBot();
    const updates = [{ update_id: 1, message: { message_id: 2, from: { id: sender }, chat: { type: 'private' }, text: '/runlimit 7' } }];
    const telegram = createTelegram({
      token: 't', ownerId: OWNER, onMessage: bot.route, log: () => undefined,
      fetch: async () => new Response(JSON.stringify({ ok: true, result: updates })),
    });
    await telegram.pollOnce();
    assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), expected, `sender ${sender}`);
    assert.equal(bot.notices.length, sender === OWNER ? 1 : 0);
  }
});

test('BULLPEN-428: only a message Kevin typed counts: voice, forwards and button taps change nothing (security)', async () => {
  const cases: [string, Partial<OwnerMessage>, boolean][] = [
    ['typed', {}, true],
    ['voice', { voice: true }, false],
    ['forwarded', { forwarded: true }, false],
    ['tapped', { askTap: { eventId: 1, optionIndex: 0 } }, false],
  ];
  for (const [name, extra, accepted] of cases) {
    const bot = startBot();
    useFiveHour(bot, 0.6);
    await bot.type('/runlimit 7', extra);
    await bot.type('/sprint on', extra);
    await bot.type('/pause', extra);
    await bot.type('/runlimit beckwith 2', extra);
    assert.equal(liveBeckwithRunLimit(bot.db), accepted ? 2 : 4, name);
    await bot.type('/beckwith always', extra);
    assert.equal(isBeckwithAlways(bot.db), accepted, `BULLPEN-832: ${name}`);
    assert.equal(areStartsPaused(bot.db), accepted, name);
    assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), accepted ? 7 : LIMITS.daytime, name);
    assert.equal(await verdict(bot, 0), accepted ? 'allowed' : 'daytime_reserve', name);
    assert.equal(answers(bot.db).length, accepted ? 5 : 0, name);
    await bot.type('/pause');
    await bot.type('/resume', extra);
    assert.equal(areStartsPaused(bot.db), !accepted, `${name}: resume`);
  }
});

test('BULLPEN-428: /sprint on and off change the next pacer decision, and off beats the dates in the code', async () => {
  const bot = startBot();
  useFiveHour(bot, 0.6);
  assert.equal(await verdict(bot, 0), 'daytime_reserve');
  await bot.type('/sprint on');
  assert.equal(await verdict(bot, 0), 'allowed');
  await bot.type('/sprint off');
  assert.equal(await verdict(bot, 0), 'daytime_reserve');

  const inCodedSprint = startBot(CODED_SPRINT_DAY);
  useFiveHour(inCodedSprint, 0.6, CODED_SPRINT_DAY);
  assert.equal(await verdict(inCodedSprint, 0), 'allowed');
  await inCodedSprint.type('/sprint off');
  assert.equal(await verdict(inCodedSprint, 0), 'daytime_reserve');
});

test('BULLPEN-428: sprint on drops the weekly reserve in the pacer and in its weekly line', async () => {
  const bot = startBot();
  const resetsAt = DAYTIME.getTime() / 1000 + 5 * 24 * 3600;
  useFiveHour(bot, 0.1);
  bot.pacer.observe([{ window: 'seven_day', utilization: 0.8, resetsAt, status: 'allowed', observedAt: DAYTIME.toISOString(), source: 'coordinator' }]);
  assert.equal(await verdict(bot, 0), 'weekly_reserve');
  await bot.type('/sprint on');
  assert.equal(await verdict(bot, 0), 'allowed');
  assert.match(bot.pacer.status().weekly ?? '', /Pace line for P2 and P3 is 98%\. All priorities can start\. Sprint mode is on\.$/);
});

const HOUR_S = 3_600;
const CAP_LIFTED = /The daily usage cap is lifted while sprint mode is on; nothing passes 98% of the week\./;
const CAP_HOLDS = /The weekly pace holds back P2 and P3 starts now, whatever the run limit\./;

function useWeek(bot: Bot, now: Date, dayStart: number, used: number): void {
  const nowS = now.getTime() / 1000;
  const resetsAt = nowS + 72 * HOUR_S;
  for (const [utilization, at] of [[dayStart, nowS - HOUR_S], [used, nowS]] as const) {
    bot.pacer.observe([{ window: 'seven_day', utilization, resetsAt, status: 'allowed', observedAt: new Date(at * 1000).toISOString(), source: 'coordinator' }]);
  }
}

test('BULLPEN-428, BULLPEN-432: the daily cap holds under /runlimit and /resume, /sprint on lifts it, /sprint off brings it back, and each reply says so', async () => {
  const bot = startBot();
  useWeek(bot, DAYTIME, 0.1, 0.5);
  assert.match(await bot.type('/runlimit 10'), CAP_HOLDS);
  assert.equal(await verdict(bot, 0), 'weekly_reserve', 'a higher run limit does not pass the cap');
  await bot.type('/pause');
  assert.match(await bot.type('/resume'), CAP_HOLDS);
  assert.equal(await verdict(bot, 0), 'weekly_reserve', 'nor does /resume');
  const on = await bot.type('/sprint on');
  assert.match(on, CAP_LIFTED);
  assert.doesNotMatch(on, CAP_HOLDS);
  assert.equal(await verdict(bot, 0), 'allowed');
  assert.equal(await verdict(bot, 10), 'concurrency', 'the run limit still applies');
  const off = await bot.type('/sprint off');
  assert.match(off, CAP_HOLDS);
  assert.doesNotMatch(off, CAP_LIFTED);
  assert.equal(await verdict(bot, 0), 'weekly_reserve');
});

test('BULLPEN-428, BULLPEN-432: near the daily cap the reply counts the run cost, so it agrees with the verdict', async () => {
  const nowS = DAYTIME.getTime() / 1000;
  const cap = dailyCap({ level: 0.1, startedAt: nowS - HOUR_S, resetsAt: nowS + 72 * HOUR_S }, 2);
  for (const [name, belowCap, expected] of [['less room than a run costs', 0.005, 'weekly_reserve'], ['more room than a run costs', 0.015, 'allowed']] as const) {
    const bot = startBot();
    useWeek(bot, DAYTIME, 0.1, cap - belowCap);
    const reply = await bot.type('/runlimit 10');
    assert.equal(await verdict(bot, 0), expected, name);
    assert.equal(CAP_HOLDS.test(reply), expected === 'weekly_reserve', `${name}: ${reply}`);
  }
});

test('BULLPEN-428, BULLPEN-432: a start the daily cap refuses after /sprint off on a coded sprint day is not retried at once', async () => {
  const bot = startBot(CODED_SPRINT_DAY);
  useWeek(bot, CODED_SPRINT_DAY, 0.1, 0.5);
  await bot.type('/sprint off');
  const decision = await bot.pacer.admit({ priority: 2, activeRuns: 0 });
  assert.equal(decision.allow, false);
  const retryAt = decision.allow ? undefined : decision.retryAt;
  assert.ok(retryAt !== undefined && retryAt >= CODED_SPRINT_DAY.getTime() / 1000 + HOUR_S, `retry at ${retryAt}`);
});

test('BULLPEN-428: /runlimit raises and lowers the ceiling at once, with sprint mode on or off', async () => {
  for (const sprint of ['off', 'on']) {
    const bot = startBot();
    useFiveHour(bot, 0.1);
    await bot.type(`/sprint ${sprint}`);
    assert.equal(await verdict(bot, 3), 'concurrency', sprint);
    await bot.type('/runlimit 5');
    assert.equal(await verdict(bot, 4), 'allowed', sprint);
    assert.equal(await verdict(bot, 5), 'concurrency', sprint);
    await bot.type('/runlimit 1');
    assert.equal(await verdict(bot, 1), 'concurrency', sprint);
    assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), 1, sprint);
  }
});

test('BULLPEN-428: the overrides survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-overrides-'));
  try {
    const path = join(dir, 'bullpen.db');
    const before = startBot(DAYTIME, openDatabase(path));
    await before.type('/sprint on');
    await before.type('/runlimit 6');
    before.db.close();
    const after = startBot(DAYTIME, openDatabase(path));
    useFiveHour(after, 0.6);
    assert.equal(await verdict(after, 5), 'allowed');
    assert.equal(await verdict(after, 6), 'concurrency');
    after.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-428: each change is logged with who set it and the old and new value', async () => {
  const { db, type } = startBot();
  await type('/sprint on');
  await type('/runlimit 5');
  await type('/runlimit 2');
  await type('/sprint off');
  assert.deepEqual(answers(db), [
    ['kevin', { command: 'sprint', old: 'off', new: 'on' }],
    ['kevin', { command: 'run_limit', old: 3, new: 5 }],
    ['kevin', { command: 'run_limit', old: 5, new: 2 }],
    ['kevin', { command: 'sprint', old: 'on', new: 'off' }],
  ]);
});

test('BULLPEN-428: /sprint auto and /runlimit auto return the pacer and dispatch to normal pacing, and the status says auto', async () => {
  const bot = startBot();
  useFiveHour(bot, 0.6);
  await bot.type('/sprint on');
  await bot.type('/runlimit 5');
  assert.equal(await verdict(bot, 4), 'allowed');
  assert.equal(await bot.type('/runlimit auto'), 'Sprint mode is on (set by kevin 2026-12-15 12:00). Run limit is 3 (auto). Automatic starts are running. The daily usage cap is lifted while sprint mode is on; nothing passes 98% of the week.');
  assert.equal(await verdict(bot, 3), 'concurrency');
  assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), LIMITS.daytime);
  assert.equal(await bot.type('/sprint auto'), 'Sprint mode is off (auto). Run limit is 3 (auto). Automatic starts are running.');
  assert.equal(await verdict(bot, 0), 'daytime_reserve');
  assert.deepEqual(answers(bot.db).slice(2), [
    ['kevin', { command: 'run_limit', old: 5, new: 'auto' }],
    ['kevin', { command: 'sprint', old: 'on', new: 'auto' }],
  ]);

  const inCodedSprint = startBot(CODED_SPRINT_DAY);
  useFiveHour(inCodedSprint, 0.6, CODED_SPRINT_DAY);
  await inCodedSprint.type('/sprint off');
  await inCodedSprint.type('/sprint auto');
  assert.equal(await verdict(inCodedSprint, 0), 'allowed', 'the sprint dates in the code apply again');
});

test('BULLPEN-428: a change whose log entry cannot be written is not applied', async () => {
  for (const [command, before] of [['/sprint off', '/sprint on'], ['/sprint auto', '/sprint on'], ['/runlimit 7', '/runlimit 5'], ['/runlimit auto', '/runlimit 5'], ['/pause', '/resume'], ['/resume', '/pause']] as const) {
    const bot = startBot();
    await bot.type(before);
    const state = await bot.type('/sprint');
    bot.db.exec("CREATE TRIGGER refuse_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event log refused'); END");
    await assert.rejects(bot.type(command), /event log refused/, command);
    assert.equal(await bot.type('/sprint'), state, command);
    bot.db.exec('DROP TRIGGER refuse_events');
    await bot.type(command);
    assert.notEqual(await bot.type('/sprint'), state, `${command} works again once the log does`);
  }
});

test('BULLPEN-428: when SQLite has already rolled the change back (a full disk), the error names the real cause', async () => {
  const bot = startBot();
  bot.db.exec("CREATE TRIGGER refuse_events BEFORE INSERT ON events BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END");
  await assert.rejects(bot.type('/runlimit 7'), /disk is full/);
  assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), LIMITS.daytime);
});

test('BULLPEN-428: a run limit that is not a whole number from 1 to 16 is refused and changes nothing', async () => {
  const bot = startBot();
  await bot.type('/runlimit 4');
  for (const value of ['0', '17', '-1', '2.5', '1e1', 'five', '5 6']) {
    assert.equal(await bot.type(`/runlimit ${value}`), LIMIT_REFUSAL, value);
    assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), 4, value);
  }
  assert.equal(answers(bot.db).length, 1);
  await bot.type('/runlimit 16');
  assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), 16);
});

test('BULLPEN-828: /runlimit beckwith sets, clears, logs and shows the second machine\'s limit and leaves Jonas alone', async () => {
  const bot = startBot(DAYTIME, openDatabase(':memory:'), true);
  const state = 'Sprint mode is off (auto). Run limit on Jonas is 3 (auto). Run limit on beckwith is';
  assert.equal(await bot.type('/sprint'), `${state} 4 (auto). Beckwith takes runs only while sprint mode is on. Automatic starts are running.`);
  assert.equal(await bot.type('/runlimit beckwith 2'), `${state} 2 (set by kevin 2026-12-15 12:00). Beckwith takes runs only while sprint mode is on. Automatic starts are running.`);
  assert.equal(await bot.type('/runlimit Beckwith'), `${state} 2 (set by kevin 2026-12-15 12:00). Beckwith takes runs only while sprint mode is on. Automatic starts are running.`);
  assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), LIMITS.daytime);
  assert.equal(await bot.type('/runlimit beckwith auto'), `${state} 4 (auto). Beckwith takes runs only while sprint mode is on. Automatic starts are running.`);
  assert.deepEqual(answers(bot.db), [
    ['kevin', { command: 'beckwith_run_limit', old: 4, new: 2 }],
    ['kevin', { command: 'beckwith_run_limit', old: 2, new: 'auto' }],
  ]);
  assert.deepEqual(bot.leonTexts, []);
});

test('BULLPEN-828: a beckwith limit that is not a whole number from 1 to 4 is refused and changes nothing', async () => {
  const bot = startBot();
  await bot.type('/runlimit beckwith 1');
  for (const value of ['0', '5', '16', '-1', '2.5', 'two']) {
    assert.equal(await bot.type(`/runlimit beckwith ${value}`), 'Beckwith\'s launcher takes at most 4 runs at once, so its run limit must be a whole number from 1 to 4, or auto; nothing changed.', value);
    assert.equal(liveBeckwithRunLimit(bot.db), 1, value);
  }
  assert.equal(currentRunCeiling(bot.db, DAYTIME, LIMITS), LIMITS.daytime);
  assert.equal(answers(bot.db).length, 1);
});

test('BULLPEN-832: /beckwith switches between sprint only and every day, logs it, and the status says which', async () => {
  const bot = startBot(DAYTIME, openDatabase(':memory:'), true);
  const state = 'Sprint mode is off (auto). Run limit on Jonas is 3 (auto). Run limit on beckwith is 4 (auto).';
  const sprintOnly = `${state} Beckwith takes runs only while sprint mode is on. Automatic starts are running.`;
  const everyDay = `${state} Beckwith takes runs every day, with sprint mode on or off (set by kevin 2026-12-15 12:00). Automatic starts are running.`;
  assert.equal(await bot.type('/beckwith'), sprintOnly);
  assert.equal(await bot.type('/beckwith always'), everyDay);
  assert.equal(await bot.type('/runlimit'), everyDay);
  assert.equal(await bot.type('/beckwith'), everyDay);
  assert.equal(await bot.type('/beckwith sprint'), sprintOnly);
  assert.deepEqual(answers(bot.db), [
    ['kevin', { command: 'beckwith_always', old: 'sprint', new: 'always' }],
    ['kevin', { command: 'beckwith_always', old: 'always', new: 'sprint' }],
  ]);
  assert.deepEqual(bot.leonTexts, []);
});

test('BULLPEN-428: /sprint and /runlimit show the current state and when it was set', async () => {
  const bot = startBot();
  const defaults = 'Sprint mode is off (auto). Run limit is 3 (auto). Automatic starts are running.';
  assert.equal(await bot.type('/sprint'), defaults);
  await bot.type('/sprint on');
  await bot.type('/runlimit 5');
  const changed = 'Sprint mode is on (set by kevin 2026-12-15 12:00). Run limit is 5 (set by kevin 2026-12-15 12:00). Automatic starts are running. The daily usage cap is lifted while sprint mode is on; nothing passes 98% of the week.';
  assert.equal(await bot.type('/sprint'), changed);
  assert.equal(await bot.type('/runlimit'), changed);
  assert.deepEqual(bot.leonTexts, []);
});

test('BULLPEN-428: a near miss gets the syntax, and "/sprint until 17:00" (BULLPEN-149) still reaches Leon', async () => {
  const bot = startBot();
  for (const text of ['/sprint yes', '/Sprint on', '/sprint  on', ' /sprint on']) {
    assert.equal(await bot.type(text), 'Type exactly /sprint on, /sprint off, /sprint auto or /sprint.', text);
  }
  for (const text of ['/Pause', '/pause now', '/resume all']) {
    assert.equal(await bot.type(text), 'Type exactly /pause or /resume. Type /sprint to see the current state.', text);
  }
  assert.equal(await bot.type('/RunLimit 5'), 'Type exactly /runlimit <N> (N from 1 to 16), /runlimit auto or /runlimit, for example /runlimit 5.');
  assert.equal(await bot.type('/RunLimit beckwith 2'), 'Type exactly /runlimit beckwith <N> (N from 1 to 4), /runlimit beckwith auto or /runlimit.', 'BULLPEN-828');
  for (const text of ['/Beckwith always', '/beckwith on', '/beckwith always now']) {
    assert.equal(await bot.type(text), 'Type exactly /beckwith always, /beckwith sprint or /beckwith.', `BULLPEN-832: ${text}`);
  }
  assert.deepEqual(bot.leonTexts, []);
  await bot.type('/sprint until 17:00');
  assert.deepEqual(bot.leonTexts, ['/sprint until 17:00']);
});

test('BULLPEN-429: only Kevin\'s account can pause or resume automatic starts (security)', async () => {
  for (const [sender, paused] of [[OWNER, true], [STRANGER, false]] as const) {
    const bot = startBot();
    const updates = [{ update_id: 1, message: { message_id: 2, from: { id: sender }, chat: { type: 'private' }, text: '/pause' } }];
    const telegram = createTelegram({
      token: 't', ownerId: OWNER, onMessage: bot.route, log: () => undefined,
      fetch: async () => new Response(JSON.stringify({ ok: true, result: updates })),
    });
    await telegram.pollOnce();
    assert.equal(areStartsPaused(bot.db), paused, `sender ${sender}`);
  }
});

test('BULLPEN-429: /pause and /resume say the new state and log the old and new one; the status shows it', async () => {
  const bot = startBot();
  const paused = 'Sprint mode is off (auto). Run limit is 3 (auto). Automatic starts are paused (set by kevin 2026-12-15 12:00). Your own starts and releases still go; type /resume to lift it.';
  const running = 'Sprint mode is off (auto). Run limit is 3 (auto). Automatic starts are running.';
  assert.equal(await bot.type('/pause'), paused);
  assert.equal(await bot.type('/sprint'), paused);
  assert.equal(await bot.type('/resume'), running);
  assert.deepEqual(answers(bot.db), [
    ['kevin', { command: 'starts_paused', old: 'running', new: 'paused' }],
    ['kevin', { command: 'starts_paused', old: 'paused', new: 'running' }],
  ]);
  assert.deepEqual(bot.leonTexts, []);
});

function withOldOverridesTable(setByType: string, setBy: string | null, check: (path: string) => void | Promise<void>, names = "'sprint', 'run_limit'"): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-old-overrides-'));
  const path = join(dir, 'bullpen.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE live_overrides (name TEXT PRIMARY KEY CHECK(name IN (${names})), value INTEGER NOT NULL, set_by ${setByType}, set_at TEXT NOT NULL)`);
  const insert = old.prepare('INSERT INTO live_overrides (name, value, set_by, set_at) VALUES (?, ?, ?, ?)');
  insert.run('sprint', 1, 'kevin', DAYTIME.toISOString());
  insert.run('run_limit', 5, setBy, DAYTIME.toISOString());
  old.close();
  return Promise.resolve(check(path)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('BULLPEN-429: on a database made before /pause existed, /pause takes effect and the sprint and run limit settings survive', async () => {
  await withOldOverridesTable('TEXT NOT NULL', 'kevin', async (path) => {
    const bot = startBot(DAYTIME, openDatabase(path));
    const reply = await bot.type('/pause');
    assert.equal(areStartsPaused(bot.db), true);
    assert.match(reply, /^Sprint mode is on \(set by kevin 2026-12-15 12:00\)\. Run limit is 5 \(set by kevin 2026-12-15 12:00\)\. Automatic starts are paused/);
    bot.db.close();
    const reopened = openDatabase(path);
    assert.equal(areStartsPaused(reopened), true, 'a second start keeps the pause');
    reopened.close();
  });
});

test('BULLPEN-828: on a database made before /runlimit beckwith existed, the upgrade keeps every setting and the new limit survives a restart', async () => {
  for (const names of ["'sprint', 'run_limit'", "'sprint', 'run_limit', 'starts_paused'"]) {
    await withOldOverridesTable('TEXT NOT NULL', 'kevin', async (path) => {
      const bot = startBot(DAYTIME, openDatabase(path), true);
      await bot.type('/runlimit beckwith 2');
      bot.db.close();
      const reopened = startBot(DAYTIME, openDatabase(path), true);
      const reply = await reopened.type('/sprint');
      assert.match(reply, /^Sprint mode is on \(set by kevin 2026-12-15 12:00\)\. Run limit on Jonas is 5 \(set by kevin 2026-12-15 12:00\)\. Run limit on beckwith is 2 \(set by kevin/, names);
      reopened.db.close();
    }, names);
  }
});

test('BULLPEN-832: on a database made before /beckwith existed, the upgrade keeps every setting and the switch survives a restart', async () => {
  await withOldOverridesTable('TEXT NOT NULL', 'kevin', async (path) => {
    const bot = startBot(DAYTIME, openDatabase(path), true);
    await bot.type('/beckwith always');
    bot.db.close();
    const reopened = startBot(DAYTIME, openDatabase(path), true);
    const reply = await reopened.type('/sprint');
    assert.match(reply, /^Sprint mode is on \(set by kevin 2026-12-15 12:00\)\. Run limit on Jonas is 5 \(set by kevin 2026-12-15 12:00\)\. .*Beckwith takes runs every day/);
    reopened.db.close();
  }, "'sprint', 'run_limit', 'beckwith_run_limit', 'starts_paused'");
});

test('BULLPEN-429: a failed upgrade of the live overrides table stops the start and leaves the old table as it was', async () => {
  await withOldOverridesTable('TEXT', null, (path) => {
    const contents = (): unknown[] => {
      const db = new DatabaseSync(path);
      try {
        return [db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'live_overrides%'").all(), db.prepare('SELECT * FROM live_overrides ORDER BY name').all()];
      } finally {
        db.close();
      }
    };
    const before = contents();
    assert.throws(() => openDatabase(path), /NOT NULL constraint failed/);
    assert.deepEqual(contents(), before);
  });
});

test('BULLPEN-587: /plan turns the five-hour rules off and on for the next pacer decision', async () => {
  const bot = startBot();
  useFiveHour(bot, 0.6);
  bot.pacer.observe([{ window: 'seven_day', utilization: 0.1, resetsAt: DAYTIME.getTime() / 1000 + 24 * 3600, status: 'allowed', observedAt: DAYTIME.toISOString(), source: 'coordinator' }]);
  await bot.type('/plan fivehour off');
  assert.equal(await verdict(bot, 0), 'allowed');
  await bot.type('/plan fivehour auto');
  assert.equal(await verdict(bot, 0), 'daytime_reserve');
});

test('BULLPEN-587: /plan weekshare changes what a run costs against the week', async () => {
  const bot = startBot();
  useFiveHour(bot, 0.1);
  bot.pacer.observe([{ window: 'seven_day', utilization: 0.97, resetsAt: DAYTIME.getTime() / 1000 + 600, status: 'allowed', observedAt: DAYTIME.toISOString(), source: 'coordinator' }]);
  await bot.type('/plan weekshare 50');
  assert.equal(await verdict(bot, 0), 'weekly_reserve');
  await bot.type('/plan weekshare 1');
  assert.equal(await verdict(bot, 0), 'allowed');
});
