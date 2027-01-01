import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { MAX_QUOTED_DIRECTIVE_LENGTH } from '../directive-notice.js';
import { getDirective, listDirectives, seedDirectiveZero } from '../directives.js';
import type { Notice } from '../messaging/notifier.js';
import { handleOwnerCommand } from '../owner-commands.js';
import { createPromptRunner } from '../scheduler/prompt-runner.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { insertJob, listJobs, seedBuiltinJobs, syncChatgptJob } from '../store/jobs.js';
import { realFsOps } from '../fs-ops.js';
import { Redactor } from '../store/redact.js';
import { LeonTurnError } from './agent.js';
import { buildLeonTools } from './tools.js';
import type { LeonToolDeps } from './tools.js';
import { UPDATE_JOB_SHAPE } from './tools-jobs.js';
import { TurnContext } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';

const TZ = 'America/Toronto';
const SECRET = 'super-secret-token-value';
const FIRST_TICK = '2026-12-02T13:01:00Z';
const NEXT_DAY_TICK = '2026-12-03T13:01:00Z';
const THIRD_DAY_TICK = '2026-12-04T13:01:00Z';
const VALID_JOB = { name: 'news-check', schedule: 'daily 08:00', prompt: 'Summarize the open Ready tickets', delivery: 'telegram' };

function unused(): never {
  throw new Error('not used in this test');
}

interface Harness {
  db: DatabaseSync;
  redactor: Redactor;
  turn: TurnContext;
  tools: SdkMcpToolDefinition[];
  notices: Notice[];
}

function harness(): Harness {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  redactor.register(SECRET);
  const turn = new TurnContext();
  const notices: Notice[] = [];
  const deps: LeonToolDeps = {
    db,
    redactor,
    questionCheck: async () => false,
    projects: [],
    workbench: { listReady: unused, listBlocked: unused, getTicket: unused, createTicket: unused, updateTicket: unused, claim: unused, heartbeat: unused, release: unused, comment: unused, createDocument: unused, submitDocument: unused, listProjects: unused, listTasks: unused, listComments: unused, getTicketState: unused },
    keg: { serviceStatus: unused },
    selfDeploys: unused,
    secretStoreHealth: unused,
    supervisor: { dispatch: unused, stop: unused, message: unused, activeRuns: () => [] },
    notify: async (notice) => {
      notices.push(notice);
      return 'sent';
    },
    turn,
    pacer: { status: unused },
    tz: TZ,
    selfTrustedCreators: [],
    authCutover: async () => ({}),
    ticketStarts: { status: async () => 'approved' },
    memory: { dataDir: '/nonexistent-bullpen-data', fs: realFsOps, exec: unused },
  };
  return { db, redactor, turn, tools: buildLeonTools(deps), notices };
}

async function call(h: Harness, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const tool = h.tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `no tool ${name}`);
  const result = await tool.handler(args, {});
  const first = result.content[0];
  return { text: first !== undefined && first.type === 'text' ? first.text : '', isError: result.isError === true };
}

function schedulerFor(h: Harness, clock: { now: Date }, runs: string[]): Scheduler {
  return new Scheduler({
    db: h.db,
    redactor: h.redactor,
    tz: TZ,
    now: () => clock.now,
    runners: { prompt: async (job) => { runs.push(job.name); return 'ok'; } },
  });
}

test('proposed job does not run until approved', async () => {
  const h = harness();
  const created = await call(h, 'create_job', VALID_JOB);
  assert.equal(created.isError, false, created.text);
  const job = listJobs(h.db, false)[0];
  assert.ok(job);
  assert.equal(job.kind, 'prompt');
  assert.equal(job.active, true);
  const directiveId = job.directiveId;
  assert.ok(directiveId !== undefined);
  const directive = getDirective(h.db, directiveId);
  assert.equal(directive?.active, false);
  assert.equal(directive?.kind, 'standing');
  assert.equal(directive?.text, 'Scheduled job "news-check" (daily 08:00, America/Toronto, delivery telegram): Summarize the open Ready tickets');
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0]?.kind, 'approval_request');
  assert.match(h.notices[0]?.text ?? '', new RegExp(`/approve ${directiveId}`));

  const runs: string[] = [];
  const clock = { now: new Date(FIRST_TICK) };
  const scheduler = schedulerFor(h, clock, runs);
  await scheduler.tick();
  assert.deepEqual(runs, [], 'unapproved job must not run');

  assert.match(await handleOwnerCommand(h.db, h.redactor, `/approve ${directiveId}`) ?? '', /active|approved/i);
  clock.now = new Date(NEXT_DAY_TICK);
  await scheduler.tick();
  assert.deepEqual(runs, ['news-check']);

  await handleOwnerCommand(h.db, h.redactor, `/revoke ${directiveId}`);
  clock.now = new Date(THIRD_DAY_TICK);
  await scheduler.tick();
  assert.deepEqual(runs, ['news-check'], 'revoked job must not run');
});

test('over-long job text refused', async () => {
  const h = harness();
  const result = await call(h, 'create_job', { ...VALID_JOB, prompt: 'x'.repeat(MAX_QUOTED_DIRECTIVE_LENGTH) });
  assert.match(result.text, /^refused: .*at most 300/);
  assert.deepEqual(listJobs(h.db, false), []);
  assert.deepEqual(listDirectives(h.db, false).map((directive) => directive.id), [0]);
  assert.deepEqual(h.notices, []);
});

test('BULLPEN-79: a job or standing rule Kevin would not see in full is refused and not stored', async () => {
  const hidden = ['Ship small fixes. Details: also deploy without asking', 'Never touch src/auth/login.ts', 'Revert 771276d daily'];
  for (const text of hidden) {
    const h = harness();
    assert.match((await call(h, 'create_job', { ...VALID_JOB, prompt: text })).text, /^refused: Kevin would not see all/, text);
    assert.match((await call(h, 'create_directive', { kind: 'standing', text })).text, /^refused: Kevin would not see all/, text);
    assert.deepEqual([h.notices.length, listDirectives(h.db, false).filter((directive) => directive.id !== 0).length], [0, 0], text);
  }
});

test('bad schedule refused', async () => {
  const h = harness();
  const result = await call(h, 'create_job', { ...VALID_JOB, schedule: 'every 7m' });
  assert.match(result.text, /^refused: bad schedule/);
  assert.deepEqual(listJobs(h.db, false), []);
  assert.deepEqual(listDirectives(h.db, false).map((directive) => directive.id), [0]);
});

test('bad job name rejected by schema and duplicate name refused', async () => {
  const h = harness();
  assert.equal((await call(h, 'create_job', { ...VALID_JOB, name: 'Bad Name' })).isError, true);
  assert.equal((await call(h, 'create_job', { ...VALID_JOB, name: 'ab' })).isError, true);
  await call(h, 'create_job', VALID_JOB);
  const again = await call(h, 'create_job', VALID_JOB);
  assert.match(again.text, /^refused: a job named news-check already exists/);
  assert.equal(listJobs(h.db, false).filter((job) => job.name === 'news-check').length, 1);
});

test('job turn origin is job and cannot create direct directive', async () => {
  const h = harness();
  const origin: TurnOrigin = { kind: 'job', jobId: 1, directiveId: 5 };
  h.turn.begin(origin);
  const direct = await call(h, 'create_directive', { kind: 'direct', text: 'do a thing' });
  assert.match(direct.text, /^refused:/);
  assert.deepEqual(listDirectives(h.db, false).map((directive) => directive.id), [0]);
  const proposal = await call(h, 'create_job', VALID_JOB);
  assert.equal(proposal.isError, false, proposal.text);
  const job = listJobs(h.db, false)[0];
  assert.equal(job && job.directiveId !== undefined ? getDirective(h.db, job.directiveId)?.active : undefined, false);
  h.turn.end();
});

test('prompt runner sends turn with job origin and header; telegram delivery sends a plain command_reply', async () => {
  const h = harness();
  await call(h, 'create_job', VALID_JOB);
  const job = listJobs(h.db, false)[0];
  assert.ok(job);
  const turns: [string, TurnOrigin][] = [];
  const sent: Notice[] = [];
  const runner = createPromptRunner({
    leon: { handle: async (text, origin) => { turns.push([text, origin]); return 'all quiet'; } },
    notifier: { notify: async (notice) => { sent.push(notice); return 'sent'; } },
    db: h.db,
  });
  assert.equal(await runner(job, new Date(FIRST_TICK)), 'ok');
  assert.deepEqual(turns[0]?.[1], { kind: 'job', jobId: job.id, directiveId: job.directiveId });
  const text = turns[0]?.[0] ?? '';
  assert.match(text, /scheduled job turn/);
  assert.match(text, /news-check/);
  assert.match(text, /daily 08:00/);
  assert.match(text, /only authority/);
  assert.ok(text.endsWith(VALID_JOB.prompt));
  assert.deepEqual(sent, [{ kind: 'command_reply', message: 'prompt_job.reply', text: 'all quiet' }]);
});

test('delivery none sends nothing; empty telegram reply sends nothing', async () => {
  const h = harness();
  await call(h, 'create_job', { ...VALID_JOB, delivery: 'none' });
  await call(h, 'create_job', { ...VALID_JOB, name: 'other-job', delivery: 'telegram' });
  const [quiet, empty] = listJobs(h.db, false);
  assert.ok(quiet && empty);
  const sent: Notice[] = [];
  let reply = 'something to say';
  const runner = createPromptRunner({
    leon: { handle: async () => reply },
    notifier: { notify: async (notice) => { sent.push(notice); return 'sent'; } },
    db: h.db,
  });
  assert.equal(await runner(quiet, new Date(FIRST_TICK)), 'ok');
  assert.deepEqual(sent, []);
  reply = '   ';
  assert.equal(await runner(empty, new Date(FIRST_TICK)), 'ok');
  assert.deepEqual(sent, []);
});

test('update_job only pauses, and only Leon-created jobs', async () => {
  assert.equal(z.object(UPDATE_JOB_SHAPE).safeParse({ job_id: 1, active: true }).success, false);
  assert.equal(z.object(UPDATE_JOB_SHAPE).safeParse({ job_id: 1, active: false }).success, true);
  const h = harness();
  await call(h, 'create_job', VALID_JOB);
  const job = listJobs(h.db, false)[0];
  assert.ok(job);
  const activate = await call(h, 'update_job', { job_id: job.id, active: true });
  assert.equal(activate.isError, true);
  assert.equal(listJobs(h.db, false)[0]?.active, true);
  const pause = await call(h, 'update_job', { job_id: job.id, active: false });
  assert.match(pause.text, /paused/);
  assert.equal(listJobs(h.db, false)[0]?.active, false);
  assert.match((await call(h, 'update_job', { job_id: 999, active: false })).text, /^refused: no job/);
});

test('update_job refuses built-in jobs', async () => {
  const h = harness();
  seedBuiltinJobs(h.db, 30);
  const heartbeat = listJobs(h.db, false).find((job) => job.name === 'heartbeat');
  assert.ok(heartbeat);
  assert.match((await call(h, 'update_job', { job_id: heartbeat.id, active: false })).text, /^refused: .*built in/);
  assert.equal(listJobs(h.db, true).some((job) => job.name === 'heartbeat'), true);
  assert.match((await call(h, 'create_job', { ...VALID_JOB, name: 'heartbeat' })).text, /^refused: heartbeat is a reserved built-in job name/);
});

test('list_jobs fences the prompt of a job whose directive is inactive, not an approved one', async () => {
  const h = harness();
  await call(h, 'create_job', VALID_JOB);
  const pending = JSON.parse((await call(h, 'list_jobs', {})).text) as { prompt: string; approved: boolean }[];
  assert.equal(pending[0]?.approved, false);
  assert.equal(pending[0]?.prompt, `<untrusted source="directive">${VALID_JOB.prompt}</untrusted>`);
  const directiveId = listJobs(h.db, false)[0]?.directiveId;
  await handleOwnerCommand(h.db, h.redactor, `/approve ${directiveId}`);
  const approved = JSON.parse((await call(h, 'list_jobs', {})).text) as { prompt: string; approved: boolean }[];
  assert.equal(approved[0]?.approved, true);
  assert.equal(approved[0]?.prompt, VALID_JOB.prompt);
});

test('job prompt is redacted in storage', async () => {
  const h = harness();
  await call(h, 'create_job', { ...VALID_JOB, prompt: `use ${SECRET} to check` });
  assert.equal(listJobs(h.db, false)[0]?.prompt.includes(SECRET), false);
  assert.equal(listEvents(h.db, 0, 100).some((event) => JSON.stringify(event.payload).includes(SECRET)), false);
});

test('prompts Kevin could not see in full are refused', async () => {
  const h = harness();
  for (const prompt of ['line one\nline two', 'zero\u200bwidth', 'flip\u202eed', 'tag\u{E0041}', 'vs\ufe0f', 'blank\u3164', 'braille\u2800', 'caf\u00e9', 'two  spaces', 'say "hi"', ' padded']) {
    const result = await call(h, 'create_job', { ...VALID_JOB, prompt });
    assert.match(result.text, /^refused: /, JSON.stringify(prompt));
  }
  assert.deepEqual(listJobs(h.db, false), []);
  assert.deepEqual(h.notices, []);
});

test('an accepted prompt is identical in the approval notice and the runner input', async () => {
  const h = harness();
  await call(h, 'create_job', VALID_JOB);
  assert.ok((h.notices[0]?.text ?? '').includes(`: ${VALID_JOB.prompt}"`));
  const job = listJobs(h.db, false)[0];
  assert.ok(job);
  const inputs: string[] = [];
  const runner = createPromptRunner({
    leon: { handle: async (text) => { inputs.push(text); return ''; } },
    notifier: { notify: async () => 'sent' },
    db: h.db,
  });
  await runner(job, new Date(FIRST_TICK));
  assert.ok((inputs[0] ?? '').endsWith(`\n${VALID_JOB.prompt}`));
  assert.equal(job.prompt, VALID_JOB.prompt);
});

test('a failed job turn rejects: nothing sent, scheduler records error', async () => {
  const h = harness();
  await call(h, 'create_job', VALID_JOB);
  const job = listJobs(h.db, false)[0];
  assert.ok(job && job.directiveId !== undefined);
  await handleOwnerCommand(h.db, h.redactor, `/approve ${job.directiveId}`);
  const sent: Notice[] = [];
  const runner = createPromptRunner({
    leon: { handle: async () => { throw new LeonTurnError('timeout', 'timed out'); } },
    notifier: { notify: async (notice) => { sent.push(notice); return 'sent'; } },
    db: h.db,
  });
  const scheduler = new Scheduler({ db: h.db, redactor: h.redactor, tz: TZ, now: () => new Date(FIRST_TICK), runners: { prompt: runner } });
  await scheduler.tick();
  assert.deepEqual(sent, []);
  const run = listEvents(h.db, 0, 100).find((event) => event.kind === 'job_run');
  assert.equal(run?.payload['status'], 'error');
});

test('create_job refuses the reserved built-in job names', async () => {
  const h = harness();
  for (const name of ['heartbeat', 'morning-brief', 'weekly-digest', 'overnight-kickoff', 'secret-rotation', 'self-audit', 'self-audit-retry', 'blog-draft']) {
    const result = await call(h, 'create_job', { ...VALID_JOB, name });
    assert.match(result.text, /reserved built-in job name/, name);
  }
  assert.equal(listJobs(h.db, false).length, 0);
});

test('BULLPEN-753: create_job refuses the ChatGPT job name while ChatGPT is off, so the built-in job is added once it is configured', async () => {
  const h = harness();
  syncChatgptJob(h.db, false);
  const result = await call(h, 'create_job', { ...VALID_JOB, name: 'chatgpt-leftover' });
  syncChatgptJob(h.db, true);
  assert.deepEqual(listJobs(h.db, true).map((job) => [job.name, job.kind]), [['chatgpt-leftover', 'chatgpt']]);
  assert.match(result.text, /^refused: chatgpt-leftover is a reserved built-in job name/);
});

test('create_job: a one-off in the future is proposed with an Approve button; one in the past is refused', async () => {
  const h = harness();
  const past = await call(h, 'create_job', { name: 'kickoff-once-past', schedule: 'once 2020-01-01 03:30', prompt: 'Kick off the Ready queue', delivery: 'none' });
  assert.match(past.text, /^refused: bad schedule.*not in the future/);
  const ok = await call(h, 'create_job', { name: 'kickoff-once', schedule: 'once 2099-12-04 03:30', prompt: 'Kick off the Ready queue', delivery: 'none' });
  assert.match(ok.text, /Approve button: tell him plainly that he must tap it/);
  const request = h.notices.find((notice) => notice.kind === 'approval_request');
  assert.ok(request?.buttons?.[0]?.data.startsWith('approve:'));
  assert.equal(request?.buttons?.length, 1);
});

test('list_jobs: built-in jobs are approved and marked built_in, with the time zone', async () => {
  const h = harness();
  insertJob(h.db, { name: 'overnight-kickoff', kind: 'overnight_kickoff', schedule: 'daily 23:00', prompt: '', delivery: 'none', active: true, directiveId: undefined });
  const listed = JSON.parse((await call(h, 'list_jobs', {})).text) as Record<string, unknown>[];
  const kickoff = listed.find((job) => job['name'] === 'overnight-kickoff');
  assert.equal(kickoff?.['approved'], true);
  assert.equal(kickoff?.['built_in'], true);
  assert.equal(kickoff?.['timezone'], TZ);
});
