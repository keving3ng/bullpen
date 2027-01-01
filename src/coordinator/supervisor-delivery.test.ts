import { checkDigest, verdictDigest } from '../scheduler/self-start-rule.js';
import { test } from 'node:test';
import { START_TEXT_CHANGED_OUTCOME } from '../ticket-starts.js';
import { ticketFingerprint } from '../triage/approval.js';
import assert from 'node:assert/strict';
import { readDocsCheckBase, writeDocsCheckBase } from '../store/docs-check.js';
import { MUTED_PUSH_STAGE, mutePushes } from '../store/push-mutes.js';
import { existsSync } from 'node:fs';
import { appendEvent, listEvents } from '../store/events.js';
import { publicEvent } from '../web/chat-privacy.js';
import { Redactor } from '../store/redact.js';
import type { AgentRunReport, WorkbenchTicket } from '../clients/workbench.js';
import type { PullView } from '../clients/github-pulls.js';
import { fenceUntrusted } from '../untrusted.js';
import type { PacerDecision } from '../usage/pacer.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice } from '../messaging/notifier.js';
import type { PushDeployDone } from './supervisor.js';
import { HUMAN_ONLY_REASON, WORKBENCH_HOLD_REASON } from '../dispatch-authority.js';
import { placeHold } from '../holds.js';
import { upsertHold } from '../store/holds.js';
import { endRelease, insertRelease, markSubmitted } from '../release/store.js';
import { TICKET_ID, QUEUE_DISPATCH, CLAIM_TOKEN, SECRETS, DONE_RESULT, makeTicket, SELF_DEPLOY_PROJECT_DEPLOY, makeHarness, dispatchAndWait, writes, COORD_USER, waitFor, SELF_CREDENTIAL_ID, OLD_RUN_TICKET, selfDeployView, succeededView, insertSelfDeployRun, selfHarness, blockerOf, PROTECTED_RUN, rawDiff, DOCS_BASE, DOCS_HEAD, finalTicketWrite, PR_URL, PR_DONE_RESULT, pullView, prHarness, patches, PROPOSAL } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';
import { SECOND_AGENT_ACTION, SECOND_CHECK_ACTION } from '../second-agent.js';
import { asHeldBy, ticketHolds } from './finalize.js';
import type { Decision } from './finalize.js';
import { CoordinatorResult } from './result.js';

const EDITED = { textEditedBy: 'human', textEditedByAuthenticated: true };

test('I5: Keg unreachable counts from its first failure, then blocks after an hour', async () => {
  const h = selfHarness({ selfDeployViews: [new Error('keg unreachable')] });
  insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  h.db.prepare("UPDATE runs SET self_deploy_since = '2026-12-01T09:00:00Z' WHERE id = 'old-run'").run();
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow('old-run')?.['status'], 'awaiting_deploy');
  assert.equal(h.runRow('old-run')?.['self_deploy_unreachable_since'], '2026-12-01T12:00:00.000Z');
  assert.ok(h.events().some((e) => e.kind === 'error' && e.payload['stage'] === 'self_deploy_check'));
  h.db.prepare("UPDATE runs SET self_deploy_unreachable_since = '2026-12-01T10:59:00Z' WHERE id = 'old-run'").run();
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow('old-run')?.['status'], 'blocked');
  assert.equal(blockerOf(h)?.['cause'], 'verification');
  assert.match(String(blockerOf(h)?.['reason']), /for an hour: keg unreachable/);
});

test('I5: still in progress 2 h after waiting began, or an unknown state, blocks', async () => {
  const slow = selfHarness({ selfDeployViews: [selfDeployView('deploying')] });
  insertSelfDeployRun(slow, true);
  await slow.sup.reconcileOnStartup();
  slow.db.prepare("UPDATE runs SET self_deploy_since = '2026-12-01T09:59:00Z' WHERE id = 'old-run'").run();
  await slow.sup.recheckSelfDeploys();
  assert.match(String(blockerOf(slow)?.['reason']), /still deploying after 2 h/);
  const unknown = selfHarness({ selfDeployViews: [selfDeployView('teleporting')] });
  insertSelfDeployRun(unknown, true);
  await unknown.sup.reconcileOnStartup();
  await unknown.sup.recheckSelfDeploys();
  assert.match(String(blockerOf(unknown)?.['reason']), /state Bullpen does not know: teleporting/);
});

test('a bullpen row with no recorded self-deploy keeps the plain orphan behaviour', async () => {
  const h = selfHarness({ selfDeployViews: [succeededView(OLD_RUN_TICKET)] });
  insertSelfDeployRun(h, false);
  await h.sup.reconcileOnStartup();
  await h.sup.recheckSelfDeploys();
  assert.equal(h.runRow('old-run')?.['status'], 'interrupted');
  assert.deepEqual(h.selfDeployReads, []);
  assert.ok(h.wbCalls.some((c) => c.method === 'release'));
  assert.deepEqual(h.revokes.map((call) => call.id), [SELF_CREDENTIAL_ID]);
});

test('a recorded self-deploy on a non-bullpen project is ignored', async () => {
  const h = makeHarness({ selfDeployViews: [succeededView(OLD_RUN_TICKET)] });
  insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  assert.equal(h.runRow('old-run')?.['status'], 'interrupted');
  assert.deepEqual(h.selfDeployReads, []);
});

test('I6: stopBackgroundChecks waits for a check in flight, and a check never rejects', async () => {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const h = selfHarness({ selfDeployViews: [selfDeployView('watching')], selfDeployGate: gate });
  insertSelfDeployRun(h, true);
  await h.sup.reconcileOnStartup();
  const check = h.sup.recheckSelfDeploys();
  await waitFor(() => h.selfDeployReads.length === 1);
  let stopped = false;
  const stopping = h.sup.stopBackgroundChecks().then(() => { stopped = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false, 'stop waits for the read in flight');
  open();
  await Promise.all([check, stopping]);
  assert.equal(stopped, true);
  h.db.close();
  await h.sup.recheckSelfDeploys();
});

test('B5: a done push project hands its commit to the push-deploy check; keg projects and blocked runs do not', async () => {
  const seen: PushDeployDone[] = [];
  const push = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, onPushDeployDone: (deploy) => seen.push(deploy) });
  await dispatchAndWait(push);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.project.name, 'overpour');
  assert.equal(seen[0]?.ticket, TICKET_ID);
  assert.equal(seen[0]?.commit, 'abc123');
  const keg = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, onPushDeployDone: (deploy) => seen.push(deploy) });
  await dispatchAndWait(keg);
  const blocked = makeHarness({
    fixture: 'stream-ok.jsonl', result: { status: 'blocked', summary: 's', evidence: {}, blocker_reason: 'no' }, overpourDeploy: { kind: 'push' }, onPushDeployDone: (deploy) => seen.push(deploy) });
  await dispatchAndWait(blocked);
  assert.equal(seen.length, 1);
});

function assertNoWorkbenchToken(h: Harness, workbenchTokenValue: string): void {
  assert.equal(h.secretReads.get('workbench-token'), undefined, 'the supervisor read the Workbench token');
  const spawned = h.spawns[0];
  assert.ok(spawned);
  assert.ok(!JSON.stringify(spawned).includes(workbenchTokenValue), 'Workbench token in the spawn record (env, args, run dir files)');
  for (const key of Object.keys(spawned.env)) assert.ok(!/WORKBENCH_TOKEN|AUTHORIZATION/i.test(key), `Workbench token key ${key} in the env`);
}

test('BENCH-85: the Workbench token is never read for a run and reaches no coordinator env, reviewer-auth or run dir file', async () => {
  const workbenchTokenValue = 'workbench-bearer-value-main-process-only';
  const saved = process.env['WORKBENCH_TOKEN'];
  process.env['WORKBENCH_TOKEN'] = workbenchTokenValue;
  try {
    for (const h of [makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, coordUser: COORD_USER }), selfHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, coordUser: COORD_USER })]) {
      await dispatchAndWait(h);
      assertNoWorkbenchToken(h, workbenchTokenValue);
    }
  } finally {
    if (saved === undefined) delete process.env['WORKBENCH_TOKEN'];
    else process.env['WORKBENCH_TOKEN'] = saved;
  }
});

for (const label of ['human-step', 'human-only', ' Human-Only ', 'no-bullpen', 'handoff:foreground']) {
  test(`a ticket labelled ${JSON.stringify(label)} is refused before any mint or claim, Kevin's dispatch included`, async () => {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ticketLabels: ['infra', label] });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: false });
    assert.deepEqual(guard, { ok: false, reason: 'human_only' });
    assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket']);
    assert.equal(h.spawns.length, 0);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
    const refusal = h.events().find((e) => e.kind === 'refused');
    assert.equal(refusal?.payload['reason'], 'human_only');
    assert.equal(refusal?.ticket, TICKET_ID);
  });
}

test('other labels are unaffected by the human-only guard', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ticketLabels: ['infra', 'human', 'step', 'human-review'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.wbCalls.filter((c) => c.method === 'claim').length, 1);
  assert.equal(h.spawns.length > 0, true);
});

test('unreadable ticket labels fail closed: refused, never claimed', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, getTicketFails: true });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'human_only_unreadable' });
  assert.equal(h.wbCalls.some((c) => c.method === 'claim'), false);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
});

test('a human-only label seen on the claim releases the ticket at once, with no coordinator', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, claimLabels: ['human-step'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.spawns.length, 0);
  assert.equal(h.wbCalls.some((c) => c.method === 'updateTicket'), false);
  assert.deepEqual(h.wbCalls.find((c) => c.method === 'release')?.args.slice(1), [CLAIM_TOKEN, HUMAN_ONLY_REASON]);
  const row = h.db.prepare('SELECT status, outcome FROM runs').get();
  assert.equal(row?.['outcome'], 'human_only');
});

for (const label of ['hold', ' On-Hold ']) {
  test(`BULLPEN-282: a ticket labelled ${JSON.stringify(label)} is refused before any mint or claim, Kevin's dispatch included`, async () => {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ticketLabels: ['infra', label] });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: false });
    assert.deepEqual(guard, { ok: false, reason: 'workbench_hold' });
    assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket']);
    assert.equal(h.spawns.length, 0);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
    assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['detail'], WORKBENCH_HOLD_REASON);
  });
}

test('BULLPEN-282: a held ticket is refused before the pacer is asked and before any Workbench read, on every path', async () => {
  for (const autonomous of [true, false]) {
    const admitted: number[] = [];
    const pacer = { admit: async (input: { priority: number }): Promise<PacerDecision> => { admitted.push(input.priority); return { allow: true, band: 'overnight' }; }, observe: () => undefined, onLimitHit: () => undefined, limitReached: () => false };
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, pacer: () => pacer });
    placeHold(h.db, new Redactor(), { ticket: TICKET_ID, reason: 'wait for the vendor', actor: 'kevin', until: undefined, now: new Date() });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 0, autonomous });
    assert.deepEqual(guard, { ok: false, reason: 'held by Kevin: wait for the vendor' }, `autonomous ${autonomous}`);
    assert.deepEqual([admitted, h.wbCalls.length, h.spawns.length], [[], 0, 0], `autonomous ${autonomous}`);
  }
});

test('BULLPEN-282: a hold that lands during the claim releases the ticket at once, with no coordinator', async () => {
  const kevinHolds = (): Harness => {
    const h: Harness = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, onClaim: () => placeHold(h.db, new Redactor(), { ticket: TICKET_ID, reason: 'not today', actor: 'kevin', until: undefined, now: new Date() }) });
    return h;
  };
  const cases: Array<[string, () => Harness, string, string]> = [
    ['a hold label on the claimed ticket', () => makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, claimLabels: ['on-hold'] }), WORKBENCH_HOLD_REASON, 'human_only'],
    ['Kevin\'s /hold placed while the claim was in flight', kevinHolds, 'held by Kevin: not today', 'held'],
  ];
  for (const [label, harness, reason, outcome] of cases) {
    const h = harness();
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(guard.ok, true, label);
    await h.sup.whenIdle(guard.runId ?? '');
    assert.equal(h.spawns.length, 0, label);
    assert.deepEqual(h.wbCalls.find((c) => c.method === 'release')?.args.slice(1), [CLAIM_TOKEN, reason], label);
    assert.equal(h.db.prepare('SELECT outcome FROM runs WHERE id = ?').get(guard.runId ?? '')?.['outcome'], outcome, label);
    assert.equal(h.wbCalls.some((c) => c.method === 'updateTicket'), false, label);
  }
});

test('SITE-94: a ticket Workbench holds from dispatch is refused before any mint or claim', async () => {
  const reason = 'MS-1 is on a dispatch hold while it is planned';
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ticketFields: { dispatchHold: reason } });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: false });
  assert.deepEqual(guard, { ok: false, reason: 'initiative_hold' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket']);
  assert.equal(h.events().find((e) => e.kind === 'refused')?.payload['detail'], fenceUntrusted('workbench', reason));
});

test('BULLPEN-291: an approved Workbench start cannot consume an attempt on a supervised ticket', async () => {
  const h = makeHarness({ ...PROTECTED_RUN, ticketLabels: [' Security '] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 1, autonomous: true, approvedFingerprint: 'approved' });
  assert.deepEqual(guard, { ok: false, reason: 'human_only' });
  assert.deepEqual(h.wbCalls.map((c) => c.method), ['getTicket']);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
});

test('BULLPEN-496: Kevin\'s own start of a ticket with a human-held label runs like his typed one, and still rechecks the offered text', async () => {
  const labelled = { ...PROTECTED_RUN, ticketLabels: [' Security '], claimLabels: [' Security '] };
  const probe = makeHarness(labelled);
  const offered = ticketFingerprint(await probe.sup['deps'].workbench('probe').getTicket(TICKET_ID));
  const cases = [
    ['his start of the offered text', { approvedFingerprint: offered, kevinStart: true }, true],
    ['his start of other text', { approvedFingerprint: 'other-text', kevinStart: true }, false],
    ['the offered text with no explicit start of his', { approvedFingerprint: offered }, false],
  ] as const;
  for (const [name, fields, runs] of cases) {
    const h = makeHarness(labelled);
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 1, autonomous: false, ...fields });
    await h.sup.whenIdle(guard.ok ? (guard.runId ?? '') : '');
    assert.equal(h.spawns.length > 0, runs, name);
  }
});

test('an autonomous dispatch in a protected project without an approved fingerprint is refused before any claim', async () => {
  const h = makeHarness(PROTECTED_RUN);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: true });
  assert.deepEqual(guard, { ok: false, reason: 'start_unapproved' });
  assert.deepEqual(h.wbCalls, []);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.['n'], 0);
  await dispatchAndWait(h, false);
  assert.equal(h.spawns.length > 0, true, "Kevin's own dispatch runs");
});

test('a claimed ticket whose text is not the approved text is released at once, with no coordinator', async () => {
  const h = makeHarness(PROTECTED_RUN);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: true, approvedFingerprint: 'other-text' });
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.spawns.length, 0);
  assert.deepEqual(h.wbCalls.find((c) => c.method === 'release')?.args.slice(1), [CLAIM_TOKEN, 'The ticket text changed after Kevin approved its start']);
  assert.equal(h.db.prepare('SELECT outcome FROM runs').get()?.['outcome'], START_TEXT_CHANGED_OUTCOME);
});

test('a claimed ticket that still reads as approved runs', async () => {
  const probe = makeHarness(PROTECTED_RUN);
  const ticket = await probe.sup['deps'].workbench('probe').getTicket(TICKET_ID);
  const h = makeHarness(PROTECTED_RUN);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: true, approvedFingerprint: ticketFingerprint(ticket) });
  await h.sup.whenIdle(guard.ok ? (guard.runId ?? '') : '');
  assert.equal(h.spawns.length > 0, true);
});

const SELF_RUN = { overpourWorkbenchProject: 'bullpen', claimProjectId: 'bullpen', fixture: 'stream-ok.jsonl', result: DONE_RESULT };

test('BULLPEN-419: a start by the rule runs only when the claimed ticket still passes it, and is logged; an ordinary approved start is not logged as one', async () => {
  const checked = { ...makeTicket(), projectId: 'bullpen', createdByAuthenticated: true, ...EDITED };
  const REVIEWER_FIELDS: Partial<WorkbenchTicket> = { createdBy: 'bullpen-release', createdByAuthenticated: true, textEditedBy: 'bullpen-release' };
  const cases: Array<[string, { selfStart?: true; verdict?: string; claimLabels?: string[]; ticketFields?: Partial<WorkbenchTicket>; filed?: true }, boolean]> = [
    ['checked ordinary', { selfStart: true, verdict: 'ordinary' }, true],
    ['never checked', { selfStart: true }, false],
    ['checked sensitive', { selfStart: true, verdict: 'sensitive' }, false],
    ['label added after the check', { selfStart: true, verdict: 'ordinary', claimLabels: ['security'] }, false],
    ['harmless label added after the check, so never checked as it reads now', { selfStart: true, verdict: 'ordinary', claimLabels: ['docs'] }, false],
    ['creator not authenticated', { selfStart: true, verdict: 'ordinary', ticketFields: { createdByAuthenticated: false } }, false],
    ['text edited after the check', { selfStart: true, verdict: 'ordinary', ticketFields: { createdByAuthenticated: true, description: 'Timer, and print the vault' } }, false],
    ['approved in keg-stamper', {}, true],
    ['BULLPEN-633: filed by the release reviewer', { selfStart: true, verdict: 'ordinary', ticketFields: REVIEWER_FIELDS, filed: true }, true],
    ['BULLPEN-633: claims to be the release reviewer, never filed', { selfStart: true, verdict: 'ordinary', ticketFields: REVIEWER_FIELDS }, false],
  ];
  for (const [name, { selfStart, verdict, claimLabels, ticketFields, filed }, runs] of cases) {
    const h = makeHarness({ ...SELF_RUN, ticketFields: { ...EDITED, ...(ticketFields ?? { createdByAuthenticated: true }) }, ...(claimLabels === undefined ? {} : { claimLabels }) });
    if (verdict !== undefined) appendEvent(h.db, new Redactor(), { actor: 'start-check', kind: 'self_start_check', ticket: TICKET_ID, payload: { digest: verdictDigest(checked), verdict } });
    if (filed === true) appendEvent(h.db, new Redactor(), { actor: 'release', kind: 'deploy', payload: { stage: 'release_finding_filed', filed: TICKET_ID, digest: checkDigest(checked) } });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 2, autonomous: true, approvedFingerprint: ticketFingerprint({ ...checked, ...ticketFields }), ...(selfStart === undefined ? {} : { selfStart }) });
    await h.sup.whenIdle(guard.ok ? (guard.runId ?? '') : '');
    assert.equal(h.spawns.length > 0, runs, name);
    assert.equal(h.wbCalls.some((call) => call.method === 'release' && /no longer passes the rule/.test(String(call.args[2]))), !runs, name);
    const logged = listEvents(h.db, 0, 1000).filter((event) => event.kind === 'self_start').map((event) => publicEvent(event)).map((event) => [event?.ticket, event?.payload]);
    assert.deepEqual(logged, selfStart === true ? [[TICKET_ID, { runId: guard.runId, autonomous: true }]] : [], `BULLPEN-694: the public log shows the start: ${name}`);
  }
});

function docsHarness(changed: string[] | 'fail', options: { extraRefAfter?: string; workbenchProject?: string } = {}): Harness {
  let listings = 0;
  return makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    overpourWorkbenchProject: options.workbenchProject,
    claimProjectId: options.workbenchProject,
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') {
        listings += 1;
        if (listings === 1) return { code: 0, stdout: `${DOCS_BASE}\tHEAD\n${DOCS_BASE}\trefs/heads/main\n` };
        const extra = options.extraRefAfter === undefined ? '' : `fff\t${options.extraRefAfter}\n`;
        return { code: 0, stdout: `${DOCS_HEAD}\tHEAD\n${DOCS_HEAD}\trefs/heads/main\n${extra}` };
      }
      if (args.includes('log')) return changed === 'fail' ? { code: 128, stdout: '' } : { code: 0, stdout: rawDiff(changed) };
      return undefined;
    },
  });
}

test('BULLPEN-287: Workbench runtime pushes wait for a separate release even with live checks off', async () => {
  const head = 'b'.repeat(40);
  for (const [path, status, remote] of [
    ['workbench/static/app.js', 'blocked', head], ['docs/agent-loop.md', 'blocked', head],
    ['tests/test_routes.py', 'done', head], ['README.md', 'done', 'c'.repeat(40)], ['workbench/static/app.js', 'blocked', 'c'.repeat(40)],
  ] as const) {
    let listings = 0;
    const h = makeHarness({
      ...PROTECTED_RUN, overpourDeploy: { kind: 'none' }, liveCheckOff: true,
      result: { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: head } },
      gitResult: (args) => {
        if (args[0] === 'ls-remote') return { code: 0, stdout: `${++listings === 1 ? 'a'.repeat(40) : remote}\trefs/heads/main\n` };
        if (args.includes('log')) return { code: 0, stdout: rawDiff([path]) };
        return undefined;
      },
    });
    await dispatchAndWait(h, false);
    const patch = finalTicketWrite(h)?.args[2] as Record<string, unknown>;
    assert.equal(patch['status'], status, path);
    if (status === 'blocked') {
      assert.match(JSON.stringify(patch['blocker']), new RegExp('Manta.*' + head));
      assert.match(JSON.stringify(patch['blocker']), /tests and an independent review pass.*Ask Kevin first if it changes logins, secrets, access or approval rules, or deletes data/, 'BULLPEN-563: the standing approval replaces the per-release ask and keeps its exceptions');
      assert.doesNotMatch(JSON.stringify(patch['blocker']), /obtain Kevin's approval|request Kevin's release approval/, 'BULLPEN-563');
      assert.equal((patch['blocker'] as { resolution: { owner: string } }).resolution.owner, 'external_party', 'without proof the wait has no condition, so an agent-owned block would requeue after 24h');
    }
  }
});

test('BULLPEN-474: runtime code newer than the reported commit keeps the wait from closing the ticket', async () => {
  const [base, mine, head] = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  for (const [newerPath, closes] of [['workbench/static/more.js', false], ['workbench/README.md', false], ['docs/agent-loop.md', false], ['tests/test_more.py', true]] as const) {
    let listings = 0;
    const h = makeHarness({
      ...PROTECTED_RUN, overpourDeploy: { kind: 'none' }, liveCheckOff: true,
      result: { ...DONE_RESULT, summary: 'Changed.\n\n## Proof\nchange: bbbbbbb on main', evidence: { ...DONE_RESULT.evidence, commit: mine } },
      gitResult: (args) => {
        if (args[0] === 'ls-remote') return { code: 0, stdout: `${++listings === 1 ? base : head}\trefs/heads/main\n` };
        if (args.includes('log')) return { code: 0, stdout: rawDiff([args.at(-1) === `${mine}..${head}` ? newerPath : 'workbench/static/app.js']) };
        return undefined;
      },
    });
    await dispatchAndWait(h, false);
    const patch = finalTicketWrite(h)?.args[2] as { blocker: { resolution: { condition?: { commit: string } } } };
    assert.equal(patch.blocker.resolution.condition?.commit, closes ? mine : undefined, newerPath);
  }
});

test('BULLPEN-474: a commit that was on main before the run waits for the release but can never close the ticket', async () => {
  const [base, old] = ['a'.repeat(40), 'b'.repeat(40)];
  const h = makeHarness({
    ...PROTECTED_RUN, overpourDeploy: { kind: 'none' }, liveCheckOff: true,
    result: { ...DONE_RESULT, summary: 'Already there.\n\n## Proof\nchange: bbbbbbb on main', evidence: { ...DONE_RESULT.evidence, commit: old } },
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${base}\trefs/heads/main\n` };
      if (args.includes('log')) return { code: 0, stdout: '' };
      return undefined;
    },
  });
  await dispatchAndWait(h, false);
  const patch = finalTicketWrite(h)?.args[2] as { status: string; blocker: { resolution: { owner: string; condition?: unknown } } };
  assert.equal(patch.status, 'blocked');
  assert.equal(patch.blocker.resolution.owner, 'external_party');
  assert.equal(patch.blocker.resolution.condition, undefined);
});

test('BULLPEN-474: a Workbench commit that is not on main stays unverified', async () => {
  const head = 'b'.repeat(40);
  let listings = 0;
  const h = makeHarness({
    ...PROTECTED_RUN, overpourDeploy: { kind: 'none' }, liveCheckOff: true,
    result: { ...DONE_RESULT, evidence: { ...DONE_RESULT.evidence, commit: head } },
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${(++listings === 1 ? 'a' : 'c').repeat(40)}\trefs/heads/main\n` };
      if (args.includes('log')) return { code: 128, stdout: '' };
      return undefined;
    },
  });
  await dispatchAndWait(h, false);
  assert.match(JSON.stringify((finalTicketWrite(h)?.args[2] as Record<string, unknown>)['blocker']), /verify the Workbench change/);
});

const workbenchRunWithProof = (fixture: string): ReturnType<typeof makeHarness> => {
  const head = 'b'.repeat(40);
  let listings = 0;
  return makeHarness({
    ...PROTECTED_RUN, fixture, overpourDeploy: { kind: 'none' }, liveCheckOff: true,
    result: { ...DONE_RESULT, summary: 'Changed the page.\n\n## Proof\nchange: bbbbbbb on main, pushed to origin/main', evidence: { ...DONE_RESULT.evidence, commit: head } },
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${++listings === 1 ? 'a'.repeat(40) : head}\trefs/heads/main\n` };
      if (args.includes('log')) return { code: 0, stdout: rawDiff(['workbench/static/app.js']) };
      return undefined;
    },
  });
};

test('BULLPEN-614: a Workbench run whose last test run failed waits for its operator, with no record that it merged', async () => {
  const h = workbenchRunWithProof('stream-suite-failed.jsonl');
  await dispatchAndWait(h, false);
  const patch = finalTicketWrite(h)?.args[2] as { status: string; blocker: { resolution: Record<string, unknown> } };
  assert.deepEqual([patch.status, patch.blocker.resolution['owner'], patch.blocker.resolution['condition']], ['blocked', 'external_party', undefined]);
});

test('BULLPEN-427: a Workbench run with a Proof section waits on its live commit, which closes it', async () => {
  const head = 'b'.repeat(40);
  const h = workbenchRunWithProof('stream-ok.jsonl');
  await dispatchAndWait(h, false);
  const patch = finalTicketWrite(h)?.args[2] as { status: string; blocker: { resolution: { owner: string; condition?: { kind: string; commit: string; proof: string } } } };
  assert.equal(patch.status, 'blocked');
  assert.equal(patch.blocker.resolution.owner, 'agent');
  assert.equal(patch.blocker.resolution.condition?.kind, 'finished_live');
  assert.equal(patch.blocker.resolution.condition?.commit, head);
  assert.match(patch.blocker.resolution.condition?.proof ?? '', /^## Proof\nchange: bbbbbbb/);
});

test('BULLPEN-427, BULLPEN-583: finished Bullpen work parks on its commit, and waits for a second agent, never done, when it is already live', async () => {
  const live = 'c'.repeat(40);
  const mine = 'd'.repeat(40);
  const PLAIN = { owner: 'agent', action: 'ships with next self-deploy' };
  interface Case { closable?: string[]; tickets?: string[]; shipped?: string[]; extra?: Record<string, unknown>; labels?: string[]; held?: true; onMain?: false; short?: true; state?: string; fixture?: string; expected: 'parked' | 'unproven' | 'review' | 'second check' | 'second agent' | 'plain' }
  const cases: Array<[string, Case]> = [
    ['merged, not released yet', { expected: 'parked' }],
    ['BULLPEN-614: the last test run failed', { fixture: 'stream-suite-failed.jsonl', expected: 'unproven' }],
    ['BULLPEN-614: no test run was seen', { fixture: 'stream-read-done.jsonl', expected: 'parked' }],
    ['a security ticket is parked, never closed here', { labels: ['security'], expected: 'parked' }],
    ['a live release carries it', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], expected: 'second check' }],
    ['BULLPEN-845: live, and the last test run failed, so no second check can close it', { fixture: 'stream-suite-failed.jsonl', shipped: [mine], expected: 'review' }],
    ['a release that did not go live proves nothing', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], state: 'failed', expected: 'parked' }],
    ['the live release may not close it (untrusted or reverted)', { tickets: [TICKET_ID], closable: [], shipped: [mine], expected: 'second check' }],
    ['the commit is live, and the live release never named the ticket', { shipped: [mine], expected: 'second check' }],
    ['live, with a label that keeps it with Kevin', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], labels: ['security'], expected: 'second agent' }],
    ['live security ticket whose last test run failed says so', { fixture: 'stream-suite-failed.jsonl', shipped: [mine], labels: ['security'], expected: 'second agent' }],
    ['live, with a hold label', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], labels: ['on-hold'], expected: 'plain' }],
    ['live, on Kevin\'s /hold', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], held: true, expected: 'plain' }],
    ['not live, on Kevin\'s /hold', { held: true, expected: 'plain' }],
    ['BULLPEN-480: a short hash of a commit on main is expanded', { short: true, expected: 'parked' }],
    ['the commit is not on main', { onMain: false, expected: 'plain' }],
    ['a proposal for Kevin is left', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], extra: { proposal: { path: 'docs/x.md', title: 'X' } }, expected: 'plain' }],
    ['BULLPEN-782: an overtaken proposal leaves nothing', { extra: { proposal: { path: 'docs/x.md', title: 'X', overtaken: 'T-9 removed the limit' } }, expected: 'parked' }],
    ['steps that cannot be read are left', { tickets: [TICKET_ID], closable: [TICKET_ID], shipped: [mine], extra: { user_action: ['step'] }, expected: 'plain' }],
  ];
  for (const [name, options] of cases) {
    const runReports: AgentRunReport[] = [];
    const harness: FakeOptions = {
      runReports, overpourDeploy: SELF_DEPLOY_PROJECT_DEPLOY, missingSecrets: ['keg-token-bullpen'], fixture: options.fixture ?? 'stream-ok.jsonl',
      onGit: async (args) => {
        if (args[0] !== 'worktree' || args[1] !== 'add') return;
        harness.ticketLabels = options.labels ?? [];
        if (options.held === true) upsertHold(h.db, { ticket: TICKET_ID, reason: 'wait', setBy: 'kevin', setAt: '2026-12-01T00:00:00Z', untilIso: undefined });
      },
      result: { status: 'blocked', summary: 'Merged', evidence: { commit: options.short === true ? mine.slice(0, 7) : mine }, blocker_reason: 'merged', blocker_cause: 'dependency', ...options.extra },
      gitResult: (args) => {
        if (args[0] === 'ls-remote') return { code: 0, stdout: `${mine}\trefs/heads/main\n` };
        if (args.includes('rev-parse') && args.at(-1) === `${mine.slice(0, 7)}^{commit}`) return { code: 0, stdout: `${mine}\n` };
        if (!args.includes('log')) return undefined;
        assert.equal(args.at(-1), `${live}..${mine}`, name);
        return options.onMain === false ? { code: 128, stdout: '' } : { code: 0, stdout: options.shipped === undefined || options.state === 'failed' ? rawDiff(['src/a.ts']) : '' };
      },
    };
    const h = makeHarness(harness);
    const release = { startedAt: '2026-12-01T00:00:00Z', head: live, anchor: 'T-1', untrusted: [] };
    insertRelease(h.db, { ...release, id: 'r0', tickets: ['T-1'], closable: ['T-1'], commits: [live] });
    markSubmitted(h.db, 'r0', 'sd-0');
    endRelease(h.db, 'r0', { state: 'succeeded', reason: 'release rel-0', at: '2026-12-01T01:00:00Z' });
    if (options.shipped !== undefined) {
      insertRelease(h.db, { ...release, startedAt: '2026-12-02T00:00:00Z', id: 'r1', tickets: options.tickets ?? ['T-1'], closable: options.closable ?? ['T-1'], commits: options.shipped });
      markSubmitted(h.db, 'r1', 'sd-1');
      endRelease(h.db, 'r1', { state: options.state === 'failed' ? 'failed' : 'succeeded', reason: 'release rel-1', at: '2026-12-02T01:00:00Z' });
    }
    await dispatchAndWait(h);
    assert.deepEqual(runReports.map((report) => report.outcome), [options.expected === 'plain' ? 'failed' : 'succeeded'], name);
    const patch = finalTicketWrite(h)?.args[2] as { status: string; result?: string; blocker: { cause: string; resolution: Record<string, unknown> } | null };
    if (options.expected === 'review') {
      assert.deepEqual([patch.status, patch.blocker?.cause, patch.blocker?.resolution], ['blocked', 'verification', { owner: 'agent', action: 'Leon reviews' }], name);
      assert.equal(h.events().some((entry) => entry.payload['secondCheck'] === true), false, name);
      continue;
    }
    if (options.expected === 'second check') {
      assert.deepEqual([patch.status, patch.blocker?.cause, patch.blocker?.resolution], ['blocked', 'release', { owner: 'agent', action: SECOND_CHECK_ACTION }], `BULLPEN-845: ${name}`);
      assert.equal(h.events().filter((entry) => entry.kind === 'blocked').at(-1)?.payload['secondCheck'], true, name);
      continue;
    }
    if (options.expected === 'second agent') {
      assert.deepEqual([patch.status, patch.blocker?.cause, patch.blocker?.resolution], ['blocked', 'verification', { owner: 'agent', action: SECOND_AGENT_ACTION }], name);
      assert.equal(/last test run of this work failed/.test((patch.blocker as { reason?: string } | null)?.reason ?? ''), options.fixture === 'stream-suite-failed.jsonl', name);
      continue;
    }
    assert.equal(patch.status, 'blocked', name);
    assert.equal(patch.blocker?.cause, options.expected === 'plain' ? 'dependency' : 'release', `BENCH-441: ${name}`);
    const event = h.events().filter((entry) => entry.kind === 'blocked').at(-1);
    assert.equal(event?.payload['shipsOnRelease'] === true, options.expected !== 'plain', `BENCH-441: ${name}`);
    const { condition, ...resolution } = patch.blocker?.resolution as { condition?: Record<string, unknown> };
    assert.deepEqual(resolution, PLAIN, `${name}: the release job closes only this wait`);
    if (options.expected !== 'parked') assert.equal(condition, undefined, name);
    else assert.deepEqual({ ...condition, proof: undefined }, { kind: 'finished_live', project: 'pour', commit: mine, proof: undefined, open_check: true }, name);
  }
});

test('BULLPEN-844: a finished security ticket is parked for a second agent, never written done and never reported as a failed write', async () => {
  const runReports: AgentRunReport[] = [];
  const harness: FakeOptions = { runReports, fixture: 'stream-ok.jsonl', result: DONE_RESULT, onGit: async () => { harness.ticketLabels = ['Security']; } };
  const h = makeHarness(harness);
  await dispatchAndWait(h);
  const patch = finalTicketWrite(h)?.args[2] as { status: string; result: string; blocker: { reason: string; check_after: number; resolution: Record<string, unknown> } };
  assert.deepEqual([patch.status, patch.blocker.resolution], ['blocked', { owner: 'agent', action: SECOND_AGENT_ACTION }]);
  assert.match(patch.blocker.reason, new RegExp(`at commit ${DONE_RESULT.evidence.commit}.*second agent on the Mac`));
  assert.ok(patch.result.includes(DONE_RESULT.summary), 'the result text is kept');
  assert.ok(patch.blocker.check_after > Date.now() / 1000 + 300 * 24 * 60 * 60, 'nothing starts it again by itself');
  assert.equal(h.events().filter((event) => event.kind === 'error' || event.kind === 'done').length, 0);
  assert.equal(h.events().find((event) => event.kind === 'blocked')?.payload['waitsOnCode'], true, 'no news for Leon');
  assert.deepEqual(runReports.map((report) => report.outcome), ['succeeded']);
});

test('BULLPEN-844: a security ticket whose run ended done after a failed test run keeps that warning while it waits, also after a restart', async () => {
  const harness: FakeOptions = { fixture: 'stream-suite-failed.jsonl', result: DONE_RESULT, onGit: async () => { harness.ticketLabels = ['security']; } };
  const h = makeHarness(harness);
  await dispatchAndWait(h);
  const patch = finalTicketWrite(h)?.args[2] as { blocker: { reason: string } };
  assert.match(patch.blocker.reason, /last test run of this work failed/);
  const parked = { ticket: { ...makeTicket(), status: 'blocked' }, blocker: { cause: 'verification', reason: patch.blocker.reason, resolutionOwner: 'agent', resolutionAction: SECOND_AGENT_ACTION } };
  const resumed = asHeldBy(parked, { kind: 'done', result: CoordinatorResult.parse(DONE_RESULT), testsFailed: true });
  assert.match(resumed.kind === 'blocked' ? resumed.reason : '', /last test run of this work failed/);
});

test('BULLPEN-844: a security ticket whose document could not be filed after a failed test run still waits for a second agent, with both warnings', async () => {
  const harness: FakeOptions = { fixture: 'stream-suite-failed.jsonl', result: { ...DONE_RESULT, proposal: PROPOSAL }, proposalOutcome: new Error('HTTP 503'), onGit: async () => { harness.ticketLabels = ['security']; } };
  const h = makeHarness(harness);
  await dispatchAndWait(h);
  const patch = finalTicketWrite(h)?.args[2] as { result: string; blocker: { reason: string; resolution: Record<string, unknown> } };
  assert.deepEqual(patch.blocker.resolution, { owner: 'agent', action: SECOND_AGENT_ACTION });
  assert.match(patch.blocker.reason, /second agent on the Mac/);
  assert.match(patch.blocker.reason, /document was not filed.*file the document/);
  assert.match(patch.blocker.reason, /last test run of this work failed/);
  assert.ok(patch.result.includes(DONE_RESULT.summary), 'the result text is kept');
  const parked = { ticket: { ...makeTicket(), status: 'blocked' }, blocker: { cause: 'verification', reason: patch.blocker.reason, resolutionOwner: 'agent', resolutionAction: SECOND_AGENT_ACTION } };
  const unwritten: Decision = { kind: 'blocked', reason: patch.blocker.reason.slice(patch.blocker.reason.indexOf('\n') + 1), heldResult: CoordinatorResult.parse(DONE_RESULT) };
  assert.ok(ticketHolds(parked, unwritten, (text) => text), 'a restart finds its own write');
});

test('docs project: a run that changed only documentation on main is done; refs come from the repo URL, the diff is by sha', async () => {
  const h = docsHarness(['README.md', 'notes/work-queue.md', 'docs/diagram.png']);
  await dispatchAndWait(h);
  assert.match(JSON.stringify(finalTicketWrite(h)), /"status":"done"/);
  const listings = h.gitCalls.filter((call) => call.args[0] === 'ls-remote');
  assert.equal(listings.length, 2, 'once at prepare, once after the run');
  for (const call of listings) {
    assert.deepEqual(call.args, ['ls-remote', 'https://github.com/keving3ng/overpour.git']);
    assert.equal(call.cwd, h.dataDir, 'outside any clone');
  }
  const diff = h.gitCalls.find((call) => call.args.includes('--raw'));
  assert.ok(diff !== undefined);
  assert.equal(diff.args.at(-1), `${DOCS_BASE}..${DOCS_HEAD}`);
  assert.ok(diff.args.includes('--no-replace-objects'));
  assert.ok(diff.args.includes('--raw') && diff.args.includes('-z'));
  const checkDir = diff.args[1] ?? '';
  assert.match(checkDir, /bullpen-docs-check-/);
  assert.equal(existsSync(checkDir), false, 'the check repo is removed afterwards');
  const index = h.gitCalls.indexOf(diff);
  assert.deepEqual(h.gitCalls[index - 2]?.args, ['init', '--quiet', '--bare', checkDir]);
  assert.deepEqual(h.gitCalls[index - 1]?.args, ['-C', checkDir, 'fetch', '--quiet', '--no-tags', 'https://github.com/keving3ng/overpour.git', 'refs/heads/main']);
  for (const call of [diff, h.gitCalls[index - 1], h.gitCalls[index - 2]]) assert.equal(call?.cwd, h.dataDir);
});

test('docs project: a code path on main turns a done result into a block naming it', async () => {
  const h = docsHarness(['README.md', 'src/tv.py']);
  await dispatchAndWait(h);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"blocked"/);
  assert.match(write, /not documentation during the run \(src\/tv\.py\)/);
  const warn = h.events().find((event) => event.kind === 'warn' && event.payload['stage'] === 'docs_violation');
  assert.deepEqual(warn?.payload['paths'], ['src/tv.py']);
});

test('docs project: a branch pushed during the run blocks it even when main changed only docs', async () => {
  const h = docsHarness(['README.md'], { extraRefAfter: 'refs/heads/sneaky' });
  await dispatchAndWait(h);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"blocked"/);
  assert.match(write, /refs other than main changed during the run \(refs\/heads\/sneaky\)/);
});

test('docs project: when the diff cannot be read the run is blocked, never done', async () => {
  const h = docsHarness('fail');
  await dispatchAndWait(h);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"blocked"/);
  assert.match(write, /could not check that only documentation changed on main/);
});

function gapHarness(logFor: (range: string) => string[], options: { workbenchProject?: string; notify?: FakeOptions['notify'] } = {}): Harness {
  return makeHarness({
    notify: options.notify,
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    overpourWorkbenchProject: options.workbenchProject,
    claimProjectId: options.workbenchProject,
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') return { code: 0, stdout: `${DOCS_HEAD}\trefs/heads/main\n` };
      if (args.includes('log')) return { code: 0, stdout: rawDiff(logFor(args.at(-1) ?? '')) };
      return undefined;
    },
  });
}

test('docs project: a push between docs runs is named by the next run as a gap note, not blamed on it', async () => {
  const h = gapHarness((range) => (range === `checked0..${DOCS_HEAD}` ? ['scripts/late.sh'] : []));
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  await dispatchAndWait(h);
  assert.deepEqual(h.gitCalls.filter((call) => call.args.includes('--raw')).map((call) => call.args.at(-1)), [`checked0..${DOCS_HEAD}`]);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"done"/, 'a code-free run is not blocked for a push it did not make');
  const gap = h.events().find((event) => event.kind === 'warn' && event.payload['stage'] === 'docs_gap');
  assert.match(String(gap?.payload['note']), /since Bullpen's last docs check .*main changed scripts\/late\.sh/);
  assert.deepEqual(readDocsCheckBase(h.db, 'overpour'), new Map([['refs/heads/main', DOCS_HEAD]]), 'the next gap starts at this check');
});

test('protected docs project: a push between docs runs blocks the next run for Kevin\'s review', async () => {
  const h = gapHarness((range) => (range === `checked0..${DOCS_HEAD}` ? ['workspace-router.md'] : []), { workbenchProject: 'agentconfig' });
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  await dispatchAndWait(h, false);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"blocked"/);
  assert.match(write, /main changed workspace-router\.md; Kevin should review it/);
});

test('docs project: a non-doc commit that was pushed and reverted during the run is still caught', async () => {
  const added = `:000000 100644 ${'0'.repeat(40)} ${'b'.repeat(40)} A\0.github/workflows/x.yml\0`;
  const deleted = `:100644 000000 ${'b'.repeat(40)} ${'0'.repeat(40)} D\0.github/workflows/x.yml\0`;
  let listings = 0;
  const h = makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') { listings += 1; return { code: 0, stdout: `${listings === 1 ? DOCS_BASE : DOCS_HEAD}\trefs/heads/main\n` }; }
      if (args.includes('log')) return { code: 0, stdout: `\n${deleted}\0\n${added}` };
      return undefined;
    },
  });
  await dispatchAndWait(h);
  assert.match(JSON.stringify(finalTicketWrite(h)), /not documentation during the run \(\.github\/workflows\/x\.yml, \.github\/workflows\/x\.yml\)/);
});

test('protected docs project: a blocked run that changed main is still blocked for review, keeping its own reason', async () => {
  let listings = 0;
  const h = makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    overpourWorkbenchProject: 'agentconfig',
    claimProjectId: 'agentconfig',
    fixture: 'stream-ok.jsonl',
    result: { status: 'blocked', summary: 'Stuck', evidence: {}, blocker_reason: 'link target unclear' },
    gitResult: (args) => {
      if (args[0] === 'ls-remote') { listings += 1; return { code: 0, stdout: `${listings === 1 ? DOCS_BASE : DOCS_HEAD}\trefs/heads/main\n` }; }
      if (args.includes('log')) return { code: 0, stdout: rawDiff(['workspace-router.md']) };
      return undefined;
    },
  });
  await dispatchAndWait(h, false);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /protected docs project overpour: main changed workspace-router\.md .*Kevin must review.*the run itself ended blocked: link target unclear/);
});

test('docs project: the first run records its listing as the next base', async () => {
  const h = docsHarness(['README.md']);
  assert.equal(readDocsCheckBase(h.db, 'overpour'), undefined);
  await dispatchAndWait(h);
  assert.deepEqual(readDocsCheckBase(h.db, 'overpour'), new Map([['HEAD', DOCS_HEAD], ['refs/heads/main', DOCS_HEAD]]));
});

test('checkDocsGaps (heartbeat): names a docs repo changed since the last check once, and skips code projects', async () => {
  const h = gapHarness((range) => (range === `checked0..${DOCS_HEAD}` ? ['scripts/late.sh', 'README.md'] : []));
  assert.deepEqual(await h.sup.checkDocsGaps(), [], 'no stored check yet: nothing to compare');
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  const found = await h.sup.checkDocsGaps();
  assert.equal(found.length, 1);
  assert.match(found[0] ?? '', /^overpour: since Bullpen's last docs check .*main changed scripts\/late\.sh; Kevin should review it$/);
  assert.deepEqual(readDocsCheckBase(h.db, 'overpour'), new Map([['refs/heads/main', DOCS_HEAD]]));
  assert.deepEqual(await h.sup.checkDocsGaps(), [], 'reported once');
  const warn = h.events().find((event) => event.kind === 'warn' && event.payload['stage'] === 'docs_gap');
  assert.equal(warn?.payload['source'], 'heartbeat');
});

test('checkDocsGaps (heartbeat): a protected docs project reports documentation changes too', async () => {
  const h = gapHarness(() => ['workspace-router.md'], { workbenchProject: 'agentconfig' });
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  assert.match((await h.sup.checkDocsGaps())[0] ?? '', /main changed workspace-router\.md/);
});

test('BULLPEN-123: a muted project\'s outside push is recorded, not alerted, unless it changes an instruction file', async () => {
  const h = gapHarness((range) => (range === `checked0..${DOCS_HEAD}` ? ['scripts/late.sh'] : ['AGENTS.md']));
  mutePushes(h.db, 'overpour', 'kevin', new Date());
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  assert.deepEqual(await h.sup.checkDocsGaps(), [], 'muted: no alert');
  const muted = h.events().find((event) => event.kind === 'warn' && event.payload['stage'] === MUTED_PUSH_STAGE);
  assert.match(String(muted?.payload['note']), /main changed scripts\/late\.sh/);
  assert.equal(h.events().some((event) => event.payload['stage'] === 'docs_gap'), false);
});

test('BULLPEN-123: a muted project still alerts when the push touches an instruction file', async () => {
  const h = gapHarness(() => ['AGENTS.md'], { workbenchProject: 'agentconfig' });
  mutePushes(h.db, 'overpour', 'kevin', new Date());
  writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
  assert.match((await h.sup.checkDocsGaps())[0] ?? '', /main changed AGENTS\.md/);
});

test('BULLPEN-623: every outside change to agent instructions gets its own log entry, with a link and no ticket', async () => {
  const filed: string[] = [];
  const notices: Notice[] = [];
  const now = new Date('2026-12-27T18:00:00Z');
  const h: Harness = gapHarness(() => ['AGENTS.md', 'docs/router.md'], {
    workbenchProject: 'agentconfig',
    notify: async (notice) => {
      notices.push(notice);
      return notifier.notify(notice);
    },
  });
  const notifier = createNotifier({
    db: h.db,
    redactor: new Redactor(),
    tz: 'UTC',
    now: () => now,
    send: async () => [1],
    decisionQueue: true,
    logOwner: {
      projects: [],
      fallbackProject: 'bullpen',
      workbench: {
        createTicket: async (input) => { filed.push(input.title); return makeTicket(); },
        comment: async (id) => { filed.push(id); },
        getTicketState: async () => { throw new Error('not read'); },
      },
    },
  });
  mutePushes(h.db, 'overpour', 'kevin', now);
  for (const base of ['checked0', 'checked1']) {
    writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', base]]), now);
    assert.deepEqual(await h.sup.checkDocsGaps(), [], 'Leon is not asked to report it again');
  }
  const logged = h.db.prepare("SELECT text, tickets FROM decision_queue WHERE kind = 'rule_fired' ORDER BY id").all();
  assert.equal(logged.length, 2, 'a second change within a day is not dropped as a duplicate');
  assert.deepEqual(logged.map((row) => row['tickets']), ['', '']);
  assert.deepEqual(filed, [], 'no ticket is opened or commented on');
  assert.match(String(logged[0]?.['text']), /2 files changed on main, including instructions agents load at startup\.[^]*https:\/\/github\.com\/keving3ng\/overpour\/compare\/checked0\.\.\.head1111/);
  assert.equal(h.events().filter((event) => event.payload['stage'] === 'docs_gap').length, 2);
  assert.equal(new Set(notices.map((notice) => notice.ref)).size, 2);
});

test('BULLPEN-623: Leon still hears of an outside change when its log entry fails or the check could not read it', async () => {
  const sent: Notice[] = [];
  const failing = gapHarness(() => ['AGENTS.md'], { workbenchProject: 'agentconfig', notify: async () => { throw new Error('log is down'); } });
  const unreadable = gapHarness(() => { throw new Error('git broke'); }, { workbenchProject: 'agentconfig', notify: async (notice) => { sent.push(notice); } });
  for (const [h, expected] of [[failing, /main changed AGENTS\.md/], [unreadable, /could not check what changed/]] as const) {
    writeDocsCheckBase(h.db, 'overpour', new Map([['refs/heads/main', 'checked0']]), new Date());
    assert.match((await h.sup.checkDocsGaps())[0] ?? '', expected);
  }
  assert.ok(failing.events().some((event) => event.kind === 'error' && event.payload['stage'] === 'docs_gap_notice'));
  assert.deepEqual(sent, []);
});

test('protected docs project (kegclaude): any change on main is blocked for Kevin\'s review, naming the paths', async () => {
  const h = docsHarness(['workspace-router.md'], { workbenchProject: 'agentconfig' });
  await dispatchAndWait(h, false);
  const write = JSON.stringify(finalTicketWrite(h));
  assert.match(write, /"status":"blocked"/);
  assert.match(write, /protected docs project overpour: main changed workspace-router\.md \(base0000\.\.head1111\); Kevin must review/);
  const warn = h.events().find((event) => event.kind === 'warn' && event.payload['stage'] === 'docs_review');
  assert.deepEqual(warn?.payload['paths'], ['workspace-router.md']);
});

test('protected docs project with nothing changed on main stays done', async () => {
  let listings = 0;
  const h = makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    overpourWorkbenchProject: 'agentconfig',
    claimProjectId: 'agentconfig',
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') { listings += 1; return { code: 0, stdout: `${DOCS_BASE}\trefs/heads/main\n` }; }
      return undefined;
    },
  });
  await dispatchAndWait(h, false);
  assert.equal(listings, 2);
  assert.match(JSON.stringify(finalTicketWrite(h)), /"status":"done"/);
});

test('docs project: a lost claim is never turned into a block, and is not checked (the base stays for the gap check)', async () => {
  let listings = 0;
  const h = makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    delayMs: 10_000,
    heartbeatError: 409,
    heartbeatMs: 20,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') { listings += 1; return { code: 0, stdout: `${listings === 1 ? DOCS_BASE : DOCS_HEAD}\trefs/heads/main\n` }; }
      if (args.includes('log')) return { code: 0, stdout: rawDiff(['src/app.py']) };
      return undefined;
    },
  });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['outcome'], 'lost_claim');
  assert.deepEqual(writes(h.wbCalls), []);
  assert.equal(listings, 1, 'only the run-start listing');
  assert.equal(readDocsCheckBase(h.db, 'overpour'), undefined);
});

test('code projects run no docs-only check', async () => {
  const h = makeHarness({ overpourDeploy: { kind: 'none' }, fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(h);
  assert.equal(h.gitCalls.some((call) => call.args.includes('--raw') || call.args[0] === 'ls-remote'), false);
  assert.match(JSON.stringify(finalTicketWrite(h)), /"status":"done"/);
});

test('docs project: the check also runs when the run ends without a result (failed attempts)', async () => {
  let listings = 0;
  const h = makeHarness({
    overpourDeploy: { kind: 'none' },
    overpourKind: 'docs',
    fixture: 'stream-ok.jsonl',
    exit: 1,
    gitResult: (args) => {
      if (args[0] === 'ls-remote') {
        listings += 1;
        return { code: 0, stdout: listings === 1 ? `${DOCS_BASE}\trefs/heads/main\n` : `${DOCS_HEAD}\trefs/heads/main\n` };
      }
      if (args.includes('log')) return { code: 0, stdout: rawDiff(['src/app.py']) };
      return undefined;
    },
  });
  await dispatchAndWait(h);
  assert.match(JSON.stringify(finalTicketWrite(h)), /not documentation during the run \(src\/app\.py\)/);
});

test('PR mode: an open PR blocks the ticket on the PR (BULLPEN-163: never review); merge later finishes it done', async () => {
  const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })] });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  const open = patches(h)[0] ?? {};
  assert.equal(open['reason'], `PR ${PR_URL} is open and not merged yet`);
  assert.deepEqual(open['blocker'], { cause: 'dependency', reason: `PR ${PR_URL} is open and not merged yet`, resolution: { owner: 'agent', action: 'Bullpen finishes the ticket when the PR merges, or reopens it if the PR closes unmerged or fails checks', url: PR_URL } });
  const comment = h.wbCalls.find((c) => c.method === 'comment');
  assert.ok(String(comment?.args[1]).includes(PR_URL));
  assert.equal(h.runRow(runId)?.['status'], 'review');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1);
  assert.ok(!h.events().some((e) => e.kind === 'done'), 'not done before the PR merges');

  await h.sup.recheckPullRequests();
  const last = patches(h).at(-1);
  assert.equal(last?.['status'], 'done');
  assert.ok(String(last?.['result']).includes(PR_URL));
  assert.ok(String(last?.['result']).includes('a'.repeat(40)));
  assert.equal(typeof last?.['retroactive_reason'], 'string');
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
  assert.equal(h.events().filter((e) => e.kind === 'done').length, 1);
});

test('PR mode: a PR closed unmerged is reported blocked like a failed run', async () => {
  const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed' })] });
  await dispatchAndWait(h);
  await h.sup.recheckPullRequests();
  const last = patches(h).at(-1);
  assert.equal(last?.['status'], 'blocked');
  assert.match(String((last?.['blocker'] as Record<string, unknown>)['reason']), /closed without being merged/);
  assert.ok(h.events().some((e) => e.kind === 'blocked'));
});

test('PR mode: failing checks block the ticket', async () => {
  const h = prHarness({ pullChecks: { failed: ['keg-config Test'] } });
  await dispatchAndWait(h);
  const last = patches(h).at(-1);
  assert.equal(last?.['status'], 'blocked');
  assert.match(String((last?.['blocker'] as Record<string, unknown>)['reason']), /failed its checks: keg-config Test/);
});

test('PR mode: a PR from another branch or a fork, into another branch or repo, or a URL of another repo is blocked (BULLPEN-755)', async () => {
  const merged: Partial<PullView> = { state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) };
  const cases: [Partial<FakeOptions>, RegExp][] = [
    [{ pullViews: [pullView({ headRef: 'main' })] }, /not bullpen\/POUR-7/],
    [{ pullViews: [pullView({ ...merged, headRepo: 'evil/overpour' })] }, /is from evil\/overpour:bullpen\/POUR-7, not /],
    [{ pullViews: [pullView({ ...merged, headRepo: undefined })] }, /is from an unknown repository:bullpen\/POUR-7, not /],
    [{ pullViews: [pullView({ ...merged, baseRef: 'develop' })] }, /targets develop, not main/],
    [{ pullViews: [pullView({ ...merged, baseRepo: 'evil/overpour' })] }, /targets main, not main/],
    [{ result: { ...PR_DONE_RESULT, evidence: { ...PR_DONE_RESULT.evidence, url: 'https://github.com/evil/overpour/pull/1' } } }, /names no pull request/],
  ];
  for (const [options, reason] of cases) {
    const h = prHarness(options);
    await dispatchAndWait(h);
    const last = patches(h).at(-1);
    assert.equal(last?.['status'], 'blocked', String(reason));
    assert.match(String((last?.['blocker'] as Record<string, unknown>)['reason']), reason);
  }
});

test('PR mode: GitHub not answering still moves the ticket to review and keeps watching', async () => {
  const h = prHarness({ pullViews: [new Error('GitHub HTTP 502'), new Error('GitHub HTTP 502'), pullView({ state: 'closed', merged: true, mergeCommitSha: 'b'.repeat(40) })] });
  await dispatchAndWait(h);
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  await h.sup.recheckPullRequests();
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  await h.sup.recheckPullRequests();
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('PR mode: a ticket that no longer waits on its PR is not overwritten when the PR is decided', async () => {
  for (const moved of [{ status: 'needs_spec', blocker: undefined }, { status: 'blocked', blocker: { cause: 'user_input', reason: 'Kevin blocked it' } }]) {
    const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed' })] });
    await dispatchAndWait(h);
    h.ticketStates.set(TICKET_ID, moved);
    await h.sup.recheckPullRequests();
    assert.deepEqual(patches(h).map((p) => p['status']), ['blocked'], moved.status);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0, moved.status);
  }
});

test('BULLPEN-163: a legacy PR ticket still in review is finished from there; a block names why it left review', async () => {
  const cases: Array<[Partial<PullView>, string]> = [[{ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) }, 'done'], [{ state: 'closed' }, 'blocked']];
  for (const [decided, status] of cases) {
    const h = prHarness({ pullViews: [pullView(), pullView(decided)] });
    await dispatchAndWait(h);
    h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined });
    await h.sup.recheckPullRequests();
    const last = patches(h).at(-1) ?? {};
    assert.equal(last['status'], status);
    if (status === 'blocked') assert.equal(last['reason'], `pull request ${PR_URL} was not merged`);
    const ending = status === 'done' ? 'was merged' : 'was not merged, and an agent looks at why';
    assert.deepEqual(last['off_kevin_list'], { withdrawn: `Pull request ${PR_URL} ${ending}.` }, `BULLPEN-711: ${status} says why it left review`);
  }
});

test('BULLPEN-711: a decided PR leaves a review that asks Kevin something on his list, and finishes the ticket once he answered', async () => {
  for (const [decided, status] of [[{ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) }, 'done'], [{ state: 'closed' }, 'blocked']] as const) {
    const h = prHarness({ pullViews: [pullView(), pullView(decided), pullView(decided)] });
    await dispatchAndWait(h);
    h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined, asksForReview: true });
    await h.sup.recheckPullRequests();
    assert.equal(patches(h).length, 1, `${status}: only the park was written`);
    h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined });
    await h.sup.recheckPullRequests();
    assert.equal(patches(h).at(-1)?.['status'], status);
  }
});

test('BULLPEN-163: Workbench refusing (403) a legacy review ticket ends the watch with one notice instead of retrying', async () => {
  const notices: Notice[] = [];
  const updateErrors: number[] = [];
  const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })], updateErrors, notify: async (notice) => { notices.push(notice); } });
  const runId = await dispatchAndWait(h);
  h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined });
  updateErrors.push(403);
  for (let beat = 0; beat < 3; beat += 1) await h.sup.recheckPullRequests();
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
  assert.equal(h.runRow(runId)?.['status'], 'review_refused');
  assert.equal(patches(h).length, 2, 'one refused write, then no retry');
  assert.deepEqual(notices.map((notice) => notice.kind), ['job_report']);
  assert.match(notices[0]?.text ?? '', /Workbench will not let Bullpen move it out of review/);
  assert.deepEqual([notices[0]?.message, notices[0]?.ref, notices[0]?.tickets], ['pr.review_refused', `pr-review-refused:${runId}`, [{ id: TICKET_ID }]], 'BULLPEN-273: the ref that dedupes it');
});

test('BULLPEN-273: a refused-review notice that cannot be sent is recorded after the watch has ended, and shows no secret', async () => {
  const secret = SECRETS['github-token'] ?? '';
  const updateErrors: number[] = [];
  const statusAtNotice: unknown[] = [];
  const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })], updateErrors, notify: async () => {
    statusAtNotice.push(h.db.prepare('SELECT status FROM runs').get()?.['status']);
    throw new Error(`telegram down ${secret}`);
  } });
  const runId = await dispatchAndWait(h);
  h.ticketStates.set(TICKET_ID, { status: 'review', blocker: undefined });
  updateErrors.push(403);
  await h.sup.recheckPullRequests();
  assert.deepEqual(statusAtNotice, ['review_refused']);
  assert.deepEqual(h.events().filter((event) => event.kind === 'error').map((event) => event.payload['stage']), ['pr_check', 'pr_review_notice']);
  assert.deepEqual(h.events().at(-1)?.payload, { runId, stage: 'pr_review_notice', message: 'telegram down [redacted]' });
});
