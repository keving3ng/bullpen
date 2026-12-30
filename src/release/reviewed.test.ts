import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { LiveReleaseRecorder, TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { AWAITING_RELEASE_ACTION } from '../coordinator/finalize.js';
import { realFsOps } from '../fs-ops.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { applyReleaseProofs, ReviewedReleaseJob } from './reviewed.js';
import { openCheckout } from './reviewed-checkout.js';
import type { ReleaseExec } from './reviewed-checkout.js';
import { createManta } from './reviewed-manta.js';
import { runAsCoord } from './run-as.js';

const USER = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
const UPLOAD_USER = { ...USER };
const TOKEN = 'minted-deploy-credential-value';
const RETRY_MS = 60 * 60 * 1000;

const PROJECT: ProjectConfig = {
  name: 'vivisualizer', kind: 'code', workbenchProject: 'vivi', repo: 'https://github.test/owner/vivisualizer.git', testCommand: [],
  deploy: { kind: 'keg', kegService: 'vivisualizer', deployCommand: ['npm', 'run', 'homelab:deploy'] }, reviewedRelease: 'proven',
};

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
}

function commit(dir: string, subject: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', subject);
  return git(dir, 'rev-parse', 'HEAD');
}

function repository(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '--quiet', '--initial-branch', 'main');
  return dir;
}

interface Command {
  args: readonly string[];
  env: Record<string, string>;
  as: 'build' | 'upload' | 'other';
}

interface Setup {
  answer?: string;
  liveCommit?: string | null;
  recordFailures?: number;
  unproven?: boolean;
  base?: 'start';
  health?: string;
  include?: string[];
  outside?: string;
  build?: (repo: string) => void;
}

function reply(findings: unknown[]): string {
  return JSON.stringify({ result: JSON.stringify({ findings }) });
}

const BLOCKER = { severity: 'critical', kind: 'security', title: 'sends the session cookie to another host', file: 'src/app.js', line: 1, reproduce: '', expected: '', status: 'unverified', blocking: false, ticket: 'VIVI-2' };

function setup(context: TestContext, options: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), 'reviewed-release-'));
  const umask = process.umask(0o077);
  context.after(() => {
    process.umask(umask);
    rmSync(root, { recursive: true, force: true });
  });
  const app = repository(root, 'app');
  const keg = JSON.stringify({ schema_version: 1, service: 'vivisualizer', prepare: ['npm', 'run', 'build:web'], include: options.include ?? ['Dockerfile'] });
  const live = commit(app, 'VIVI-1: start', { 'keg.json': keg, 'package-lock.json': '{}', Dockerfile: 'FROM scratch\n' });
  commit(app, 'VIVI-2: add the page', { 'src/app.js': 'page();\n' });
  const head = commit(app, 'VIVI-3: add a dependency', { 'package-lock.json': '{"left-pad":1}' });
  const tool = repository(root, 'tool');
  commit(tool, 'client', { 'services/keg-config/keg_config/client.py': 'pass\n' });

  const bundle = (repo: string) => async () => {
    const dir = mkdtempSync(join(root, 'seed-'));
    const bundlePath = join(dir, 'main.bundle');
    git(repo, 'bundle', 'create', '--quiet', bundlePath, 'main');
    return { dir, bundlePath, commit: git(repo, 'rev-parse', 'main') };
  };

  const commands: Command[] = [];
  const exec: ReleaseExec = async (command, user, signal) => {
    if (['git', 'chgrp', 'chmod', 'chown'].includes(command.args[0] ?? '')) return runAsCoord(command, user, signal);
    commands.push({ args: command.args, env: command.env, as: user === USER ? 'build' : user === UPLOAD_USER ? 'upload' : 'other' });
    if (command.args[0] !== 'python3') {
      if (command.args[0] === 'npm' && command.args[1] === 'run') options.build?.(command.cwd);
      return { code: 0, output: '' };
    }
    assert.equal(statSync(join(command.cwd, 'keg_config', 'client.py')).mode & 0o060, 0o040, 'the release user can read the tool but not change it');
    return { code: 0, output: '{"id": "build-1", "state": "queued"}' };
  };

  const clock = { now: new Date('2026-12-28T10:00:00Z') };
  const state = { live: options.liveCommit === undefined ? live : options.liveCommit, answer: options.answer ?? reply([]), recordFailures: options.recordFailures ?? 0, health: options.health ?? 'passed', leftover: [] as number[], held: false, releaseIds: ['release-live'], older: [] as unknown[], kevinHeld: false, approved: false, waiting: true, withLeon: [] as string[], mainUnread: false };
  const project: ProjectConfig = { ...PROJECT, ...(options.unproven === true ? { reviewedRelease: 'unproven' } : {}) };
  const deploys: unknown[] = [];
  const requests: string[] = [];
  const fakeFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    requests.push(`${init?.method ?? 'GET'} ${path}`);
    const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });
    if (path.endsWith('/releases')) return json({ items: [{ id: state.releaseIds.length > 1 ? state.releaseIds.shift() : state.releaseIds[0], commit: state.live, image: 'img@sha256:live' }, ...state.older] });
    if (path.endsWith('/plan')) return json({ plan_id: 'plan-1' });
    if (path.endsWith('/deploy')) {
      deploys.push(JSON.parse(String(init?.body)));
      state.live = head;
      return json({ id: 'deploy-1', state: 'queued' });
    }
    return json({ state: 'succeeded', result: path.endsWith('build-1') ? { image: 'img@sha256:1' } : { release_id: 'release-new', health: state.health } });
  };
  const revoked: string[] = [];
  const minted: unknown[] = [];
  const manta = createManta({
    kegUrl: 'https://manta.test', agent: 'bullpen', fetch: fakeFetch, pollMs: 1,
    minter: {
      mintCredential: async (request) => {
        minted.push(request);
        return { id: `credential-${minted.length}`, token: TOKEN, expires: 0 };
      },
      revokeCredential: async (id) => void revoked.push(id),
    },
    readMinterToken: async () => 'minter', registerSecret: () => {}, onRevokeFailed: () => assert.fail('revoke failed'),
  });

  const tickets = new Map<string, WorkbenchTicket>(['VIVI-2', 'VIVI-3'].map((id) => [id, { id, projectId: 'vivi', title: `${id} title`, description: '', acceptance: '', status: 'blocked', version: 1, labels: [] } as unknown as WorkbenchTicket]));
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const records: Array<Parameters<LiveReleaseRecorder>[0]> = [];
  const prompts: string[] = [];
  const filed: string[] = [];
  const db = openDatabase(':memory:');
  const start = (): ReviewedReleaseJob => new ReviewedReleaseJob({
    db, redactor: new Redactor(), now: () => clock.now, projects: [project], kegUrl: 'https://manta.test', basesWithoutLiveCommit: new Map(options.base === 'start' ? [['vivisualizer', live]] : []),
    checkout: { dataDir: join(root, 'data'), user: USER, uploadUser: UPLOAD_USER, fs: realFsOps, exec, processesOf: async () => state.leftover },
    requiresReleaseUsers: true,
    supervisor: { remoteMain: async () => (state.mainUnread ? Promise.reject(new Error('GitHub is down')) : git(app, 'rev-parse', 'main')), mainBundle: bundle(app), toolBundle: bundle(tool), autonomousClaudeAuth: async () => ({ kind: 'oauth', token: 'reviewer-credential' }) },
    manta,
    workbench: {
      listProjects: async () => [],
      getTicket: async (id) => ({ ...(tickets.get(id) ?? assert.fail(id)), labels: state.held && requests.some((request) => request.endsWith('/plan')) ? ['hold'] : [], ...(state.kevinHeld ? { kevinHeld: true as const } : {}), ...(state.approved ? { decisions: [{ what: 'Ship it?', outcome: 'yes' }] } : {}) }) as unknown as WorkbenchTicket,
      getTicketState: async (id) => ({ ticket: { ...tickets.get(id), status: state.waiting ? 'blocked' : 'ready' }, blocker: { cause: 'dependency', reason: 'waits', resolutionOwner: 'agent', resolutionAction: state.withLeon.includes(id) ? 'Leon reviews' : AWAITING_RELEASE_ACTION } }) as unknown as TicketState,
      updateTicket: async (id, _version, patch) => {
        updates.push({ id, patch });
        if ((patch['blocker'] as { cause?: string } | null)?.cause === 'verification') state.withLeon.push(id);
        return tickets.get(id) ?? assert.fail(id);
      },
      createTicket: async (draft) => {
        filed.push(draft.title);
        return { id: 'VIVI-9' } as unknown as Awaited<ReturnType<WorkbenchClient['createTicket']>>;
      },
      comment: async () => {},
    },
    recordLiveRelease: async (release) => {
      if (state.recordFailures-- > 0) throw new Error('Workbench is down');
      records.push(release);
      return [];
    },
    autonomyAllowed: async () => true,
    isTrusted: async (_project, ticket) => ticket.id !== options.outside,
    reviewer: () => async (prompt) => {
      prompts.push(prompt);
      return state.answer;
    },
  });
  let job = start();
  const restart = (): void => void (job = start());
  const look = async (): Promise<void> => {
    await job.tick();
    await job.whenIdle();
  };
  const dataDir = join(root, 'data');
  return { app, dataDir, restart, filed, look, clock, state, commands, requests, updates, records, prompts, revoked, minted, head, live, db, project, deploys };
}

test('main is released only after the reviewer passes everything since the live commit, built apart from coding runs at that exact commit', async (context) => {
  const run = setup(context);
  await run.look();

  assert.equal(run.prompts.length, 1);
  assert.match(run.prompts[0] ?? '', /VIVI-2: add the page[^]*VIVI-3: add a dependency/);
  assert.match(run.prompts[0] ?? '', /edits dependency or lockfile entries[^]*package-lock\.json[^]*\+page\(\);/);
  const [install, prepare, killed, upload, killedAgain] = run.commands;
  assert.deepEqual([install?.args.slice(0, 3), prepare?.args, killed?.args.at(-1), killedAgain?.args.at(-1)], [['npm', 'ci', '--ignore-scripts'], ['npm', 'run', 'build:web'], 'kill -KILL -1', 'kill -KILL -1']);
  assert.equal(run.commands.map((command) => command.as).join(), 'build,build,build,upload,upload', 'the user that ran the build never holds the credential');
  assert.equal(JSON.stringify([install?.env, prepare?.env]).includes(TOKEN), false, 'repository scripts never see the credential');
  assert.equal(upload?.env['KEG_TOKEN'], TOKEN);
  assert.equal(JSON.parse(upload?.args.at(-1) ?? '{}').expected_commit, run.head);
  assert.deepEqual(run.records.map(({ projectId, commitSha, releaseId, covers }) => ({ projectId, commitSha, releaseId, covered: covers.includes(run.live) && covers.includes(run.head) })),
    [{ projectId: 'vivi', commitSha: run.head, releaseId: 'release-new', covered: true }]);
  assert.equal(run.revoked.length, run.minted.length);

  await run.look();
  assert.equal(run.requests.filter((request) => request.endsWith('/deploy')).length, 1);
  assert.equal(run.records.length, 1);
});

test('an objection sends the ticket back and releases nothing, and the same commit is not reviewed again', async (context) => {
  const run = setup(context, { answer: reply([BLOCKER]) });
  await run.look();
  await run.look();
  assert.equal(run.prompts.length, 1);
  assert.deepEqual([run.updates, run.filed], [[{ id: 'VIVI-2', patch: { status: 'ready', blocker: null } }], []]);
  assert.deepEqual(run.commands, []);
  assert.deepEqual(run.records, []);
  assert.equal(run.requests.some((request) => request.startsWith('POST')), false);
});

test('a reviewer or a read that fails releases nothing, asks nobody and is tried again an hour later', async (context) => {
  const cases: Array<[string, Setup]> = [['reviewer', { answer: 'not json' }], ['live release has no commit', { liveCommit: null }]];
  for (const [name, options] of cases) {
    await context.test(name, async (inner) => {
      const run = setup(inner, options);
      await run.look();
      assert.deepEqual([run.records, run.updates, run.commands], [[], [], []]);
      run.state.answer = reply([]);
      run.state.live = run.live;
      await run.look();
      assert.deepEqual(run.records, [], 'not before the retry time');
      run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
      await run.look();
      assert.equal(run.records.length, 1);
    });
  }
});

test('a release Workbench did not record is recorded later without deploying again', async (context) => {
  const run = setup(context, { recordFailures: 1 });
  await run.look();
  assert.deepEqual(run.records, []);
  run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  await run.look();
  assert.equal(run.records.length, 1);
  assert.equal(run.requests.filter((request) => request.endsWith('/deploy')).length, 1);
  assert.equal(run.prompts.length, 1);
});

test('a service is proven by rebuilding and force redeploying its live commit, and only then is taken over, also after a restart', async (context) => {
  const run = setup(context, { unproven: true });
  await run.look();

  const upload = run.commands.find((command) => command.args[0] === 'python3');
  assert.equal(JSON.parse(upload?.args.at(-1) ?? '{}').expected_commit, run.live);
  assert.match(JSON.parse(upload?.args.at(-1) ?? '{}').project_path, /\/upload$/, 'uploaded from the fresh clone, not the one the scripts ran in');
  assert.deepEqual(run.deploys.map((body) => (body as { force?: boolean }).force), [true]);
  assert.deepEqual([run.prompts, run.records], [[], []]);
  assert.equal(run.project.reviewedRelease, 'proven');
  const restarted: ProjectConfig = { ...run.project, reviewedRelease: 'unproven' };
  applyReleaseProofs(run.db, [restarted]);
  assert.equal(restarted.reviewedRelease, 'proven');

  run.state.live = run.live;
  await run.look();
  assert.equal(run.prompts.length, 1, 'main is reviewed from then on');
  assert.equal(run.records.length, 1);
});

test('a proof that fails leaves the runs releasing the service, is shown, and is retried later each time', async (context) => {
  const run = setup(context, { unproven: true, health: 'failed' });
  await run.look();
  run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  await run.look();
  run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  await run.look();

  assert.equal(run.project.reviewedRelease, 'unproven');
  assert.equal(run.deploys.length, 2, 'the second wait is twice the first');
  const errors = run.db.prepare("SELECT payload FROM events WHERE kind = 'error'").all().map((row) => String(row['payload']));
  assert.match(errors[0] ?? '', /coding runs still release it themselves[^]*healthy/);
});

test('a service whose live release records no commit is proven by a reviewed release from its pinned commit', async (context) => {
  const run = setup(context, { unproven: true, liveCommit: null, base: 'start' });
  await run.look();

  assert.match(run.prompts[0] ?? '', /VIVI-2: add the page[^]*VIVI-3: add a dependency/);
  assert.equal(run.records[0]?.commitSha, run.head);
  assert.equal(run.project.reviewedRelease, 'proven');
});

test('no credential is minted for the deploy while a process of the release user is still running', async (context) => {
  const run = setup(context);
  run.state.leftover = [4242];
  await run.look();
  assert.equal(run.minted.length, 1, 'only the one that read the live release');
  assert.equal(run.commands.some((command) => command.args[0] === 'python3'), false);
});

test('nothing is deployed when a ticket was held or the live release changed during the build', async (context) => {
  const cases: Array<[string, (state: ReturnType<typeof setup>['state']) => void]> = [
    ['held', (state) => void (state.held = true)],
    ['live changed', (state) => void (state.releaseIds = ['release-live', 'release-other'])],
  ];
  for (const [name, change] of cases) {
    await context.test(name, async (inner) => {
      const run = setup(inner);
      change(run.state);
      await run.look();
      assert.deepEqual([run.deploys, run.records], [[], []]);
    });
  }
});

test('BULLPEN-720: a ticket from outside neither explains the change to the reviewer nor is sent back to a run', async (context) => {
  const run = setup(context, { answer: reply([BLOCKER]), outside: 'VIVI-2' });
  await run.look();
  assert.match(run.prompts[0] ?? '', /VIVI-2 \(not a trusted ticket: its text is not shown\)[^]*VIVI-3: VIVI-3 title/);
  assert.doesNotMatch(run.prompts[0] ?? '', /VIVI-2 title/);
  assert.deepEqual([run.updates, run.filed, run.deploys], [[], ['Fix what keeps vivisualizer from being released'], []]);
});

test('BULLPEN-720: a ticket Kevin holds keeps the release back before anything is reviewed', async (context) => {
  const run = setup(context);
  run.state.kevinHeld = true;
  await run.look();
  assert.deepEqual([run.prompts, run.deploys], [[], []]);
});

test('BULLPEN-720: a rolled back service, whose newest release names no commit, is reviewed from the commit of the image that is live', async (context) => {
  const run = setup(context, { liveCommit: null });
  run.state.older = [{ id: 'bad', commit: run.head, image: 'img@sha256:bad' }, { id: 'good', commit: run.live, image: 'img@sha256:live' }];
  await run.look();
  assert.match(run.prompts[0] ?? '', /VIVI-2: add the page[^]*VIVI-3: add a dependency/);
  assert.equal(run.records[0]?.commitSha, run.head);
});

test('BULLPEN-720: a proven service whose releases keep failing backs off, files one ticket and is tried again at once when main changes', async (context) => {
  const run = setup(context, { health: 'failed' });
  const after = async (hours: number): Promise<number> => {
    run.clock.now = new Date(run.clock.now.getTime() + hours * RETRY_MS);
    run.state.live = run.live;
    await run.look();
    return run.deploys.length;
  };
  assert.deepEqual([await after(0), await after(1), await after(1), await after(1), await after(1)], [1, 2, 2, 3, 3]);
  assert.deepEqual(run.filed, ['Fix what keeps vivisualizer from being released']);
  run.state.health = 'passed';
  const fix = commit(run.app, 'VIVI-3: fix it', { 'src/app.js': 'fixed();\n' });
  assert.equal(await after(0), 4);
  assert.equal(run.records[0]?.commitSha, fix);
});

test("BULLPEN-720: a build cannot add to the upload's git folder, where a file could run code beside the credential", async (context) => {
  for (const entry of ['.git', './.GIT/commondir', 'web/.git/config']) {
    const run = setup(context, { include: ['Dockerfile', entry] });
    await run.look();
    assert.equal(run.commands.some((command) => command.args[0] === 'python3'), false, entry);
    assert.deepEqual(run.deploys, [], entry);
  }
});

test('BULLPEN-720: a proven service whose live release names no commit is reviewed from the last commit Bullpen released', async (context) => {
  const run = setup(context);
  await run.look();
  run.state.live = null;
  const next = commit(run.app, 'VIVI-3: more', { 'src/more.js': 'more();\n' });
  await run.look();
  assert.match(run.prompts[1] ?? '', /VIVI-3: more/);
  assert.doesNotMatch(run.prompts[1] ?? '', /VIVI-2: add the page/);
  assert.equal(run.records[1]?.commitSha, next);
});

test('BULLPEN-720: work that went live but was not recorded is covered by the next record, also when main moved or a run deployed it', async (context) => {
  await context.test('main moved', async (inner) => {
    const run = setup(inner, { recordFailures: 1 });
    run.db.prepare("INSERT INTO events (ts, actor, kind, project, payload) VALUES ('2026-12-28', 'release', 'deploy', 'vivisualizer', ?)").run(JSON.stringify({ stage: 'reviewed_release', proven: true, settled: run.live }));
    await run.look();
    const next = commit(run.app, 'VIVI-3: more', { 'src/more.js': 'more();\n' });
    await run.look();
    assert.deepEqual(run.records.map((record) => [record.commitSha, [...record.covers].sort()]), [[next, git(run.app, 'rev-list', `${run.live}..main`).split('\n').sort()]]);
  });
  await context.test('a run deployed it', async (inner) => {
    const run = setup(inner);
    run.db.prepare("INSERT INTO events (ts, actor, kind, project, payload) VALUES ('2026-12-28', 'release', 'deploy', 'vivisualizer', ?)").run(JSON.stringify({ stage: 'reviewed_release', proven: true, settled: run.live }));
    run.state.live = run.head;
    await run.look();
    await run.look();
    assert.deepEqual([run.prompts, run.deploys], [[], []]);
    assert.deepEqual(run.records.map((record) => [record.commitSha, [...record.covers].sort()]), [[run.head, git(run.app, 'rev-list', `${run.live}..main`).split('\n').sort()]]);
  });
});

test('BULLPEN-720: released tickets that still wait are handed to Leon, not left waiting', async (context) => {
  const run = setup(context);
  await run.look();
  assert.deepEqual(run.updates.map(({ id, patch }) => [id, patch['status'], (patch['blocker'] as { cause: string }).cause]), [['VIVI-2', 'blocked', 'verification'], ['VIVI-3', 'blocked', 'verification']]);
});

test('BULLPEN-720: a commit that was turned down is reviewed again when Kevin decides or its ticket waits again, three times at most', async (context) => {
  const cases: Array<[string, (state: ReturnType<typeof setup>['state']) => void, number]> = [
    ['nothing changed', (state) => void (state.waiting = false), 1],
    ['the ticket waits again', () => {}, 3],
    ['Kevin decided', (state) => { state.waiting = false; state.approved = true; }, 2],
  ];
  for (const [name, change, reviews] of cases) {
    await context.test(name, async (inner) => {
      const run = setup(inner, { answer: reply([BLOCKER]) });
      await run.look();
      change(run.state);
      for (let hour = 0; hour < 5; hour += 1) {
        run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
        await run.look();
      }
      assert.equal(run.prompts.length, reviews);
      assert.deepEqual(run.deploys, []);
    });
  }
});

test('BULLPEN-720: a turned down commit keeps its three reviews when an unrecorded release came before it', async (context) => {
  const run = setup(context, { answer: reply([{ ...BLOCKER, ticket: 'VIVI-3' }]) });
  run.db.prepare("INSERT INTO events (ts, actor, kind, project, payload) VALUES ('2026-12-28', 'release', 'deploy', 'vivisualizer', ?)").run(JSON.stringify({ stage: 'reviewed_release', proven: true, settled: run.live }));
  run.state.live = git(run.app, 'rev-parse', 'main~1');
  run.state.approved = true;
  for (let hour = 0; hour < 6; hour += 1) {
    await run.look();
    run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  }
  assert.equal(run.prompts.length, 3);
  assert.deepEqual(run.updates.map(({ patch }) => patch['status']), ['ready', 'ready', 'ready', 'blocked'], 'after the last review the ticket goes to Leon, once');
});

test('BULLPEN-720: GitHub being down while a release waits neither lengthens the wait nor counts as a failed release', async (context) => {
  const run = setup(context, { health: 'failed' });
  await run.look();
  run.restart();
  run.state.mainUnread = true;
  for (let tick = 0; tick < 4; tick += 1) await run.look();
  assert.deepEqual(run.filed, []);
  run.state.mainUnread = false;
  run.state.live = run.live;
  commit(run.app, 'VIVI-3: fix it', { 'src/app.js': 'fixed();\n' });
  await run.look();
  assert.equal(run.deploys.length, 2, 'a new main still ends the wait');
});

test('BULLPEN-720: a restart of Bullpen does not redeploy a service whose last try failed before its wait is over', async (context) => {
  const run = setup(context, { unproven: true, health: 'failed' });
  await run.look();
  run.restart();
  await run.look();
  assert.equal(run.deploys.length, 1);
  run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  await run.look();
  run.restart();
  run.clock.now = new Date(run.clock.now.getTime() + RETRY_MS);
  await run.look();
  assert.equal(run.deploys.length, 2, 'the wait still doubles after a restart');
});

test('BULLPEN-720: an important finding that does not stop the release is filed', async (context) => {
  const run = setup(context, { answer: reply([{ ...BLOCKER, severity: 'important', kind: 'other' }]) });
  await run.look();
  assert.equal(run.deploys.length, 1);
  assert.match(run.filed.join(), /^Release reviewer note: important: src\/app\.js:1/);
});

test('BULLPEN-720: files are not removed while a process of the release user may still change them', async (context) => {
  const run = setup(context);
  run.state.leftover = [4242];
  await run.look();
  assert.equal(readdirSync(join(run.dataDir, 'reviewed-release')).length, 1);
});

test('BULLPEN-720: a build that changes a file the reviewer read releases nothing', async (context) => {
  const cases: Array<[string, (repo: string) => void]> = [
    ['changed', (repo) => writeFileSync(join(repo, 'Dockerfile'), 'FROM other\n')],
    ['replaced', (repo) => { rmSync(join(repo, 'Dockerfile')); mkdirSync(join(repo, 'Dockerfile')); }],
  ];
  for (const [name, build] of cases) {
    const run = setup(context, { build });
    await run.look();
    assert.deepEqual(run.deploys, [], name);
    const errors = run.db.prepare("SELECT payload FROM events WHERE kind = 'error'").all().map((row) => String(row['payload']));
    assert.match(errors.join(), /of the reviewed commit/, name);
  }
});

const CLIENT = `
import json, os, stat, sys
payload = json.loads(sys.argv[2])
root = payload["project_path"]
built = os.stat(os.path.join(root, "dist", "run.sh"))
print(json.dumps({"id": "build-1", "uid": os.getuid(), "owner": built.st_uid, "mode": stat.S_IMODE(built.st_mode), "token": os.environ["KEG_TOKEN"] == "${TOKEN}"}))
`;

const BUILD = `
set -e
mkdir dist
echo "#!/bin/sh" > dist/run.sh
chmod 700 dist/run.sh
id -u > dist/uid.txt
if cat ../../review/keg.json; then exit 1; fi
if env | grep -i -E "token|key"; then exit 1; fi
`;

test('BULLPEN-720: the real prepare and upload commands run, as two users of their own where the test runs as root', async (context) => {
  const umask = process.umask(0o022);
  context.after(() => process.umask(umask));
  const root = mkdtempSync(join(tmpdir(), 'reviewed-real-'));
  chmodSync(root, 0o711);
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const isRoot = process.getuid?.() === 0;
  if (!isRoot) context.diagnostic('the switch of users needs root: the Docker test stage runs it');
  const app = repository(root, 'app');
  const lock = { name: 'app', lockfileVersion: 3, requires: true, packages: { '': { name: 'app' } } };
  const script = isRoot ? `${BUILD}setsid sleep 600 > /dev/null 2>&1 &\n` : BUILD.replace(/^if cat .*$/m, '');
  commit(app, 'VIVI-1: start', {
    'keg.json': JSON.stringify({ service: 'vivisualizer', prepare: ['sh', 'build.sh'], include: ['dist'] }), '.gitignore': 'dist\n',
    'package.json': '{"name":"app"}', 'package-lock.json': JSON.stringify(lock), 'build.sh': script,
  });
  const tool = repository(root, 'tool');
  commit(tool, 'client', { 'services/keg-config/keg_config/__init__.py': '', 'services/keg-config/keg_config/client.py': CLIENT });
  const bundle = (repo: string) => {
    const bundlePath = join(root, `${repo === app ? 'app' : 'tool'}.bundle`);
    git(repo, 'bundle', 'create', '--quiet', bundlePath, 'main');
    return { dir: root, bundlePath, commit: git(repo, 'rev-parse', 'main') };
  };
  const [user, uploadUser] = isRoot ? [{ uid: 1010, gid: 1010 }, { uid: 1011, gid: 1011 }] : [undefined, undefined];
  let uploaded = '';
  const exec: ReleaseExec = async (command, as, signal) => {
    const done = await runAsCoord(command, as, signal);
    if (command.args[0] === 'python3') uploaded = done.output;
    return done;
  };
  const checkout = await openCheckout({ dataDir: join(root, 'data'), user, uploadUser, fs: realFsOps, exec }, 'release-1', { main: bundle(app), tool: bundle(tool) }, new AbortController().signal);
  assert.equal(statSync(join(checkout.dir, 'review')).mode & 0o777, 0o700, 'the build user cannot read the review clone, whatever the umask');
  await checkout.prepare();
  const job = await checkout.upload({ service: 'vivisualizer', token: TOKEN, kegUrl: 'https://manta.test', agent: 'bullpen', sourceTask: '', releaseId: 'release-1', redact: (text) => text });
  const uid = isRoot ? 1011 : process.getuid?.();
  assert.equal(job, 'build-1');
  assert.deepEqual(JSON.parse(uploaded), { id: 'build-1', uid, owner: uid, mode: 0o755, token: true });
  checkout.remove();
  assert.equal(existsSync(checkout.dir), false);
});
