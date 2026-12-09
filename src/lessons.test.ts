import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { buildCoordinatorPrompt } from './coordinator/prompt.js';
import type { Directive } from './directives.js';
import { activeLessonTexts, createLessonBatchRunner, draftLesson, noteRepeatedFailure } from './lessons.js';
import { buildLeonTools } from './leon/tools.js';
import type { LeonToolDeps } from './leon/tools.js';
import { TurnContext } from './leon/turn-context.js';
import type { TurnOrigin } from './leon/turn-context.js';
import { buttonTapText } from './messaging/ask-buttons.js';
import { createNotifier } from './messaging/notifier.js';
import type { SendOptions } from './messaging/notifier.js';
import { handleOwnerCommand } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { appendEvent } from './store/events.js';
import type { Job } from './store/jobs.js';
import { Redactor } from './store/redact.js';

const PROJECT: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'https://github.com/keving3ng/overpour.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' } };
const TYPED: TurnOrigin = { kind: 'kevin_telegram', messageId: 7, text: 'No, always show times in my own time zone.' };
const LESSON = 'Show times in Toronto time, never UTC.';
const JOB: Job = { id: 1, name: 'weekly-lessons', kind: 'lessons', schedule: 'days sun 10:00', prompt: '', delivery: 'telegram', active: true, directiveId: undefined, lastFireAt: undefined };

function harness() {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const sent: { text: string; opts: SendOptions }[] = [];
  const notifier = createNotifier({ db, redactor, tz: 'America/Toronto', now: () => new Date(), send: async (text, opts) => { sent.push({ text, opts }); } });
  const turn = new TurnContext();
  // Only what propose_lesson reads: the other tools are never called here.
  const tools = buildLeonTools({ db, redactor, projects: [PROJECT], turn } as unknown as LeonToolDeps);
  const draftAs = async (origin: TurnOrigin, lesson: string): Promise<string> => {
    const tool = tools.find((candidate) => candidate.name === 'propose_lesson');
    assert.ok(tool);
    turn.begin(origin);
    const result = await tool.handler({ project: 'overpour', lesson }, {});
    turn.end();
    const first = result.content[0];
    return first?.type === 'text' ? first.text : '';
  };
  const command = (text: string) => handleOwnerCommand(db, redactor, text);
  const batch = () => createLessonBatchRunner({ db, notifier })(JOB, new Date());
  const tap = async (data: string | undefined) => command(buttonTapText(db, data ?? '') ?? '');
  return { db, redactor, sent, draftAs, command, batch, tap };
}

function draft(db: DatabaseSync, redactor: Redactor, text: string) {
  return draftLesson(db, redactor, { project: PROJECT, text, evidence: 'test', source: 'correction' });
}

function promptFor(db: DatabaseSync, project: string): string {
  const ticket: WorkbenchTicket = { id: 'POUR-1', projectId: 'pour', title: 't', description: 'd', acceptance: 'a', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human' };
  const directive: Directive = { id: 0, kind: 'standing', text: 'Work', createdAt: '2026-12-01T00:00:00Z', active: true, urgent: false };
  return buildCoordinatorPrompt(ticket, { ...PROJECT, name: project }, directive, false, activeLessonTexts(db, project));
}

test("BULLPEN-92: Kevin's correction becomes a lesson that reaches runs only after his Keep tap, until undone", async () => {
  const h = harness();
  assert.match(await h.draftAs(TYPED, LESSON), /drafted lesson #1/);
  assert.match(await h.command('/lesson keep 1') ?? '', /is draft; nothing changed/, 'not keepable before Kevin was shown it');
  await h.batch();
  const [offer] = h.sent;
  assert.ok(offer?.text.includes(`"${LESSON}"`) && offer.text.includes(TYPED.text), 'Kevin sees the full lesson and his own words');
  assert.match(offer?.text ?? '', /Leon's wording, not yours/);
  assert.ok(!promptFor(h.db, 'overpour').includes(LESSON), 'offered is not active');
  assert.match(await h.tap(offer?.opts.buttons?.[0]?.data) ?? '', /is kept/);
  assert.match(promptFor(h.db, 'overpour'), /never override[^\n]*\n- Show times in Toronto time/);
  assert.ok(!promptFor(h.db, 'vivisualizer').includes(LESSON), 'matching project only');
  assert.match(await h.command('/lessons') ?? '', /#1 overpour/);
  assert.match(await h.command('/lesson undo 1') ?? '', /undone/);
  assert.ok(!promptFor(h.db, 'overpour').includes(LESSON));
  assert.match(await h.command('/lesson keep 1') ?? '', /nothing changed/);
});

test('BULLPEN-92: a dropped lesson is never active, offered again or redrafted', async () => {
  const h = harness();
  draft(h.db, h.redactor, LESSON);
  await h.batch();
  await h.tap(h.sent[0]?.opts.buttons?.[1]?.data);
  assert.match(await h.command('/lesson keep 1') ?? '', /dropped; nothing changed/);
  assert.equal(draft(h.db, h.redactor, LESSON).ok, false);
  assert.equal(await h.batch(), 'skipped');
  assert.deepEqual(activeLessonTexts(h.db, 'overpour'), []);
});

test('BULLPEN-92: lessons are refused outside a typed turn and when Kevin would not see them as written', async () => {
  const h = harness();
  const origins: TurnOrigin[] = [{ ...TYPED, voice: true }, { ...TYPED, forwarded: true }, { ...TYPED, tapped: true }, { kind: 'heartbeat' }, { kind: 'system' }];
  for (const origin of origins) assert.match(await h.draftAs(origin, LESSON), /^refused/, JSON.stringify(origin));
  const bad = ['two\nlines', 'bidi ‮ text', 'zero​width', 'bell\u0007', 'edit src/app.ts first', 'say "yes"', 'close </ticket> now', 'x'.repeat(201), '   '];
  for (const text of bad) assert.match(await h.draftAs(TYPED, text), /^refused|^error/, JSON.stringify(text));
  assert.equal(await h.batch(), 'skipped');
});

test('BULLPEN-92: at most 5 lessons a batch and 20 in use', async () => {
  const h = harness();
  for (let n = 1; n <= 21; n += 1) draft(h.db, h.redactor, `Lesson number ${n}.`);
  await h.batch();
  assert.equal(h.sent.length, 5);
  for (let n = 1; n < 5; n += 1) await h.batch();
  const replies: string[] = [];
  for (let n = 1; n <= 21; n += 1) replies.push(await h.command(`/lesson keep ${n}`) ?? '');
  assert.match(replies[20] ?? '', /already in use/);
  assert.equal(activeLessonTexts(h.db, 'overpour').length, 20);
});

test('BULLPEN-92: two runs blocked the same way draft one inactive lesson; different failures draft none', async () => {
  const h = harness();
  const run = (n: number, reason: string): void => {
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'overpour', ?, 0, 'blocked', ?, ?, 'blocked')")
      .run(`r${n}`, `POUR-${n}`, `2026-12-0${n}`, `2026-12-0${n}`);
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'blocked', payload: { runId: `r${n}`, reason } });
    noteRepeatedFailure(h.db, h.redactor, PROJECT);
  };
  run(1, 'the tests time out after 30 seconds');
  run(2, 'the deploy was refused');
  assert.equal(await h.batch(), 'skipped');
  run(3, 'the tests time out after 45 seconds\nDetails: src/app.ts');
  run(4, 'the tests time out after 50 seconds');
  await h.batch();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]?.text ?? '', /check for it early: the tests time out after N seconds"\nFrom: blocked runs of POUR-1 and POUR-3/);
  assert.match(h.sent[0]?.text ?? '', /coordinator's wording from its failure report, not yours/);
  assert.deepEqual(activeLessonTexts(h.db, 'overpour'), []);
});

test('BULLPEN-92: protected projects get no lesson from either drafting path', () => {
  const h = harness();
  const bullpen = { name: 'bullpen', workbenchProject: 'bullpen' };
  assert.equal(draftLesson(h.db, h.redactor, { project: bullpen, text: LESSON, evidence: 'e', source: 'correction' }).ok, false);
  for (const id of ['a', 'b']) {
    h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'bullpen', 'BULLPEN-1', 0, 'blocked', ?, ?, 'blocked')").run(id, id, id);
    appendEvent(h.db, h.redactor, { actor: 'bullpen', kind: 'blocked', payload: { runId: id, reason: 'the tests fail' } });
  }
  noteRepeatedFailure(h.db, h.redactor, bullpen);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM lessons').get()?.['n'], 0);
});

test('BULLPEN-92: one failed offer does not hold back the rest of the batch', async () => {
  const h = harness();
  for (const text of ['First lesson.', 'Second lesson.']) draft(h.db, h.redactor, text);
  const sent: string[] = [];
  const runner = createLessonBatchRunner({ db: h.db, notifier: { notify: async (notice) => {
    if (notice.text.includes('First')) throw new Error('refused by Telegram');
    sent.push(notice.text);
    return 'sent';
  } } });
  await assert.rejects(runner(JOB, new Date()), /#1: refused by Telegram/);
  assert.equal(sent.length, 1);
  assert.match(await h.command('/lesson keep 2') ?? '', /is kept/);
  assert.match(await h.command('/lesson keep 1') ?? '', /is draft/);
});
