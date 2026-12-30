import { test } from 'node:test';
import { ticketFingerprint } from '../triage/approval.js';
import assert from 'node:assert/strict';
import { clearLiveOverride, writeLiveOverride } from '../store/live-overrides.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { AgentRunReport } from '../clients/workbench.js';
import type { CoordUser, GitIdentity } from '../config.js';
import type { Notice } from '../messaging/notifier.js';
import { overviewView } from '../web/overview.js';
import type { LiveCheckOutcome } from './live-check.js';
import { Supervisor } from './supervisor.js';
import type { SupervisorDeps } from './supervisor.js';
import type { CoordExec } from './coord-exec.js';
import { readRunFact } from './run-facts.js';
import { GITHUB_CREDENTIAL_HELPER } from './env.js';
import { TICKET_ID, QUEUE_DISPATCH, CEILING_OF_THREE, CLAIM_TOKEN, SECRETS, DONE_RESULT, KILL_COMMAND, asCommand, kills, removedAsCoord, makeHarness, KEG_CLI_TOKEN, BRANCH_TOKEN, dispatchAndWait, writes, COORD_USER, waitFor, MINT_PATH, PROTECTED_RUN, PR_URL, pullView, MAIN_BEFORE, mainListing, prHarness, patches, DENIED, GUARDED_USER, CHECKED, deniedOptions, deniedHarness, lastBlocker, dispatchRunning, PROPOSAL } from './supervisor-harness.test.js';
import type { FakeOptions, Harness } from './supervisor-harness.test.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';

const MAIN_AFTER = '2'.repeat(40);
const USAGE = { band: 'daytime' as const, windows: [], pausedUntil: undefined, pauseReason: undefined, lastDecision: undefined, telemetry: { state: 'normal' as const, detail: '' } };

test('PR mode: the coordinator prompt pushes only bullpen/<id>, opens a PR and never pushes main', async () => {
  const h = prHarness();
  await dispatchAndWait(h);
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /git push --force-with-lease origin HEAD:refs\/heads\/bullpen\/POUR-7/);
  assert.match(prompt, /gh pr create --repo keving3ng\/overpour --base main --head bullpen\/POUR-7/);
  assert.match(prompt, /Never run `gh pr merge` and never turn on auto-merge/);
  assert.ok(!prompt.includes('--auto'), 'BULLPEN-618: PR mode must not ask for auto-merge');
  assert.ok(!prompt.includes('HEAD:main'), 'PR-mode prompt must never push main');
  assert.ok(!prompt.includes('Do not open pull requests'));
});

test('push mode is unchanged: the prompt pushes main, done closes the ticket, no PR is read', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, pullViews: [pullView()] });
  await dispatchAndWait(h);
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /git push origin HEAD:main/);
  assert.ok(!prompt.includes('gh pr'));
  assert.deepEqual(patches(h).map((p) => p['status']), ['done']);
  assert.equal(h.pullReads.length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
});

test('github_token_secret: the project uses only its own token; other projects never receive it', async () => {
  const infraValue = SECRETS['github-token-infra'] ?? '';
  const defaultValue = SECRETS['github-token'] ?? '';
  const h = prHarness({ overpourGithubTokenSecret: 'github-token-infra' });
  await dispatchAndWait(h);
  const spawned = h.spawns[0];
  assert.ok(spawned);
  assert.equal(spawned.env['GITHUB_TOKEN'], infraValue);
  assert.ok(!JSON.stringify(spawned).includes(defaultValue), 'the default github-token reached the infra coordinator');
  assert.equal(h.secretReads.get('github-token'), undefined, 'the default github-token was read for the infra project');
  for (const call of h.gitCalls) if (call.env?.['GITHUB_TOKEN'] !== undefined) assert.equal(call.env['GITHUB_TOKEN'], infraValue);
  assert.ok(h.pullReads.length > 0 && h.pullReads.every((read) => read.token === infraValue));

  const guard = await h.sup.dispatch({ project: 'second', ticket: 'POUR-8', directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(guard.ok, true);
  await h.sup.whenIdle(guard.runId ?? '');
  const other = h.spawns[1];
  assert.ok(other);
  assert.equal(other.env['GITHUB_TOKEN'], defaultValue);
  assert.ok(!JSON.stringify(other).includes(infraValue), 'the infra token reached another project');
  const secondGit = h.gitCalls.filter((call) => call.cwd.includes('second') || call.args.some((arg) => arg.includes('second')));
  assert.ok(secondGit.length > 0);
  for (const call of secondGit) assert.ok(!JSON.stringify(call.env ?? {}).includes(infraValue), 'the infra token reached git for another project');
});

test('PR mode: main moved by a commit not merged from a pull request blocks the run, whatever the coordinator said', async () => {
  const h = prHarness({ gitResult: mainListing([MAIN_BEFORE, MAIN_AFTER]), directMainCommits: [MAIN_AFTER] });
  await dispatchAndWait(h);
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  assert.match(String((patches(h)[0]?.['blocker'] as Record<string, unknown>)['reason']), /not merged from a pull request: 2{40}/);
  assert.ok(h.events().some((e) => e.kind === 'warn' && e.payload['stage'] === 'pr_main_pushed'));
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
});

test('PR mode: main moved only by merged pull requests (other PRs merging) does not block; unverifiable movement does', async () => {
  const merged = prHarness({ gitResult: mainListing([MAIN_BEFORE, MAIN_AFTER]), directMainCommits: [] });
  await dispatchAndWait(merged);
  assert.deepEqual(patches(merged).map((p) => p['status']), ['blocked']);
  const unknown = prHarness({ gitResult: mainListing([MAIN_BEFORE, MAIN_AFTER]), directMainCommits: new Error('GitHub HTTP 502') });
  await dispatchAndWait(unknown);
  assert.deepEqual(patches(unknown).map((p) => p['status']), ['blocked']);
  assert.match(String((patches(unknown)[0]?.['blocker'] as Record<string, unknown>)['reason']), /could not check/);
});

test('PR mode: a blocked coordinator result is still checked for a push to main', async () => {
  const h = prHarness({ gitResult: mainListing([MAIN_BEFORE, MAIN_AFTER]), directMainCommits: [MAIN_AFTER], result: { status: 'blocked', summary: 'x', evidence: {}, blocker_reason: 'tests fail' } });
  await dispatchAndWait(h);
  assert.match(String((patches(h)[0]?.['blocker'] as Record<string, unknown>)['reason']), /not merged from a pull request/);
});

test('BULLPEN-618: an open PR without auto-merge is waited on, never blocked for it, and finishes once someone merges it', async () => {
  const h = prHarness({ pullViews: [new Error('GitHub HTTP 502'), pullView(), pullView({ state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })] });
  await dispatchAndWait(h);
  await h.sup.recheckPullRequests();
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1);
  await h.sup.recheckPullRequests();
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('PR mode: a Workbench failure when the PR is decided keeps the watch and retries', async () => {
  const updateErrors: number[] = [];
  const h = prHarness({ pullViews: [pullView(), pullView({ state: 'closed' })], updateErrors });
  const runId = await dispatchAndWait(h);
  updateErrors.push(500, 500, 500);
  await h.sup.recheckPullRequests();
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1);
  assert.equal(h.runRow(runId)?.['status'], 'review');
  await h.sup.recheckPullRequests();
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 0);
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
});

test('denied paths: a diff touching a denied path is not pushed; the ticket is blocked for Kevin naming the paths and the commit is kept locally', async () => {
  const h = deniedHarness({
    guardedOutcome: { kind: 'denied', commit: CHECKED, base: MAIN_BEFORE, paths: ['README.md', '.github/workflows/ci.yml', 'services/vaultctl/x.hcl'], matches: ['.github/workflows/ci.yml', 'services/vaultctl/x.hcl'] },
  });
  const runId = await dispatchAndWait(h);
  assert.equal(h.guardedInputs.length, 1);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  const blocker = lastBlocker(h);
  assert.equal(blocker['cause'], 'user_input');
  assert.match(String(blocker['reason']), /\.github\/workflows\/ci\.yml, services\/vaultctl\/x\.hcl/);
  assert.match(String(blocker['reason']), /did not push it/);
  assert.match(String(blocker['reason']), /bullpen-held\/POUR-7/);
  assert.ok(h.guardedGitCalls.some((c) => c.args.join(' ') === `branch --force bullpen-held/${TICKET_ID} ${CHECKED}`), 'the commit is kept as a local branch');
  assert.ok(![...h.gitCalls, ...h.guardedGitCalls].some((c) => c.args.includes('push')), 'no git push anywhere');
  assert.ok(!h.events().some((e) => e.kind === 'done'));
  assert.ok(h.events().some((e) => e.kind === 'warn' && e.payload['stage'] === 'denied_paths'));
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
});

test('BULLPEN-225: the block reason names the held bundle only when it was written', async () => {
  for (const writesHeldBundle of [true, false]) {
    const h = deniedHarness({ writesHeldBundle, guardedOutcome: { kind: 'failed', message: 'git push failed', commit: CHECKED } });
    await dispatchAndWait(h);
    const reason = String(lastBlocker(h)['reason']);
    assert.match(reason, /bullpen-held\/POUR-7/);
    assert.equal(reason.includes("Bullpen's own bundle"), writesHeldBundle, reason);
  }
});

test('denied paths: the coordinator gets no GitHub credential and a prompt that never pushes', async () => {
  const h = deniedHarness();
  await dispatchAndWait(h);
  const env = h.spawns[0]?.env ?? {};
  for (const key of ['GITHUB_TOKEN', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_VALUE_1']) assert.equal(env[key], undefined, key);
  assert.ok(!Object.values(env).some((value) => value.includes(SECRETS['github-token'] ?? '-')), 'no GitHub token in the coordinator env');
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.ok(!prompt.includes('git push'), 'the prompt never tells the coordinator to push');
  assert.match(prompt, /`services\/vaultctl\/\*\*`, `\.github\/\*\*`, `CLAUDE\.md`/);
  assert.match(prompt, /Bullpen, not you, pushes/);
});

test('denied paths: a diff without denied paths is pushed by Bullpen to main and the ticket is done with the checked commit', async () => {
  const h = deniedHarness();
  const runId = await dispatchAndWait(h);
  const input = h.guardedInputs[0];
  assert.equal(input?.targetRef, 'refs/heads/main');
  assert.deepEqual(input?.deniedPatterns, DENIED);
  assert.equal(input?.repoUrl, 'https://github.com/keving3ng/overpour.git');
  assert.equal(input?.authEnv['GITHUB_TOKEN'], SECRETS['github-token'], 'Bullpen pushes with the project token');
  assert.equal(input?.authEnv['GIT_CONFIG_KEY_0'], 'credential.helper');
  assert.equal(input?.authEnv['GIT_CONFIG_VALUE_0'], '', 'repo-planted credential helpers are reset first');
  assert.equal(input?.authEnv['GIT_CONFIG_VALUE_1'], GITHUB_CREDENTIAL_HELPER);
  assert.ok(input?.worktreeDir.endsWith(`${sep}overpour`));
  const last = patches(h).at(-1);
  assert.equal(last?.['status'], 'done');
  assert.ok(String(last?.['result']).includes(CHECKED));
  assert.ok(String(last?.['result']).includes('pushed to main by Bullpen'));
  assert.equal(h.runRow(runId)?.['status'], 'done');
});

test('denied paths: a push Bullpen could not make blocks the ticket and keeps the commit', async () => {
  const h = deniedHarness({ guardedOutcome: { kind: 'failed', message: 'git push to refs/heads/main failed (exit 1): rejected', commit: CHECKED } });
  await dispatchAndWait(h);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.match(String(lastBlocker(h)['reason']), /did not push the run's work \(git push to refs\/heads\/main failed/);
  assert.ok(h.guardedGitCalls.some((c) => c.args.join(' ') === `branch --force bullpen-held/${TICKET_ID} ${CHECKED}`));
});

test('denied paths: a blocked run is never pushed', async () => {
  const h = deniedHarness({ result: { status: 'blocked', summary: 'stuck', evidence: {}, blocker_reason: 'tests fail' } });
  await dispatchAndWait(h);
  assert.equal(h.guardedInputs.length, 0);
  assert.match(String(lastBlocker(h)['reason']), /tests fail/);
});

test('denied paths in PR mode: Bullpen pushes the ticket branch, opens the PR, and the run goes to review', async () => {
  const h = deniedHarness({
    overpourDelivery: 'pr', overpourDeploy: { kind: 'none' }, overpourGithubTokenSecret: 'github-token-infra',
    gitResult: mainListing([MAIN_BEFORE]), pullViews: [pullView({ headSha: CHECKED })],
  });
  await dispatchAndWait(h);
  assert.equal(h.guardedInputs[0]?.targetRef, `refs/heads/bullpen/${TICKET_ID}`);
  assert.equal(h.guardedInputs[0]?.authEnv['GITHUB_TOKEN'], SECRETS['github-token-infra']);
  assert.equal(h.openCalls[0]?.head, `bullpen/${TICKET_ID}`);
  assert.equal(h.openCalls[0]?.token, SECRETS['github-token-infra']);
  assert.match(h.openCalls[0]?.title ?? '', /^POUR-7: /);
  assert.deepEqual(patches(h).map((p) => p['status']), ['blocked']);
  assert.ok(String(h.wbCalls.find((c) => c.method === 'comment')?.args[1]).includes(PR_URL));
});

test('denied paths in PR mode: a PR Bullpen cannot open blocks the ticket naming the pushed branch', async () => {
  const h = deniedHarness({
    overpourDelivery: 'pr', overpourDeploy: { kind: 'none' }, overpourGithubTokenSecret: 'github-token-infra',
    gitResult: mainListing([MAIN_BEFORE]), openedPull: new Error('GitHub HTTP 403 opening a pull request'),
  });
  await dispatchAndWait(h);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.match(String(lastBlocker(h)['reason']), /pushed bullpen\/POUR-7 .*could not open its pull request: GitHub HTTP 403/);
});

test('BULLPEN-619: PR mode tells the coordinator a revert goes on revert/<id> as a pull request, and that pull request is watched and finishes the ticket', async () => {
  const head = { headRef: `revert/${TICKET_ID}` };
  const h = prHarness({ pullViews: [pullView(head), pullView({ ...head, state: 'closed', merged: true, mergeCommitSha: 'a'.repeat(40) })] });
  await dispatchAndWait(h);
  const prompt = h.spawns[0]?.args[1] ?? '';
  assert.match(prompt, /A revert of commits already on main goes through a pull request too, never a push to main: .*revert\/POUR-7/);
  assert.ok(!prompt.includes('HEAD:main'));
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1);
  await h.sup.recheckPullRequests();
  assert.equal(patches(h).at(-1)?.['status'], 'done');
});

test('BULLPEN-619: denied paths in PR mode, Bullpen pushes a run of reverts to revert/<id> and opens its pull request, never main', async () => {
  const cases: [string, string][] = [
    ['Revert "POUR-3: timer"\nRevert "POUR-4: chime"\n', `revert/${TICKET_ID}`],
    ['Revert "POUR-3: timer"\nPOUR-7: new timer\n', `bullpen/${TICKET_ID}`],
  ];
  for (const [subjects, branch] of cases) {
    const listing = mainListing([MAIN_BEFORE]);
    const h = deniedHarness({
      overpourDelivery: 'pr', overpourDeploy: { kind: 'none' }, overpourGithubTokenSecret: 'github-token-infra',
      gitResult: (args) => (args.includes('--format=%s') ? { code: 0, stdout: subjects } : listing(args)),
      pullViews: [pullView({ headRef: branch, headSha: CHECKED })],
    });
    await dispatchAndWait(h);
    assert.equal(h.guardedInputs[0]?.targetRef, `refs/heads/${branch}`, subjects);
    assert.equal(h.openCalls[0]?.head, branch, subjects);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pr_watches').get()?.['n'], 1, subjects);
  }
});

test('projects without denied_paths are unchanged: the coordinator pushes with its token and Bullpen never runs the check', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  await dispatchAndWait(h);
  assert.equal(h.guardedInputs.length, 0);
  assert.equal(h.openCalls.length, 0);
  assert.equal(h.spawns[0]?.env['GITHUB_TOKEN'], SECRETS['github-token']);
  assert.match(h.spawns[0]?.args[1] ?? '', /git push origin HEAD:main/);
  assert.ok(!h.gitCalls.some((c) => c.args.includes('bullpen-held/POUR-7')));
  assert.deepEqual(patches(h).map((p) => p['status']), ['done']);
  assert.ok(String(patches(h).at(-1)?.['result']).includes('abc123'));
});

const LATE_LOSS_PICTURES = { result: { ...DONE_RESULT, pictures: [{ path: 'a.png', caption: 'After' }] }, worktreeFiles: { 'a.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) } };

test('BULLPEN-555: a lease lost after the coordinator ends stops the next push or upload and writes nothing to the ticket', async () => {
  const cases: Array<[string, FakeOptions]> = [
    ['guarded push', deniedOptions()],
    ['proposal filing', { fixture: 'stream-ok.jsonl', result: { ...DONE_RESULT, proposal: PROPOSAL } }],
    ['result pictures', { fixture: 'stream-ok.jsonl', ...LATE_LOSS_PICTURES }],
  ];
  for (const [name, options] of cases) {
    options.delayMs = 100;
    const h = makeHarness(options);
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    await waitFor(() => h.spawns.length === 1);
    options.heartbeatError = 409;
    await h.sup.whenIdle(guard.runId ?? '');
    assert.equal(h.runRow(guard.runId ?? '')?.['status'], 'lost_claim', name);
    assert.deepEqual([h.guardedInputs.length, h.proposalCalls.length, h.artifactUploads.length], [0, 0, 0], name);
    assert.deepEqual(writes(h.wbCalls), [], name);
  }
});

test('BULLPEN-555: a claim Workbench cannot confirm is not pushed; the ticket is blocked and not treated as lost', async () => {
  const options = deniedOptions({ delayMs: 100 });
  const h = makeHarness(options);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await waitFor(() => h.spawns.length === 1);
  options.heartbeatError = 503;
  await h.sup.whenIdle(guard.runId ?? '');
  assert.equal(h.guardedInputs.length, 0);
  assert.equal(h.runRow(guard.runId ?? '')?.['status'], 'blocked');
  assert.match(String(lastBlocker(h)['reason']), /did not confirm .* pushed nothing; the run's work is in its worktree/);
});

test('BULLPEN-555: a claim not confirmed after the guarded push opens no pull request', async () => {
  for (const [heartbeatError, status] of [[409, 'lost_claim'], [503, 'blocked']] as const) {
    const options = deniedOptions({ overpourDelivery: 'pr', overpourDeploy: { kind: 'none' }, gitResult: mainListing([MAIN_BEFORE]) });
    options.onGuardedPush = () => { options.heartbeatError = heartbeatError; };
    const h = makeHarness(options);
    const runId = await dispatchAndWait(h);
    assert.equal(h.runRow(runId)?.['status'], status, status);
    assert.equal(h.openCalls.length, 0, status);
    assert.equal(writes(h.wbCalls).length > 0, status === 'blocked', status);
  }
});

test('denied paths: no other run starts beside a denied_paths run (exclusive, defence in depth beside its own Unix user)', async () => {
  const h = deniedHarness({ delayMs: 300, runLimits: CEILING_OF_THREE });
  const first = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(first.ok, true);
  const other = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(other, { ok: false, reason: 'guarded_run_exclusive' });
  await h.sup.whenIdle(first.runId ?? '');
  assert.equal(h.spawns.length, 1);
  assert.ok(h.events().some((e) => e.kind === 'refused' && e.payload['reason'] === 'guarded_run_exclusive'));
});

test('denied paths: a denied_paths run does not start while another run is active', async () => {
  const h = deniedHarness({ delayMs: 300, runLimits: CEILING_OF_THREE });
  const other = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(other.ok, true);
  const guarded = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guarded, { ok: false, reason: 'guarded_run_exclusive' });
  await h.sup.whenIdle(other.runId ?? '');
  assert.equal(h.guardedInputs.length, 0);
});

test('denied paths: every coordinator process is killed before the run prepares its worktree', async () => {
  const seen: number[] = [];
  const holder: { h?: Harness } = {};
  const h = deniedHarness({ coordUser: { uid: 1001, gid: 1001 }, onGit: async () => { if (holder.h !== undefined) seen.push(kills(holder.h.execCalls)); } });
  holder.h = h;
  await dispatchAndWait(h);
  assert.ok((seen[0] ?? 0) >= 1, 'a kill-all ran before the first git call');
});

test('projects without denied_paths: no kill-all before setup (unchanged)', async () => {
  const seen: number[] = [];
  const holder: { h?: Harness } = {};
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, coordUser: { uid: 1001, gid: 1001 }, onGit: async () => { if (holder.h !== undefined) seen.push(kills(holder.h.execCalls)); } });
  holder.h = h;
  await dispatchAndWait(h);
  assert.equal(seen[0], 0);
});

test('denied paths: a failed kill-all before setup blocks the run before any coordinator or git runs', async () => {
  const h = deniedHarness({ coordUser: { uid: 1001, gid: 1001 }, killResult: { code: 2, stdout: '', stderr: 'pkill: boom' } });
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 0);
  assert.equal(h.guardedInputs.length, 0);
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.match(String(lastBlocker(h)['reason']), /could not stop every coordinator process/);
});

function ownership(h: Harness, path: string): { owner: CoordUser | undefined; mode: number | undefined } {
  const chown = h.fsCalls.filter((c) => c.op === 'chown' && c.path === path).at(-1);
  const modeCall = h.fsCalls.filter((c) => (c.op === 'chmod' || c.op === 'mkdir' || c.op === 'mkdirNew') && c.path === path).at(-1);
  return { owner: chown === undefined ? undefined : { uid: chown.uid ?? -1, gid: chown.gid ?? -1 }, mode: modeCall?.mode };
}

function assertPrivateTo(h: Harness, path: string, user: CoordUser, what: string): void {
  const { owner, mode } = ownership(h, path);
  assert.deepEqual(owner, user, `${what} owner`);
  assert.equal(mode, 0o700, `${what} mode`);
}

test('guarded run: spawns as the guarded uid/gid; its clone, run dir and memory are its own, private to it', async () => {
  const h = deniedHarness();
  const runId = await dispatchAndWait(h);
  const spawn = h.spawns[0];
  assert.deepEqual(spawn?.user, GUARDED_USER, 'the coordinator runs as the guarded user');
  const runDir = join(h.dataDir, 'run', runId);
  assertPrivateTo(h, runDir, GUARDED_USER, 'run dir');
  assertPrivateTo(h, join(runDir, 'home'), GUARDED_USER, 'run HOME');
  const guardedRepos = join(h.dataDir, 'guarded-repos');
  assertPrivateTo(h, guardedRepos, GUARDED_USER, 'guarded repos dir');
  assert.equal(spawn?.cwd, join(guardedRepos, `overpour--${TICKET_ID}`, 'overpour'), 'its worktree is under guarded-repos');
  assert.equal(spawn?.env['BULLPEN_MEMORY_PROJECT'], join(h.dataDir, 'memory', 'guarded-projects', 'overpour'));
  assert.equal(spawn?.env['BULLPEN_MEMORY_SHARED'], join(h.dataDir, 'memory', 'guarded-shared'));
  const clone = join(guardedRepos, 'overpour');
  assert.deepEqual(h.guardedGitCalls.slice(0, 6).map((c) => c.args.slice(0, c.args[0] === 'config' ? 3 : 2)), [
    ['init', '--quiet'], ['config', '--replace-all', 'remote.origin.url'], ['config', '--replace-all', 'remote.origin.fetch'], ['fetch', '--quiet'], ['worktree', 'prune'], ['worktree', 'add'],
  ]);
  assert.ok(h.guardedGitCalls.slice(1).every((c) => c.cwd === clone));
  assert.ok(h.guardedGitCalls[3]?.args.includes(join(runDir, 'main.bundle')));
  assert.ok(spawn !== undefined && join(runDir, 'main.bundle') in spawn.runDirFiles, 'the seed bundle is in the run dir');
  assert.deepEqual(ownership(h, join(runDir, 'main.bundle')).owner, GUARDED_USER);
  for (const call of h.guardedGitCalls) {
    assert.equal(call.env?.['GITHUB_TOKEN'], undefined, `token in guarded git ${call.args.join(' ')}`);
    assert.equal(call.env?.['GIT_CONFIG_COUNT'], undefined);
  }
  assert.equal(h.seedInputs.length, 1);
  assert.equal(h.seedInputs[0]?.checkParentDir, join(h.dataDir, 'guarded-push'));
  assert.equal(h.seedInputs[0]?.authEnv['GITHUB_TOKEN'], SECRETS['github-token']);
  assert.equal(h.seedInputs[0]?.authEnv['GIT_CONFIG_VALUE_0'], '');
  assert.ok(!h.gitCalls.some((c) => c.cwd.includes('jonas-config') || c.args.some((arg) => arg.includes('jonas-config'))), 'no tool cache git');
  assert.ok(!h.gitCalls.some((c) => c.cwd.startsWith(join(h.dataDir, 'repos'))), 'no coord git in the normal repos dir');
  assert.ok(!h.fsCalls.some((c) => c.op === 'chown' && c.uid === COORD_USER.uid), 'nothing chowned to coord');
  assert.ok(removedAsCoord(h.guardedExecCalls, runDir), 'run dir emptied as the guarded user');
  assert.ok(removedAsCoord(h.guardedExecCalls, join(guardedRepos, `overpour--${TICKET_ID}`)), 'work dir removed as the guarded user');
  assert.ok(!removedAsCoord(h.execCalls, runDir), 'coord never touches the guarded run dir');
  assert.ok(kills(h.guardedExecCalls) >= 2, 'guarded kill-all before setup and at the end');
});

test('BULLPEN-375: a project\'s own author signs its coordinator\'s commits and its worktree; without one the global identity does', async () => {
  const global = { name: 'Test Committer', email: 'committer@example.invalid' };
  const own = { name: 'Jem Author', email: 'jem@example.invalid' };
  const cases: Array<[string, (author: GitIdentity | undefined) => Harness, GitIdentity | undefined, GitIdentity]> = [
    ['normal run, own author', (author) => makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ...(author === undefined ? {} : { overpourAuthor: author }) }), own, own],
    ['normal run, no author', (author) => makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, ...(author === undefined ? {} : { overpourAuthor: author }) }), undefined, global],
    ['guarded run, own author', (author) => deniedHarness(author === undefined ? {} : { overpourAuthor: author }), own, own],
    ['guarded run, no author', (author) => deniedHarness(author === undefined ? {} : { overpourAuthor: author }), undefined, global],
  ];
  for (const [label, harness, author, expected] of cases) {
    const h = harness(author);
    await dispatchAndWait(h);
    const env = h.spawns[0]?.env ?? {};
    assert.deepEqual([env['GIT_AUTHOR_NAME'], env['GIT_AUTHOR_EMAIL'], env['GIT_COMMITTER_NAME'], env['GIT_COMMITTER_EMAIL']], [expected.name, expected.email, expected.name, expected.email], `${label}: coordinator env`);
    const projectWorktreeAdd = [...h.gitCalls, ...h.guardedGitCalls].find((c) => c.args[0] === 'worktree' && c.args[1] === 'add' && c.args[2] === '-B');
    assert.equal(projectWorktreeAdd?.env?.['GIT_AUTHOR_NAME'], expected.name, `${label}: project worktree identity`);
    assert.equal(projectWorktreeAdd?.env?.['GIT_COMMITTER_EMAIL'], expected.email, `${label}: project worktree identity`);
  }
});

test('guarded run: the reverse holds; a normal run never uses the guarded user, its dirs or its memory', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, coordUser: COORD_USER, guardedCoordUser: GUARDED_USER });
  const runId = await dispatchAndWait(h);
  const spawn = h.spawns[0];
  assert.deepEqual(spawn?.user, COORD_USER);
  const runDir = join(h.dataDir, 'run', runId);
  assertPrivateTo(h, runDir, COORD_USER, 'run dir');
  assertPrivateTo(h, join(h.dataDir, 'repos'), COORD_USER, 'repos dir');
  assert.equal(spawn?.cwd, join(h.dataDir, 'repos', `overpour--${TICKET_ID}`, 'overpour'));
  assert.equal(spawn?.env['BULLPEN_MEMORY_PROJECT'], join(h.dataDir, 'memory', 'projects', 'overpour'));
  assert.equal(spawn?.env['BULLPEN_MEMORY_SHARED'], join(h.dataDir, 'memory', 'shared'));
  assert.equal(h.guardedGitCalls.length, 0, 'no guarded git');
  assert.ok(h.seedInputs.every((input) => input.checkParentDir === join(h.dataDir, 'guarded-push')));
  assert.ok(!h.fsCalls.some((c) => c.op === 'chown' && c.uid === GUARDED_USER.uid), 'nothing chowned to the guarded user');
  assert.ok(!h.guardedExecCalls.some((args) => asCommand(args) !== KILL_COMMAND), 'the guarded user only ever runs its own kill-all');
});

test('guarded run: refused (fail closed) when the guarded uid/gid is not configured; nothing is claimed or spawned', async () => {
  const h = deniedHarness({ guardedCoordUser: undefined });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'guarded_user_missing' });
  assert.equal(h.spawns.length, 0);
  assert.ok(!h.wbCalls.some((c) => c.method === 'claim'));
  assert.equal(h.seedInputs.length, 0);
  const refused = h.events().find((e) => e.kind === 'refused' && e.payload['reason'] === 'guarded_user_missing');
  assert.match(String(refused?.payload['detail']), /BULLPEN_GUARDED_COORD_UID\/GID/);
});

test('guarded run: refused without isolation too, and projects without denied_paths still run without a guarded user', async () => {
  const h = deniedHarness({ coordUser: undefined, guardedCoordUser: undefined });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'guarded_user_missing' });
  const other = await h.sup.dispatch({ project: 'second', ticket: 'POUR-2', directiveId: 0, ...QUEUE_DISPATCH });
  assert.equal(other.ok, true);
  await h.sup.whenIdle(other.runId ?? '');
  assert.equal(h.spawns[0]?.user, undefined);
});

test('guarded run: a failed guarded kill-all before setup blocks the run before any git or coordinator runs', async () => {
  const h = deniedHarness();
  const guardedKill: CoordExec = async (args) => (asCommand(args) === KILL_COMMAND ? { code: 1, stdout: '', stderr: 'kill: boom' } : { code: 0, stdout: '', stderr: '' });
  const sup = new Supervisor({ ...(h.sup as unknown as { deps: SupervisorDeps }).deps, guardedExec: guardedKill });
  const guard = await sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await sup.whenIdle(guard.runId ?? '');
  assert.equal(h.spawns.length, 0);
  assert.equal(h.seedInputs.length, 0);
  assert.equal(h.guardedGitCalls.length, 0);
  assert.match(String(lastBlocker(h)['reason']), /could not stop every guarded coordinator process/);
});

test('BULLPEN-73: restartAttempt starts a fresh attempt in the same worktree, once, without using up an attempt', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', results: [undefined, DONE_RESULT], delayMs: [600_000, 0] });
  const runId = await dispatchRunning(h);
  assert.equal(h.sup.restartAttempt(runId, 'no output for 31 min'), true);
  assert.equal(h.sup.restartAttempt(runId, 'again'), false, 'one restart per run');
  assert.equal(h.sup.runActivity()[0]?.restarted, true);
  await h.sup.whenIdle(runId);
  assert.equal(h.spawns.length, 2);
  assert.equal(h.spawns[1]?.cwd, h.spawns[0]?.cwd, 'the same worktree');
  assert.ok(h.spawns[1]?.args.join(' ').includes('## Bullpen restarted this run'));
  assert.ok(h.spawns[1]?.args.join(' ').includes('Why: no output for 31 min'));
  assert.ok(!(h.spawns[0]?.args.join(' ').includes('Bullpen restarted') ?? true));
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.ok(h.events().some((event) => event.kind === 'warn' && event.payload['stage'] === 'healing_restart'));
  assert.equal(h.events().filter((event) => event.kind === 'error' && event.payload['attempt'] !== undefined).length, 0, 'the restart is not a failed attempt');
});

test('BULLPEN-73: endForHealing with requeue releases the claim (the ticket goes back to Ready)', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000 });
  const runId = await dispatchRunning(h);
  assert.equal(h.sup.endForHealing(runId, 'container memory stayed high', true), true);
  assert.equal(h.sup.endForHealing(runId, 'twice', true), false);
  await h.sup.whenIdle(runId);
  const release = h.wbCalls.find((call) => call.method === 'release');
  assert.ok(release);
  assert.equal(release.args[1], CLAIM_TOKEN);
  assert.match(String(release.args[2]), /self-check ended the run and returned the ticket to Ready: container memory stayed high/);
  assert.equal(release.args[3], undefined, 'no blocker: back to Ready');
  assert.equal(h.wbCalls.filter((call) => call.method === 'updateTicket').length, 0);
  assert.equal(h.runRow(runId)?.['status'], 'released');
  assert.equal(h.runRow(runId)?.['outcome'], 'requeued');
});

test('BULLPEN-73: endForHealing without requeue blocks the ticket with the cause', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000 });
  const runId = await dispatchRunning(h);
  assert.equal(h.sup.endForHealing(runId, 'stalled again after its one restart', false), true);
  await h.sup.whenIdle(runId);
  const update = h.wbCalls.find((call) => call.method === 'updateTicket');
  const patch = update?.args[2] as Record<string, unknown> | undefined;
  assert.equal(patch?.['status'], 'blocked');
  const blocker = patch?.['blocker'] as Record<string, unknown> | undefined;
  assert.equal(blocker?.['cause'], 'resource');
  assert.equal(blocker?.['reason'], "Bullpen's self-check stopped retrying: stalled again after its one restart");
  assert.equal(h.runRow(runId)?.['status'], 'blocked');
  assert.equal(h.runRow(runId)?.['outcome'], 'healing_blocked');
});

test('BULLPEN-73: a self-check hold refuses every dispatch before anything is read or claimed', async () => {
  let hold: string | undefined = 'memory: container memory at 97% of 6144 MiB';
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, dispatchHold: () => hold });
  const refused = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 0, autonomous: false });
  assert.deepEqual(refused, { ok: false, reason: 'healing_hold' });
  assert.equal(h.wbCalls.length, 0);
  assert.equal(h.spawns.length, 0);
  const event = h.events().find((candidate) => candidate.kind === 'refused');
  assert.equal(event?.payload['reason'], 'healing_hold');
  assert.equal(event?.payload['detail'], hold);
  hold = 'memory: container memory at 98% of 6144 MiB';
  await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, priority: 0, autonomous: false });
  assert.equal(h.events().filter((candidate) => candidate.kind === 'refused').length, 1);
  hold = undefined;
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1);
});

test('BULLPEN-191: while a release waits, automatic starts are refused with the reason recorded; Kevin\'s own start still goes', async () => {
  const hold = 'a Bullpen release of aaaaaaaaaaaa waits for the active runs to end';
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, releaseHold: () => hold });
  assert.deepEqual(await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true }), { ok: false, reason: 'release_waiting' });
  const event = h.events().find((candidate) => candidate.kind === 'refused');
  assert.deepEqual([event?.payload['reason'], event?.payload['detail'], h.spawns.length], ['release_waiting', hold, 0]);
  await dispatchAndWait(h, false);
  assert.equal(h.spawns.length, 1, "Kevin's own start is not held");
  const reads = [undefined, hold];
  const late = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, releaseHold: () => reads.shift() });
  assert.deepEqual(await late.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true }), { ok: false, reason: 'release_waiting' });
  assert.equal(late.spawns.length, 0);
});

test('BULLPEN-675: during the short-start window only a ticket of complexity 2 or less passes the release hold', async () => {
  const cases: Array<[number | undefined, boolean, string]> = [
    [2, true, 'started'],
    [3, true, 'release_waiting'],
    [undefined, true, 'release_waiting'],
    [1, false, 'release_waiting'],
  ];
  for (const [complexity, open, expected] of cases) {
    const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, releaseHold: () => 'a Bullpen release waits', releaseAdmitsShort: () => open, ticketFields: complexity === undefined ? {} : { complexity } });
    const started = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true });
    assert.equal(started.ok ? 'started' : started.reason, expected, `complexity ${String(complexity)}, window ${open ? 'open' : 'closed'}`);
    if (started.ok) await h.sup.whenIdle(started.runId ?? '');
  }
});

test('BULLPEN-426: a waiting release refuses queue, approved and self-start-rule starts, and the same start goes once the hold lifts; Kevin\'s "Start now" is not held', async () => {
  const approvedFingerprint = ticketFingerprint(await makeHarness(PROTECTED_RUN).sup['deps'].workbench('probe').getTicket(TICKET_ID));
  const cases: Array<[string, Partial<Parameters<Harness['sup']['dispatch']>[0]>, boolean]> = [
    ['Ready queue: a beat, a run end or a retry', {}, true],
    ['approved in keg-stamper', { approvedFingerprint }, true],
    ['self-start rule', { approvedFingerprint, selfStart: true }, true],
    ['triage question answered "Start now"', { approvedFingerprint, autonomous: false }, false],
  ];
  for (const [path, fields, held] of cases) {
    let hold: string | undefined = 'a Bullpen release of aaaaaaaaaaaa waits for the active runs to end';
    const project = fields.approvedFingerprint === undefined ? { fixture: 'stream-ok.jsonl', result: DONE_RESULT } : PROTECTED_RUN;
    const h = makeHarness({ ...project, releaseHold: () => hold });
    const request = { project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, ...fields };
    const during = await h.sup.dispatch(request);
    assert.equal(during.ok ? 'started' : during.reason, held ? 'release_waiting' : 'started', path);
    hold = undefined;
    const started = held ? await h.sup.dispatch(request) : during;
    assert.equal(started.ok, true, `${path}: starts without the hold`);
    await h.sup.whenIdle(started.ok ? (started.runId ?? '') : '');
  }
});

test('BULLPEN-429: a pause holds automatic starts and says so, Kevin\'s own start still goes, and resume lifts it; a pause set during a dispatch holds it too', async () => {
  const pause = { value: 1, setBy: 'kevin', setAt: new Date('2026-12-15T17:00:00Z') };
  const automatic = { project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH, autonomous: true };
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT });
  writeLiveOverride(h.db, 'starts_paused', pause);
  assert.deepEqual(await h.sup.dispatch(automatic), { ok: false, reason: 'starts_paused' });
  assert.equal(h.wbCalls.length, 0, 'nothing is claimed');
  assert.equal(h.events().find((event) => event.kind === 'refused')?.payload['reason'], 'starts_paused');
  await dispatchAndWait(h, false);
  assert.equal(h.spawns.length, 1, "Kevin's own start is not held");
  clearLiveOverride(h.db, 'starts_paused');
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 2, 'resume lifts the pause');

  const late = makeHarness({ ...MINT_PATH, duringMint: (db) => writeLiveOverride(db, 'starts_paused', pause) });
  const refused = await late.sup.dispatch(automatic);
  assert.deepEqual([refused.ok ? 'started' : refused.reason, late.spawns.length], ['starts_paused', 0]);
});

test('BULLPEN-289: a deploy blocked on Keg\'s open change request pauses the project\'s automatic starts with one notice; Kevin\'s own start still goes', async () => {
  const notices: Notice[] = [];
  const result = { status: 'blocked', summary: 's', evidence: {}, blocker_reason: 'deploy refused', deploy_failure: { code: 'configuration_change_required', request: 'INFRA-221' } };
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result, notify: async (notice) => { notices.push(notice); return 'sent'; } });
  await dispatchAndWait(h);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH }), { ok: false, reason: 'deploy_paused' });
  }
  await dispatchAndWait(h, false);
  assert.equal(h.spawns.length, 2, "only Kevin's own start ran while the request is open");
  assert.deepEqual(notices.map((notice) => [notice.kind, notice.topic, notice.text.includes('INFRA-221')]), [['exception', 'overpour', true]], 'one notice for the block, not one per ticket or refusal');
});

test('BULLPEN-760: a change request that could not be read refuses an automatic start and says so, without telling Kevin deploys are paused', async () => {
  const notices: Notice[] = [];
  const h = makeHarness({ fixture: 'stream-ok.jsonl', getTicketFails: true, notify: async (notice) => { notices.push(notice); return 'sent'; } });
  appendEvent(h.db, new Redactor(), { actor: 'bullpen', kind: 'blocked', project: 'overpour', payload: { configChangeRequest: 'INFRA-221' } });
  assert.deepEqual(await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH }), { ok: false, reason: 'deploy_paused' });
  assert.match(String(h.events().find((event) => event.kind === 'refused')?.payload['detail']), /could not read whether Keg change request INFRA-221/);
  assert.deepEqual([h.spawns.length, notices.length], [0, 0]);
});

test('BULLPEN-73: unpushed commits on the ticket branch are saved on a branch before the worktree of a run that did not finish done is removed', async () => {
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000, runId: 'abcdef0123456789',
    gitResult: (args) => {
      if (args[0] === 'rev-list') return { code: 0, stdout: '2\n' };
      if (args[0] === 'rev-parse' && args[3] === `refs/heads/bullpen/${TICKET_ID}`) return { code: 0, stdout: 'c0ffee1234\n' };
      if (args[0] === 'rev-parse' && args[3] === `refs/heads/bullpen-saved/${TICKET_ID}-abcdef0123456789-2`) return { code: 1, stdout: '' };
      return undefined;
    },
  });
  const runId = await dispatchRunning(h);
  h.sup.endForHealing(runId, 'memory', true);
  await h.sup.whenIdle(runId);
  const index = (predicate: (args: string[]) => boolean): number => h.gitCalls.findIndex((call) => predicate(call.args));
  const saved = index((args) => args[0] === 'branch' && args[1]?.startsWith('bullpen-saved/') === true);
  assert.ok(saved >= 0, 'branch saved');
  assert.deepEqual(h.gitCalls[saved]?.args, ['branch', `bullpen-saved/${TICKET_ID}-abcdef0123456789-2`, 'c0ffee1234']);
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'branch' && call.args[1] === '-f'), false, 'never forced');
  assert.ok(saved < index((args) => args[0] === 'worktree' && args[1] === 'remove'), 'saved before the worktree is removed');
  const warn = h.events().find((event) => event.payload['stage'] === 'unpushed_saved');
  assert.deepEqual(warn?.payload['branches'], [`bullpen-saved/${TICKET_ID}-abcdef0123456789-2`]);
  assert.equal(warn?.payload['commits'], 2);
});

test('BULLPEN-73: a work dir whose unpushed commits cannot be counted is kept', async () => {
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, delayMs: 5_000,
    gitResult: (args) => (args[0] === 'rev-list' ? { code: 128, stdout: '' } : undefined),
  });
  const runId = await dispatchRunning(h);
  h.sup.endForHealing(runId, 'memory', true);
  await h.sup.whenIdle(runId);
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'worktree' && call.args[1] === 'remove'), false);
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'branch' && call.args[1] === '-D'), false);
  assert.ok(h.events().some((event) => event.payload['stage'] === 'unpushed_save'));
  assert.ok(h.gitCalls.some((call) => call.args[0] === 'ls-files' && call.args.includes('--ignored')), 'BULLPEN-699: the kept folder loses its packages');
});

test('BULLPEN-73: a done run never saves a branch (its work is pushed)', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, gitResult: (args) => (args[0] === 'rev-list' ? { code: 0, stdout: '3\n' } : undefined) });
  await dispatchAndWait(h);
  assert.equal(h.gitCalls.some((call) => call.args[0] === 'rev-list'), false);
});

test('BULLPEN-430: a run stopped for /ship now keeps its commits on a branch, its ticket goes back to Ready with a note, and it is not a failure', async () => {
  const runReports: AgentRunReport[] = [];
  const h = makeHarness({
    delayMs: 5_000, runReports,
    gitResult: (args) => {
      if (args[0] === 'rev-list') return { code: 0, stdout: '2\n' };
      if (args[0] !== 'rev-parse') return undefined;
      if (args[3] === `refs/heads/bullpen/${TICKET_ID}`) return { code: 0, stdout: 'c0ffee1234\n' };
      return args[3]?.startsWith('refs/heads/bullpen-saved/') === true ? { code: 1, stdout: '' } : undefined;
    },
  });
  const runId = await dispatchRunning(h);
  assert.deepEqual(h.sup.releaseStopCandidates(), [{ runId, ticket: TICKET_ID, finishesFirst: undefined, notKnownSafe: [] }]);
  assert.equal(h.sup.stopForRelease(runId, []), true);
  assert.deepEqual(h.sup.releaseStopCandidates(), [], 'a run that is ending is not offered again');
  await h.sup.whenIdle(runId);
  const branch = `bullpen-saved/${TICKET_ID}-${runId}`;
  const saved = h.gitCalls.findIndex((call) => call.args[0] === 'branch' && call.args[1] === branch);
  const removed = h.gitCalls.findIndex((call) => call.args[0] === 'worktree' && call.args[1] === 'remove');
  assert.ok(saved >= 0 && saved < removed, 'the commits are kept before the worktree goes');
  const release = h.wbCalls.find((call) => call.method === 'release');
  assert.match(String(release?.args[2]), /urgent Bullpen release \(\/ship now\).*returned the ticket to Ready\. The run did not fail\./);
  assert.ok(String(release?.args[2]).includes(branch), 'the note names the branch');
  assert.equal(release?.args[3], undefined, 'no blocker: back to Ready');
  assert.equal(h.wbCalls.some((call) => call.method === 'updateTicket'), false);
  assert.deepEqual([h.runRow(runId)?.['status'], h.runRow(runId)?.['outcome']], ['released', 'stopped_for_release']);
  assert.equal(h.events().some((event) => event.kind === 'blocked' || event.kind === 'error'), false);
  assert.deepEqual(runReports, [], 'not reported to Workbench as failed');
});

function withPackageJson(content: string): FakeOptions {
  return {
    onGit: async (args) => {
      const workDir = args[4];
      if (args[0] !== 'worktree' || args[2] !== '-B' || workDir === undefined) return;
      mkdirSync(workDir, { recursive: true });
      writeFileSync(join(workDir, 'package.json'), content);
    },
  };
}

test('BULLPEN-430: a run in a deploy, a push or a database change, or with its work finished, is not stopped, also once the database command has returned', async () => {
  const cases: Array<[string, FakeOptions, RegExp | undefined]> = [
    ['the project deploy command', { echo: 'npm run homelab:deploy' }, /started a deploy/],
    ['another deploy command', { echo: 'cd app && npx wrangler deploy' }, /started a deploy/],
    ['a push to main', { echo: 'git push origin HEAD:main' }, /pushing/],
    ['a push in PR mode', { overpourDelivery: 'pr', fixture: 'stream-read-done.jsonl', echo: 'git push origin work' }, /pushing/],
    ['a migration', { echo: 'psql -f up.sql' }, /database/],
    ['a migration that outran its time limit', { fixture: 'stream-database-backgrounded.jsonl' }, /database/],
    ['the result is out', { fixture: 'stream-usage.jsonl', result: DONE_RESULT }, /being delivered/],
    ['a migration whose command returned', { fixture: 'stream-database-done.jsonl' }, /database/],
    ['the repo\'s own tests', { echo: 'npm test', ...withPackageJson('{"scripts":{"test":"node --test"}}') }, undefined],
  ];
  for (const [name, options, reason] of cases) {
    const h = options.overpourDelivery === 'pr' ? prHarness({ delayMs: 700, ...options }) : makeHarness({ delayMs: 700, ...options });
    const runId = await dispatchRunning(h);
    await waitFor(() => h.events().some((event) => event.kind === 'tool_use' || event.kind === 'usage'));
    await waitFor(() => {
      const [candidate] = h.sup.releaseStopCandidates();
      return candidate !== undefined && (reason === undefined ? candidate.finishesFirst === undefined : reason.test(candidate.finishesFirst ?? ''));
    });
    assert.equal(h.sup.stopForRelease(runId, []), reason === undefined, name);
    await h.sup.whenIdle(runId);
    assert.equal(h.runRow(runId)?.['outcome'] === 'stopped_for_release', reason === undefined, name);
  }
});

const SIDE_OPTIONS: Partial<FakeOptions> = {
  overpourSideBranch: true, overpourDeploy: { kind: 'none' }, overpourGithubTokenSecret: 'github-keg-cli-token', kegCliToken: true,
};

test('BULLPEN infra path: the run holds no GitHub token, Bullpen pushes the side branch with the write token and the ticket waits for Kevin', async () => {
  const h = deniedHarness(SIDE_OPTIONS);
  await dispatchAndWait(h);
  const spawned = JSON.stringify([h.spawns[0]?.env, h.spawns[0]?.args]);
  assert.ok(!spawned.includes(BRANCH_TOKEN) && !spawned.includes(KEG_CLI_TOKEN), 'no token reaches the run');
  assert.match(h.spawns[0]?.args[1] ?? '', /side branch `bullpen\/POUR-7`/);
  const input = h.guardedInputs[0];
  assert.equal(input?.targetRef, `refs/heads/bullpen/${TICKET_ID}`);
  assert.equal(input?.authEnv['GITHUB_TOKEN'], KEG_CLI_TOKEN, 'main is read with the read-only token');
  assert.equal((await input?.sideBranch?.pushAuthEnv())?.['GITHUB_TOKEN'], BRANCH_TOKEN);
  assert.equal(h.openCalls.length, 0, 'no pull request');
  assert.equal(patches(h).at(-1)?.['status'], 'blocked');
  assert.equal(lastBlocker(h)['cause'], 'user_input');
  assert.match(String(lastBlocker(h)['reason']), /side branch bullpen\/POUR-7, not on main and not deployed.*compare\/main\.\.\.bullpen\/POUR-7/s);
  assert.equal(input?.sideBranch?.lastPushed, undefined);
  await waitFor(() => h.sup.activeRuns().length === 0);
  await dispatchAndWait(h);
  assert.equal(h.guardedInputs[1]?.sideBranch?.lastPushed, CHECKED, 'M2: a rerun may replace only what Bullpen pushed last');
});

test('BULLPEN infra path: without the write token nothing starts', async () => {
  const h = deniedHarness({ ...SIDE_OPTIONS, missingSecrets: ['github-token-infra-branches'] });
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'infra_branch_token_missing' });
  assert.equal(h.spawns.length, 0);
});

test('BULLPEN infra path: an unattended start needs no tap only for Kevin\'s own authenticated, unedited ticket', async () => {
  const own = { projectId: 'infra', createdBy: 'claude-mac', createdByAuthenticated: true, textEditedBy: 'human', textEditedByAuthenticated: true };
  const cases: Array<[string, Partial<FakeOptions>, boolean]> = [
    ['own ticket', { ticketFields: own }, true],
    ['edited by Leon', { ticketFields: { ...own, textEditedBy: 'bullpen-leon' } }, false],
    ['editor not authenticated', { ticketFields: { ...own, textEditedByAuthenticated: false } }, false],
    ['filed by Leon', { ticketFields: { ...own, createdBy: 'bullpen-leon' } }, false],
    ['security label', { ticketFields: own, ticketLabels: ['security'] }, false],
    ['a protected project without the side-branch path', { ticketFields: own, overpourSideBranch: false }, false],
  ];
  for (const [name, options, starts] of cases) {
    const h = deniedHarness({ ...SIDE_OPTIONS, overpourWorkbenchProject: 'infra', ...options });
    const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
    assert.equal(guard.ok, starts, `${name}: ${JSON.stringify(guard)}`);
    await waitFor(() => h.sup.activeRuns().length === 0);
  }
});

function stopActiveRun(h: Harness, stops: Promise<string>[]): void {
  const runId = h.sup.activeRuns()[0]?.runId ?? '';
  stops.push(h.sup.stop(runId, 'Kevin said so').then(() => 'stopped', (error: unknown) => String(error)));
}

test('BULLPEN-669: a stop after Bullpen\'s push started is refused as too late, never reported as stopped', async () => {
  const stops: Promise<string>[] = [];
  const h: Harness = deniedHarness({ onPushStarted: async () => stopActiveRun(h, stops) });
  const runId = await dispatchAndWait(h);
  assert.match(await (stops[0] ?? Promise.resolve('never asked')), /too late to stop run/);
  assert.deepEqual([h.runRow(runId)?.['status'], patches(h).at(-1)?.['status']], ['done', 'done']);
});

test('BULLPEN-708: a stop before Bullpen\'s push is saved at once and prevents the push', async () => {
  const stops: Promise<string>[] = [];
  const saved: unknown[] = [];
  let pushes = 0;
  const h: Harness = deniedHarness({
    onGuardedPush: () => {
      stopActiveRun(h, stops);
      saved.push(JSON.parse(String(h.db.prepare("SELECT value FROM run_facts WHERE name = 'finishingBegun'").get()?.['value'])).kind);
    },
    onPushStarted: async () => { pushes += 1; },
  });
  const runId = await dispatchAndWait(h);
  assert.equal(await stops[0], 'stopped');
  assert.deepEqual([saved, pushes, h.runRow(runId)?.['status'], patches(h).at(-1)?.['status']], [['stopped'], 0, 'stopped', 'blocked']);
});

test('BULLPEN-708: a repeated stop before the push waits for the first and is not refused', async () => {
  const stops: Promise<string>[] = [];
  const h: Harness = deniedHarness({
    onGuardedPush: () => {
      stopActiveRun(h, stops);
      stopActiveRun(h, stops);
    },
  });
  await dispatchAndWait(h);
  assert.deepEqual(await Promise.all(stops), ['stopped', 'stopped']);
});

test('BULLPEN-708: a stop after a shutdown began is refused, and neither replaces the saved done record', async () => {
  const stops: Promise<string>[] = [];
  const h: Harness = deniedHarness({
    onGuardedPush: () => {
      void h.sup.stop(h.sup.activeRuns()[0]?.runId ?? '', 'shutdown');
      stopActiveRun(h, stops);
    },
  });
  const runId = await dispatchAndWait(h);
  assert.match(await (stops[0] ?? Promise.resolve('never asked')), /too late to stop run/);
  const begun = readRunFact(h.db, runId, 'finishingBegun');
  assert.equal(begun.known && (begun.value as { kind: string }).kind, 'done');
});

test('BULLPEN-708: after a failed push a stop is honoured only when the push is known not to have landed', async () => {
  const moved = '3'.repeat(40);
  const unsure = 'git push to refs/heads/main failed (exit 128): connection reset';
  const sideListing = (head: string) => (args: string[]): { code: number; stdout: string } | undefined => (args[0] === 'ls-remote' ? { code: 0, stdout: `${MAIN_BEFORE}\trefs/heads/main\n${head}\trefs/heads/bullpen/${TICKET_ID}\n` } : undefined);
  for (const [name, message, options, answer, status] of [
    ['rejected', 'git push to refs/heads/main failed (exit 1): ! [rejected] (fetch first)', { gitResult: mainListing([moved]) }, /^stopped$/, 'stopped'],
    ['main unchanged', unsure, { gitResult: mainListing([MAIN_BEFORE]) }, /^stopped$/, 'stopped'],
    ['main moved, cause unknown', unsure, { gitResult: mainListing([moved]) }, /too late/, 'blocked'],
    ['side branch without the commit', unsure, { ...SIDE_OPTIONS, gitResult: sideListing(moved) }, /^stopped$/, 'stopped'],
    ['side branch holds the commit', unsure, { ...SIDE_OPTIONS, gitResult: sideListing(CHECKED) }, /too late/, 'blocked'],
  ] as const) {
    const stops: Promise<string>[] = [];
    const h: Harness = deniedHarness({
      ...options,
      guardedOutcome: { kind: 'failed', message, commit: CHECKED },
      onGit: async (args) => {
        if (args.includes('--force') && args.includes('branch') && stops.length === 0) stopActiveRun(h, stops);
      },
    });
    const runId = await dispatchAndWait(h);
    assert.match(await (stops[0] ?? Promise.resolve('never asked')), answer, name);
    assert.equal(h.runRow(runId)?.['status'], status, name);
  }
});

test('BULLPEN-708: the self-check cannot end a run whose delivery has begun', async () => {
  const ended: boolean[] = [];
  const h: Harness = deniedHarness({
    onGuardedPush: () => { ended.push(h.sup.endForHealing(h.sup.activeRuns()[0]?.runId ?? '', 'memory', true)); },
  });
  const runId = await dispatchAndWait(h);
  assert.deepEqual([ended, h.runRow(runId)?.['status']], [[false], 'done']);
});

test('BULLPEN-662: a run that reported done but was blocked at delivery is not listed under Done today', async () => {
  const failedCheck: LiveCheckOutcome = { kind: 'blocked', reason: 'Independent live check: not_met: Counts', cause: 'verification' };
  const cases: Array<[string, Harness, string, number]> = [
    ['guarded push failed', deniedHarness({ guardedOutcome: { kind: 'failed', message: 'git push failed', commit: CHECKED } }), 'blocked', 0],
    ['live check failed', makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, liveCheck: failedCheck }), 'blocked', 0],
    ['delivered', makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT }), 'done', 1],
  ];
  for (const [name, h, status, listedAsDone] of cases) {
    const runId = await dispatchAndWait(h);
    assert.equal(h.runRow(runId)?.['status'], status, name);
    const view = overviewView({ db: h.db, now: () => new Date('2026-12-01T12:00:00Z'), tz: 'America/Toronto', activeRuns: () => [], usage: () => USAGE }, { chat: true });
    assert.equal(view.waiting.length + view.stuck.length, 1 - listedAsDone, `${name}: listed as a problem`);
    assert.equal(view.done.length, listedAsDone, `${name}: listed under Done today`);
  }
});
