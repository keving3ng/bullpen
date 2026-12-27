import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBlogPost, insertDraft, setDraftDocId } from './blog/posts.js';
import { publishApproved } from './blog/publish.js';
import type { PublishDeps } from './blog/publish.js';
import { checkDispatch, createDirective, getDirective, proposeStandingDirective, seedDirectiveZero, setDirectiveActive } from './directives.js';
import { isFactoryOn } from './factory/switch.js';
import { handleOwnerCommand } from './owner-commands.js';
import type { BlogPublisher } from './owner-commands.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { listJobs, seedBuiltinJobs } from './store/jobs.js';
import { Redactor } from './store/redact.js';
import { createTelegram } from './telegram.js';
import type { OwnerMessage } from './telegram.js';
import { readProviderSwitch } from './usage/failover-switches.js';

const OWNER = 42;

function setup(): { db: ReturnType<typeof openDatabase>; redactor: Redactor } {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  return { db, redactor: new Redactor() };
}

test('/approve activates an inactive directive, logs an answer event and confirms with the rule text', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'Keep deps patched');
  const reply = await handleOwnerCommand(db, redactor, `/approve ${proposed.id}`);
  assert.equal(reply, `Standing rule #${proposed.id} is active: "Keep deps patched"`);
  assert.equal(getDirective(db, proposed.id)?.active, true);
  const answer = listEvents(db, 0, 10).find((event) => event.kind === 'answer');
  assert.equal(answer?.actor, 'kevin');
  assert.equal(answer?.directive, proposed.id);
  assert.deepEqual(answer?.payload, { command: 'approve', directiveId: proposed.id });
});

test('the /approve reply collapses newlines and quotes in the rule text and caps it', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, `Deploy "now"\nand ${'x'.repeat(400)}`);
  const reply = await handleOwnerCommand(db, redactor, `/approve ${proposed.id}`) ?? '';
  assert.ok(!reply.includes('\n'));
  assert.ok(reply.startsWith(`Standing rule #${proposed.id} is active: "Deploy 'now' and xxx`), reply);
  const quoted = reply.slice(reply.indexOf('"') + 1, -1);
  assert.equal(quoted.length, 300);
  assert.ok(quoted.endsWith('…'));
  assert.equal(quoted.includes('"'), false);
});

test('/approve of an unknown id or an already active directive gets a short reply and changes nothing', async () => {
  const { db, redactor } = setup();
  assert.equal(await handleOwnerCommand(db, redactor, '/approve 99'), 'No directive #99.');
  const active = createDirective(db, redactor, 'direct', 'x');
  assert.equal(await handleOwnerCommand(db, redactor, `/approve ${active.id}`), `Directive #${active.id} is already active.`);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
});

test('/revoke deactivates a directive; unknown and inactive ids get short replies', async () => {
  const { db, redactor } = setup();
  const active = createDirective(db, redactor, 'direct', 'x');
  assert.equal(await handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is revoked. Reply /approve ${active.id} to restore it.`);
  assert.equal(getDirective(db, active.id)?.active, false);
  assert.equal(await handleOwnerCommand(db, redactor, `/revoke ${active.id}`), `Directive #${active.id} is already inactive.`);
  assert.equal(await handleOwnerCommand(db, redactor, '/revoke 77'), 'No directive #77.');
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => event.payload), [{ command: 'revoke', directiveId: active.id }]);
});

test('kill switch: /revoke 0 pauses the Ready-queue authority and /approve 0 restores it', async () => {
  const { db, redactor } = setup();
  assert.equal(await handleOwnerCommand(db, redactor, '/revoke 0'), 'Directive #0 is revoked. Reply /approve 0 to restore it.');
  assert.equal(getDirective(db, 0)?.active, false);
  const guard = checkDispatch(db, { project: 'overpour', ticket: 'T-1', directiveId: 0, knownProjects: ['overpour'] });
  assert.deepEqual(guard, { ok: false, reason: 'inactive_directive' });
  seedDirectiveZero(db);
  assert.equal(getDirective(db, 0)?.active, false, 'a restart must not silently restore #0');
  assert.equal(await handleOwnerCommand(db, redactor, '/approve 0'), 'Standing rule #0 is active: "Work the Ready queue"');
  assert.equal(getDirective(db, 0)?.active, true);
});

const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';

test('near-miss /approve and /revoke commands get the exact syntax and change nothing', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'x');
  for (const text of [
    `/approve ${proposed.id} now`, `/approve  ${proposed.id}`, `/approve #${proposed.id}`, `/APPROVE ${proposed.id}`,
    ` /approve ${proposed.id}`, '/approve', '/approved 1', '/revoke', '/revoke all', `/Revoke ${proposed.id}`,
  ]) {
    assert.equal(await handleOwnerCommand(db, redactor, text), SYNTAX_REPLY, text);
  }
  assert.equal(getDirective(db, proposed.id)?.active, false);
});

test('messages that do not start with a command go to Leon; an oversized exact id is unknown', async () => {
  const { db, redactor } = setup();
  assert.equal(await handleOwnerCommand(db, redactor, 'please /approve 1'), undefined);
  assert.equal(await handleOwnerCommand(db, redactor, 'hello'), undefined);
  assert.equal(await handleOwnerCommand(db, redactor, '/approve 99999999999999999999'), 'No directive #99999999999999999999.');
});

test('a non-owner /approve never reaches the command handler (existing Telegram owner gate)', async () => {
  const { db, redactor } = setup();
  const proposed = proposeStandingDirective(db, redactor, 'x');
  const updates = [
    { update_id: 1, message: { message_id: 10, from: { id: 99 }, chat: { type: 'private' }, text: `/approve ${proposed.id}` } },
  ];
  const fakeFetch = (async () => new Response(JSON.stringify({ ok: true, result: updates }))) as typeof fetch;
  const replies: string[] = [];
  const telegram = createTelegram({
    token: 't',
    ownerId: OWNER,
    fetch: fakeFetch,
    onMessage: async (message: OwnerMessage) => {
      const reply = await handleOwnerCommand(db, redactor, message.text);
      if (reply !== undefined) replies.push(reply);
    },
    log: () => undefined,
  });
  await telegram.pollOnce();
  assert.deepEqual(replies, []);
  assert.equal(getDirective(db, proposed.id)?.active, false);
});

const URGENT_SYNTAX_REPLY = 'Use exactly /urgent <id> or /urgent <id> off, for example /urgent 3.';

test('/urgent marks an active directive urgent and /urgent <id> off clears it, each logging an answer', async () => {
  const { db, redactor } = setup();
  const directive = createDirective(db, redactor, 'direct', 'Fix prod');
  assert.equal(
    await handleOwnerCommand(db, redactor, `/urgent ${directive.id}`),
    `Directive #${directive.id} is marked urgent. This changes nothing any more: any work runs on the API credit when the subscription has no room (/apicredit).`,
  );
  assert.equal(getDirective(db, directive.id)?.urgent, true);
  assert.equal(
    await handleOwnerCommand(db, redactor, `/urgent ${directive.id} off`),
    `Directive #${directive.id} is no longer marked urgent. This changes nothing: the API credit is switched with /apicredit.`,
  );
  assert.equal(getDirective(db, directive.id)?.urgent, false);
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => [event.actor, event.directive, event.payload]), [
    ['kevin', directive.id, { command: 'urgent', directiveId: directive.id }],
    ['kevin', directive.id, { command: 'urgent_off', directiveId: directive.id }],
  ]);
});

test('/urgent needs an active directive; /urgent <id> off works on an inactive one', async () => {
  const { db, redactor } = setup();
  assert.equal(await handleOwnerCommand(db, redactor, '/urgent 99'), 'No directive #99.');
  assert.equal(await handleOwnerCommand(db, redactor, '/urgent 99 off'), 'No directive #99.');
  const proposed = proposeStandingDirective(db, redactor, 'x');
  assert.equal(
    await handleOwnerCommand(db, redactor, `/urgent ${proposed.id}`),
    `Directive #${proposed.id} is not active, so it cannot be urgent. Reply /approve ${proposed.id} first.`,
  );
  assert.equal(getDirective(db, proposed.id)?.urgent, false);
  const revoked = createDirective(db, redactor, 'direct', 'y');
  await handleOwnerCommand(db, redactor, `/urgent ${revoked.id}`);
  setDirectiveActive(db, revoked.id, false);
  await handleOwnerCommand(db, redactor, `/urgent ${revoked.id} off`);
  assert.equal(getDirective(db, revoked.id)?.urgent, false, '/urgent <id> off must clear the flag on an inactive directive');
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 2);
});

test('/urgent near-miss gets syntax reply', async () => {
  const { db, redactor } = setup();
  const directive = createDirective(db, redactor, 'direct', 'Fix prod');
  for (const text of [
    `/urgent${directive.id}`, '/urgent', `/urgent  ${directive.id}`, `/urgent #${directive.id}`, `/URGENT ${directive.id}`,
    ` /urgent ${directive.id}`, `/urgent ${directive.id} on`, `/urgent ${directive.id} OFF`, `/urgent ${directive.id} off now`,
    '/urgently 3', `/Urgent ${directive.id}`,
  ]) {
    assert.equal(await handleOwnerCommand(db, redactor, text), URGENT_SYNTAX_REPLY, text);
  }
  assert.equal(getDirective(db, directive.id)?.urgent, false);
  assert.equal(await handleOwnerCommand(db, redactor, 'make #1 /urgent 1'), undefined);
});

test('/urgent 0 and /urgent 0 off are refused: #0 can never be urgent', async () => {
  const { db, redactor } = setup();
  const reply = 'Directive #0 cannot be urgent: it covers the whole Ready queue. Mark the specific directive instead.';
  assert.equal(await handleOwnerCommand(db, redactor, '/urgent 0'), reply);
  assert.equal(await handleOwnerCommand(db, redactor, '/urgent 0 off'), reply);
  assert.equal(getDirective(db, 0)?.urgent, false);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
});

const FAILOVER_NOW = new Date('2026-12-15T17:00:00Z');
const FAILOVER_DEPS = { caps: { apiCreditMonthlyUsd: 100, openrouterMonthlyUsd: 25 }, tz: 'America/Toronto', now: () => FAILOVER_NOW };
const STATUS_ON = 'Backup billing: API credit on, $0.00 of $100.00 this month; OpenRouter on, $0.00 of $25.00 this month.';

async function failoverCommand(db: ReturnType<typeof openDatabase>, redactor: Redactor, text: string, deps = FAILOVER_DEPS): Promise<string | undefined> {
  return handleOwnerCommand(db, redactor, text, undefined, undefined, undefined, deps);
}

test('BULLPEN-159: /apicredit and /openrouter set their switches, say the new state plainly and log an answer', async () => {
  const { db, redactor } = setup();
  const cases: [string, string][] = [
    ['/apicredit off', "API credit is off: when the subscription has no room for a start, the work waits for it. Reply /apicredit on to use the credit again. Backup billing: API credit off, $0.00 of $100.00 this month; OpenRouter on, $0.00 of $25.00 this month."],
    ['/apicredit on', `API credit is on: when the subscription has no room for a start, it runs on the plan's API credit instead. ${STATUS_ON}`],
    ['/openrouter off', 'OpenRouter is off: no run uses it. Reply /openrouter on to allow it again. Backup billing: API credit on, $0.00 of $100.00 this month; OpenRouter off, $0.00 of $25.00 this month.'],
    ['/openrouter on', `OpenRouter is on: a ticket you name yourself may run on it when the subscription and the API credit both have no room. ${STATUS_ON}`],
    ['/openrouter on 6h', 'OpenRouter is on for 6 h, until 18:00, then off: a ticket you name yourself may run on it when the subscription and the API credit both have no room. Backup billing: API credit on, $0.00 of $100.00 this month; OpenRouter on until 18:00, $0.00 of $25.00 this month.'],
  ];
  for (const [text, reply] of cases) assert.equal(await failoverCommand(db, redactor, text), reply, text);
  const answers = listEvents(db, 0, 10).filter((event) => event.kind === 'answer').map((event) => [event.actor, event.payload]);
  assert.deepEqual(answers, [
    ['kevin', { command: 'apicredit_off' }], ['kevin', { command: 'apicredit_on' }], ['kevin', { command: 'openrouter_off' }],
    ['kevin', { command: 'openrouter_on' }], ['kevin', { command: 'openrouter_on', hours: 6 }],
  ]);
  const zeroCap = { ...FAILOVER_DEPS, caps: { apiCreditMonthlyUsd: 0, openrouterMonthlyUsd: 25 } };
  assert.match(await failoverCommand(db, redactor, '/apicredit on', zeroCap) ?? '', /^API credit is on, but BULLPEN_API_CREDIT_MONTHLY_USD is 0, so it is still not used\./);
});

test('BULLPEN-159: /openrouter on 6h reads as off after 6 h; the switches survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-failover-'));
  try {
    const path = join(dir, 'bullpen.db');
    const before = openDatabase(path);
    await failoverCommand(before, new Redactor(), '/apicredit off');
    await failoverCommand(before, new Redactor(), '/openrouter on 6h');
    before.close();
    const after = openDatabase(path);
    const sixHours = 6 * 60 * 60 * 1000;
    assert.equal(readProviderSwitch(after, 'anthropic', FAILOVER_NOW).on, false);
    assert.equal(readProviderSwitch(after, 'openrouter', new Date(FAILOVER_NOW.getTime() + sixHours - 1)).on, true);
    assert.equal(readProviderSwitch(after, 'openrouter', new Date(FAILOVER_NOW.getTime() + sixHours)).on, false);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BULLPEN-410: the /openrouter on 72h reply and backup billing line name the end day when it is another day', async () => {
  const { db, redactor } = setup();
  const now = new Date('2026-12-14T17:00:00Z');
  const reply = await failoverCommand(db, redactor, '/openrouter on 72h', { ...FAILOVER_DEPS, now: () => now });
  assert.equal(
    reply,
    'OpenRouter is on for 72 h, until Thu 12:00, then off: a ticket you name yourself may run on it when the subscription and the API credit both have no room. Backup billing: API credit on, $0.00 of $100.00 this month; OpenRouter on until Thu 12:00, $0.00 of $25.00 this month.',
  );
});

test('BULLPEN-159: near-miss /apicredit and /openrouter get the exact usage and change nothing', async () => {
  const { db, redactor } = setup();
  const apiCredit = 'Use exactly /apicredit on or /apicredit off.';
  const openrouter = 'Use exactly /openrouter on, /openrouter on <N>h (N from 1 to 72) or /openrouter off, for example /openrouter on 6h.';
  const cases: [string, string][] = [
    ['/apicredit', apiCredit], ['/apicredit off please', apiCredit], ['/APICREDIT off', apiCredit], [' /apicredit off', apiCredit],
    ['/openrouter', openrouter], ['/openrouter on 0h', openrouter], ['/openrouter on 73h', openrouter], ['/openrouter on 6', openrouter],
    ['/openrouter on 6 h', openrouter], ['/openrouter off 2h', openrouter], ['/OpenRouter on', openrouter],
  ];
  for (const [text, reply] of cases) assert.equal(await failoverCommand(db, redactor, text), reply, text);
  assert.equal(listEvents(db, 0, 10).filter((event) => event.kind === 'answer').length, 0);
  assert.equal(readProviderSwitch(db, 'openrouter', FAILOVER_NOW).on, true, 'default on, untouched');
});

const PUBLISH_SYNTAX_REPLY = 'Use exactly /publish <id>, for example /publish 3.';

function blogDraft(db: ReturnType<typeof openDatabase>, slug = 'flaky-tests'): number {
  const id = insertDraft(db, { title: 'Flaky tests', slug, body: 'A clean post.' }, new Date());
  setDraftDocId(db, id, 'DOC-1');
  return id;
}

test('/publish near-miss gets syntax reply', async () => {
  const { db, redactor } = setup();
  const id = blogDraft(db);
  let published = 0;
  const publisher = async (): Promise<'published'> => {
    published += 1;
    return 'published';
  };
  for (const text of [`/publish ${id} now`, `/publish  ${id}`, `/publish #${id}`, `/PUBLISH ${id}`, ` /publish ${id}`, '/publish', '/published 1', '/publish all']) {
    assert.equal(await handleOwnerCommand(db, redactor, text, publisher), PUBLISH_SYNTAX_REPLY, text);
  }
  assert.equal(getBlogPost(db, id)?.status, 'draft');
  assert.equal(published, 0);
  assert.equal(await handleOwnerCommand(db, redactor, `please /publish ${id}`, publisher), undefined);
});

function site31Reply(id: number): string {
  return `Blog draft #${id} is approved. Publishing will be possible once the kgeng.dev CMS endpoint (SITE-31) exists; `
    + `send /publish ${id} again then. Nothing was sent.`;
}

test('/publish with publishing unconfigured approves only and says to send it again once SITE-31 exists', async () => {
  const { db, redactor } = setup();
  const id = blogDraft(db);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`), site31Reply(id));
  const post = getBlogPost(db, id);
  assert.equal(post?.status, 'approved');
  assert.equal(post?.approvedSha256, post?.bodySha256);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`), site31Reply(id));
  assert.deepEqual(getBlogPost(db, id), post);
  assert.equal(await handleOwnerCommand(db, redactor, '/publish 999'), 'No blog draft #999.');
  assert.equal(await handleOwnerCommand(db, redactor, '/publish 99999999999999999999'), 'No blog draft #99999999999999999999.');
});

test('/publish approves, then calls the publisher and reports its outcome', async () => {
  const { db, redactor } = setup();
  const replies: Record<string, string> = {
    published: 'is published on kgeng.dev.',
    refused: 'was not published: it failed the publish checks (see the event log).',
    failed: 'is approved but publishing failed (see the event log).',
  };
  for (const outcome of ['published', 'refused', 'failed'] as const) {
    const id = blogDraft(db, `post-${outcome}`);
    const seen: number[] = [];
    const publisher = async (publishId: number): Promise<typeof outcome> => {
      assert.equal(getBlogPost(db, publishId)?.status, 'approved');
      seen.push(publishId);
      return outcome;
    };
    assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`, publisher), `Blog post #${id} ${replies[outcome]}`);
    assert.deepEqual(seen, [id]);
  }
});

test('/publish refuses a draft without a review document, and never touches a rejected post', async () => {
  const { db, redactor } = setup();
  const noDoc = insertDraft(db, { title: 'x', slug: 'no-doc', body: 'b' }, new Date());
  let calls = 0;
  const publisher = async (): Promise<'published'> => {
    calls += 1;
    return 'published';
  };
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${noDoc}`, publisher), `Blog draft #${noDoc} has no review document, so it cannot be approved.`);
  db.prepare("UPDATE blog_posts SET status = 'rejected', doc_id = 'DOC-2' WHERE id = ?").run(noDoc);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${noDoc}`, publisher), `Blog post #${noDoc} is rejected; it cannot be published again. Nothing was done.`);
  assert.equal(calls, 0);
});

const CMS_SECRET = 'cms-admin-secret-value-xyz';

const notFound = (async (): Promise<Response> => new Response('', { status: 404 })) as typeof fetch;

function fakeCms(putFailures: number): { fetch: typeof fetch; puts: number } {
  const stored = new Set<string>();
  let failuresLeft = putFailures;
  const cms = { puts: 0, fetch: notFound };
  cms.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== 'PUT') return new Response('{}', { status: stored.has(path.slice('/api/posts/'.length)) ? 200 : 404 });
    cms.puts += 1;
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      return new Response('down', { status: 500 });
    }
    stored.add(path.slice('/api/cms/posts/'.length));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return cms;
}

function realPublisher(db: ReturnType<typeof openDatabase>, redactor: Redactor, cmsFetch: typeof fetch): BlogPublisher {
  const deps: PublishDeps = {
    db,
    redactor,
    privateTerms: [],
    baseUrl: 'https://blog.example.test',
    fetch: cmsFetch,
    getSecret: async () => CMS_SECRET,
    now: () => new Date(),
  };
  return (id) => publishApproved(deps, id);
}

test('a post approved while unconfigured is published by a later /publish once the URL is set', async () => {
  const { db, redactor } = setup();
  const id = blogDraft(db);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`), site31Reply(id));
  const approvedSha = getBlogPost(db, id)?.approvedSha256;
  const cms = fakeCms(0);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`, realPublisher(db, redactor, cms.fetch)), `Blog post #${id} is published on kgeng.dev.`);
  const post = getBlogPost(db, id);
  assert.equal(post?.status, 'published');
  assert.equal(post?.approvedSha256, approvedSha);
  assert.equal(
    await handleOwnerCommand(db, redactor, `/publish ${id}`, realPublisher(db, redactor, cms.fetch)),
    `Blog post #${id} is published; it cannot be published again. Nothing was done.`,
  );
  assert.equal(cms.puts, 1);
});

test('a failed PUT leaves the post approved and a retried /publish publishes it', async () => {
  const { db, redactor } = setup();
  const id = blogDraft(db);
  const cms = fakeCms(1);
  const publisher = realPublisher(db, redactor, cms.fetch);
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`, publisher), `Blog post #${id} is approved but publishing failed (see the event log).`);
  const approved = getBlogPost(db, id);
  assert.equal(approved?.status, 'approved');
  assert.equal(await handleOwnerCommand(db, redactor, `/publish ${id}`, publisher), `Blog post #${id} is published on kgeng.dev.`);
  assert.equal(getBlogPost(db, id)?.approvedSha256, approved?.approvedSha256);
  assert.equal(cms.puts, 2);
});

test('a retried /publish after the body was edited is refused and sends nothing', async () => {
  const { db, redactor } = setup();
  const id = blogDraft(db);
  await handleOwnerCommand(db, redactor, `/publish ${id}`);
  const approvedSha = getBlogPost(db, id)?.approvedSha256;
  db.prepare("UPDATE blog_posts SET body = 'Edited after approval' WHERE id = ?").run(id);
  const cms = fakeCms(0);
  assert.equal(
    await handleOwnerCommand(db, redactor, `/publish ${id}`, realPublisher(db, redactor, cms.fetch)),
    `Blog post #${id} was not published: it failed the publish checks (see the event log).`,
  );
  assert.equal(cms.puts, 0);
  const post = getBlogPost(db, id);
  assert.equal(post?.status, 'approved');
  assert.equal(post?.approvedSha256, approvedSha);
});

function triageActive(db: ReturnType<typeof openDatabase>): boolean | undefined {
  return listJobs(db, false).find((job) => job.name === 'backlog-triage')?.active;
}

test('/triage off pauses and /triage on resumes the backlog-triage job, each logged as Kevin\'s answer', async () => {
  const { db, redactor } = setup();
  seedBuiltinJobs(db, 10);
  assert.equal(await handleOwnerCommand(db, redactor, '/triage off'), 'Triage is off. Reply /triage on to resume it.');
  assert.equal(triageActive(db), false);
  assert.equal(await handleOwnerCommand(db, redactor, '/triage off'), 'Triage is already off.');
  assert.equal(await handleOwnerCommand(db, redactor, '/triage on'), 'Triage is on: Tess triages needs_spec tickets every 30m.');
  assert.equal(triageActive(db), true);
  assert.equal(await handleOwnerCommand(db, redactor, '/triage on'), 'Triage is already on.');
  const answers = listEvents(db, 0, 20).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => [event.actor, event.payload['command']]), [['kevin', 'triage_off'], ['kevin', 'triage_on']]);
});

test('only the exact /triage on and /triage off act; near misses get the syntax and change nothing', async () => {
  const { db, redactor } = setup();
  seedBuiltinJobs(db, 10);
  for (const text of ['/triage', '/triage of', '/Triage off', '/triage off now', ' /triage on', '/triage  off']) {
    assert.equal(await handleOwnerCommand(db, redactor, text), 'Use exactly /triage on or /triage off.', text);
  }
  assert.equal(triageActive(db), true);
  assert.equal(await handleOwnerCommand(db, redactor, 'please turn triage off'), undefined);
});

test('/triage without a seeded job says so', async () => {
  const { db, redactor } = setup();
  assert.equal(await handleOwnerCommand(db, redactor, '/triage off'), 'There is no backlog-triage job, so nothing changed.');
});

test('BULLPEN-91: /factory is off by default, /factory on changes nothing until it is built, both are logged', async () => {
  const { db, redactor } = setup();
  const offReply = 'This switch is off. Ordinary Bullpen tickets you or your Mac agent filed start by themselves; every other protected ticket asks you.';
  assert.equal(isFactoryOn(db), false, 'off until Kevin turns it on');
  assert.equal(await handleOwnerCommand(db, redactor, '/factory'), offReply);
  assert.match(await handleOwnerCommand(db, redactor, '/factory on') ?? '', /not built yet/);
  assert.equal(isFactoryOn(db), false, 'nothing is stored before tap-free starts exist');
  for (const text of ['/factory onn', '/Factory on', '/factory on now', ' /factory on', '/factory  on']) {
    assert.equal(await handleOwnerCommand(db, redactor, text), 'Use exactly /factory on, /factory off or /factory.', text);
  }
  assert.equal(await handleOwnerCommand(db, redactor, '/factory off'), offReply);
  assert.equal(isFactoryOn(db), false);
  const answers = listEvents(db, 0, 20).filter((event) => event.kind === 'answer');
  assert.deepEqual(answers.map((event) => [event.actor, event.payload['command']]), [['kevin', 'factory_on_refused_not_built'], ['kevin', 'factory_off']]);
  db.prepare("INSERT OR REPLACE INTO factory_switch (id, is_on, set_at) VALUES (1, 1, 'x')").run();
  assert.equal(isFactoryOn(db), true);
  assert.equal(await handleOwnerCommand(db, redactor, '/factory off'), offReply, 'the off command turns a stored on off');
  assert.equal(isFactoryOn(db), false);
  db.exec('DROP TABLE factory_switch');
  assert.equal(isFactoryOn(db), false, 'a switch that cannot be read counts as off');
});
