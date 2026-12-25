import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { MemoryReader } from '../leon/tools-memory.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { handleLessonCommand, LESSON_SYNTAX_REPLY } from './command.js';
import { lessonSection } from './prompt.js';
import { knownLessonsNote, lessonReport, recordLessons } from './propose.js';
import type { LessonProposal } from './propose.js';
import { lessonsFor } from './store.js';
import type { LessonProject } from './store.js';

const START = new Date('2026-12-10T12:00:00Z');
const REGISTERED_SECRET = 'registered-secret-value';
const NORMAL: LessonProject = { name: 'overpour' };
const OTHER: LessonProject = { name: 'bullpen' };
const THIRD: LessonProject = { name: 'kgeng' };
const GUARDED: LessonProject = { name: 'vault', deniedPaths: ['secrets/**'] };
const GUARDED_TOO: LessonProject = { name: 'safe', deniedPaths: ['keys/**'] };
const PROJECTS = [NORMAL, OTHER, THIRD, GUARDED, GUARDED_TOO];
const SUMMARY = 'Fresh worktrees have no dependencies installed';
const WORDS = 'Run npm ci before the first build.';

interface Setup {
  db: DatabaseSync;
  clock: { now: Date };
  retro(project: string, text: string, kind?: string): number;
  propose(proposal: Partial<LessonProposal> & { retro_events: number[] }, options?: { read?: number[]; memory?: MemoryReader }): Promise<void>;
  send(text: string): string;
  prompt(project: LessonProject): string;
  refusals(): string[];
}

function setup(): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(REGISTERED_SECRET);
  const clock = { now: START };
  return {
    db,
    clock,
    retro: (project, text, kind = 'retro') => Number(db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, payload) VALUES (?, 'retro', ?, ?, ?, ?)")
      .run(clock.now.toISOString(), kind, project, `${project.toUpperCase()}-1`, JSON.stringify({ outcome: 'done', wrongOrMissing: text })).lastInsertRowid),
    propose: async (proposal, options = {}) => recordLessons(
      { db, redactor, projects: PROJECTS, memory: options.memory, eventsRead: new Set(options.read ?? proposal.retro_events), now: clock.now },
      [{ summary: SUMMARY, ...proposal }],
    ),
    send: (text) => handleLessonCommand(db, redactor, text, { projects: PROJECTS, now: () => clock.now }) ?? '',
    prompt: (project) => lessonSection(lessonsFor(db, project, clock.now)),
    refusals: () => listEvents(db, 0, 100).filter((event) => event.payload['change'] === 'refused').map((event) => String(event.payload['reason'])),
  };
}

async function proven(s: Setup): Promise<number[]> {
  const events = [s.retro('overpour', 'node_modules was missing'), s.retro('bullpen', 'had to install packages first')];
  await s.propose({ retro_events: events });
  return events;
}

const lessonCount = (db: DatabaseSync): number => Number(db.prepare('SELECT COUNT(*) AS n FROM lessons').get()?.['n']);

test('BULLPEN-265: a lesson needs reports from two projects before Kevin can use it, and only his words reach the prompt', async () => {
  const s = setup();
  const first = s.retro('overpour', 'node_modules was missing');
  await s.propose({ retro_events: [first, s.retro('overpour', 'node_modules was missing again')] });
  assert.match(s.send(`/lesson 1 use ${WORDS}`), /not proven: only 1 of the 2 projects/, 'two reports from one project are one source');
  await s.propose({ lesson_id: 1, retro_events: [s.retro('bullpen', 'had to install packages first')] });
  assert.equal(s.prompt(NORMAL), '', 'a proven lesson still waits for Kevin');
  const shown = s.send('/lesson 1');
  for (const part of [SUMMARY, 'overpour OVERPOUR-1, 2026-12-10: node_modules was missing', 'bullpen BULLPEN-1', 'reported by 2 projects']) assert.ok(shown.includes(part), part);
  assert.match(s.send(`/lesson 1 use ${WORDS}`), /in use for bullpen, overpour until 2027-02-08/);
  const prompt = s.prompt(NORMAL);
  assert.ok(prompt.includes(`- Lesson 1 (until 2027-02-08): ${WORDS}`));
  for (const modelText of [SUMMARY, 'node_modules was missing', 'had to install packages']) assert.ok(!prompt.includes(modelText), modelText);
  const promoted = listEvents(s.db, 0, 100).find((event) => event.payload['change'] === 'promoted');
  assert.deepEqual([promoted?.actor, promoted?.payload['evidence']], ['kevin', [1, 2, 3]]);
});

test('BULLPEN-265: text a model wrote, secrets and overlong words are refused as guidance', async () => {
  const s = setup();
  await proven(s);
  const cases: [string, RegExp][] = [
    [SUMMARY, /model wrote/],
    [`Note: ${SUMMARY.toUpperCase()}!`, /model wrote/],
    ['had to install packages first', /model wrote/],
    [`Log in with ${REGISTERED_SECRET}`, /secret/],
    ['Log in with sk-ant-abcdefgh12345678', /secret/],
    ['word '.repeat(80), /300 characters/],
  ];
  for (const [words, reply] of cases) assert.match(s.send(`/lesson 1 use ${words}`), reply, words);
  assert.equal(s.prompt(NORMAL), '');
});

test('BULLPEN-265: evidence the audit did not read, that is no retro, is from an unknown project or holds a secret is refused', async () => {
  const s = setup();
  const good = s.retro('overpour', 'x');
  const cases: [Parameters<Setup['propose']>, RegExp][] = [
    [[{ retro_events: [good] }, { read: [] }], /was not read/],
    [[{ retro_events: [good, s.retro('bullpen', 'x', 'message')] }], /is not a retro/],
    [[{ retro_events: [999] }], /is not a retro/],
    [[{ retro_events: [s.retro('gone', 'x')] }], /no configured project/],
    [[{ retro_events: [good], summary: `Use ${REGISTERED_SECRET}` }], /secret/],
    [[{ retro_events: [good], summary: 'Use sk-ant-abcdefgh12345678' }], /secret/],
  ];
  for (const [args, reason] of cases) {
    await s.propose(...args);
    assert.match(s.refusals().at(-1) ?? '', reason);
  }
  assert.equal(s.refusals().length, cases.length);
  assert.equal(lessonCount(s.db), 0);
});

test('BULLPEN-265: a retro shaped like a secret is hidden when Kevin reads the evidence', async () => {
  const s = setup();
  await s.propose({ retro_events: [s.retro('overpour', 'the key sk-ant-abcdefgh12345678 failed')] });
  assert.match(s.send('/lesson 1'), /OVERPOUR-1, 2026-12-10: \(hidden/);
});

test('BULLPEN-265: the same lesson is kept once, by id, by wording or by evidence, and a dropped one stays dropped', async () => {
  const s = setup();
  const events = await proven(s);
  const more = s.retro('kgeng', 'no packages');
  await s.propose({ retro_events: events, summary: 'Completely different wording' });
  await s.propose({ retro_events: [more], summary: `${SUMMARY.toLowerCase()}.` });
  await s.propose({ retro_events: [more], summary: 'Third wording', lesson_id: 1 });
  assert.equal(lessonCount(s.db), 1);
  assert.match(s.send('/lesson 1'), /reported by 3 projects/);
  s.send('/lesson 1 drop');
  await s.propose({ retro_events: [s.retro('kgeng', 'still no packages')] });
  assert.equal(lessonCount(s.db), 1);
  assert.deepEqual(lessonReport(s.db, PROJECTS, s.clock.now).fresh, []);
  assert.equal(s.prompt(NORMAL), '');
});

test('BULLPEN-265: a lesson reaches only the projects it is for', async () => {
  const s = setup();
  await proven(s);
  s.send(`/lesson 1 use ${WORDS}`);
  assert.equal(s.prompt(THIRD), '', 'a project without the evidence is not told');
  s.send(`/lesson 1 use for kgeng: ${WORDS}`);
  assert.deepEqual([s.prompt(NORMAL) === '', s.prompt(THIRD).includes(WORDS)], [true, true]);
  s.send(`/lesson 1 use for all: ${WORDS}`);
  assert.deepEqual([NORMAL, OTHER, THIRD].map((project) => s.prompt(project).includes(WORDS)), [true, true, true]);
  assert.equal(s.prompt(GUARDED), '', 'all never crosses into guarded projects');
  assert.match(s.send(`/lesson 1 use for vault: ${WORDS}`), /never cross/);
  assert.match(s.send(`/lesson 1 use for nowhere: ${WORDS}`), /nowhere is not a project/);
});

test('BULLPEN-265: guarded evidence never mixes with normal evidence, reaches normal projects or shows in the report', async () => {
  const s = setup();
  const guarded = [s.retro('vault', 'x'), s.retro('safe', 'x')];
  await s.propose({ retro_events: [s.retro('overpour', 'x'), ...guarded] });
  assert.match(s.refusals()[0] ?? '', /guarded memory boundary/);
  await s.propose({ retro_events: guarded });
  const report = lessonReport(s.db, PROJECTS, s.clock.now);
  assert.deepEqual(report.fresh, [1]);
  assert.ok(!report.text?.includes(SUMMARY));
  await s.propose({ retro_events: [s.retro('overpour', 'x')], lesson_id: 1 });
  assert.equal(lessonCount(s.db), 2, 'naming a guarded lesson does not attach normal evidence to it');
  s.send(`/lesson 1 use for all: ${WORDS}`);
  assert.deepEqual([s.prompt(GUARDED).includes(WORDS), s.prompt(NORMAL)], [true, '']);
  assert.match(knownLessonsNote(s.db, PROJECTS, s.clock.now), /stay apart from the rest: vault \(guarded\), safe \(guarded\)/);
});

test('BULLPEN-265: memory notes are shown as support only when they exist on the same side, and never count as proof', async () => {
  const s = setup();
  const listed: string[] = [];
  const memory: MemoryReader = {
    list: async (area, project) => { listed.push(project ?? area); return [{ name: 'setup.md', bytes: 1, modified: '' }]; },
    read: async () => '',
  };
  const notes = [
    { area: 'project' as const, project: 'bullpen', name: 'setup.md' }, { area: 'project' as const, project: 'bullpen', name: 'missing.md' },
    { area: 'project' as const, project: 'vault', name: 'setup.md' }, { area: 'shared' as const, name: 'setup.md' },
  ];
  await s.propose({ retro_events: [s.retro('overpour', 'x')], notes }, { memory });
  const shown = s.send('/lesson 1');
  assert.ok(shown.includes('Also in bullpen notes, setup.md; shared notes, setup.md.'), shown);
  assert.match(shown, /Not checked: .* has 1\./);
  assert.ok(!listed.includes('vault'), 'guarded notes are not opened for a normal lesson');
});

test('BULLPEN-265: guidance ends by itself after 60 days, and old evidence cannot bring it back', async () => {
  const s = setup();
  await proven(s);
  s.send(`/lesson 1 use ${WORDS}`);
  s.clock.now = new Date('2027-02-01T12:00:00Z');
  assert.match(lessonReport(s.db, PROJECTS, s.clock.now).text ?? '', /Lesson 1 ends on 2027-02-08/);
  assert.ok(s.prompt(NORMAL).includes(WORDS));
  s.clock.now = new Date('2027-02-08T12:00:00Z');
  assert.equal(s.prompt(NORMAL), '');
  assert.match(s.send('/lessons'), /Ended:\n1\./);
  s.clock.now = new Date('2027-03-20T12:00:00Z');
  assert.match(s.send(`/lesson 1 use ${WORDS}`), /not proven: only 0/);
});

test('BULLPEN-265: Kevin corrects a lesson in place, sees runs that question it, and drops it for every later run', async () => {
  const s = setup();
  await proven(s);
  s.send(`/lesson 1 use for all: ${WORDS}`);
  s.retro('kgeng', 'lesson 1 is outdated: packages now come preinstalled');
  s.retro('kgeng', 'lesson 12 is outdated');
  assert.match(lessonReport(s.db, PROJECTS, s.clock.now).text ?? '', /Lesson 1 was called into question by KGENG-1\./);
  assert.match(s.send('/lesson 1'), /Runs that question it:\n- kgeng KGENG-1: lesson 1 is outdated[^\n]*\n\n/);
  s.clock.now = new Date('2026-12-20T12:00:00Z');
  assert.match(s.send('/lesson 1 use Only run npm ci when node_modules is absent.'), /all normal projects until 2027-02-18/);
  assert.ok(s.prompt(THIRD).includes('Only run npm ci when') && !s.prompt(THIRD).includes(WORDS));
  assert.match(s.send('/lesson 1 drop'), /no new run gets it/);
  assert.equal(s.prompt(THIRD), '');
  const changes = listEvents(s.db, 0, 100).filter((event) => event.kind === 'lesson').map((event) => [event.payload['change'], event.payload['previous']]);
  assert.deepEqual(changes, [['promoted', null], ['corrected', WORDS], ['dropped', 'Only run npm ci when node_modules is absent.']]);
});

test('BULLPEN-265: a project holds at most eight lessons', async () => {
  const s = setup();
  for (let id = 1; id <= 9; id += 1) {
    await s.propose({ summary: `Problem ${'x'.repeat(id)}`, retro_events: [s.retro('overpour', 'x'), s.retro('bullpen', 'x')] });
    const reply = s.send(`/lesson ${id} use ${WORDS}`);
    assert.match(reply, id <= 8 ? /in use/ : /already has 8 lessons/);
  }
});

test('BULLPEN-265: malformed lesson commands change nothing and explain the syntax', async () => {
  const s = setup();
  await proven(s);
  for (const text of ['/lesson', '/lesson one', '/lesson 1 use', '/lesson 1 drop now', ' /lesson 1 drop', '/LESSON 1 drop', '/lesson 1 use !!!']) assert.equal(s.send(text), LESSON_SYNTAX_REPLY, text);
  assert.equal(s.send('/lesson 7'), 'No lesson 7.');
  assert.equal(s.send('see /lesson 1 drop'), '');
  assert.match(s.send('/lessons'), /Waiting for your words:\n1\./);
});
