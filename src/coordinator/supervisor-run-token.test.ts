import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { KegError } from '../clients/keg.js';
import { createCoordExec } from './coord-exec.js';
import { createGitRunner } from './git.js';
import {
  COORD_USER,
  DONE_RESULT,
  KILL_COMMAND,
  QUEUE_DISPATCH,
  SECRETS,
  TICKET_ID,
  asCommand,
  dispatchAndWait,
  makeHarness,
  originRepo,
  runTokenValue,
  seedFrom,
} from './supervisor-harness.test.js';
import type { Harness, SpawnRecord } from './supervisor-harness.test.js';

const SHARED_TOKEN = SECRETS['github-token'] ?? '';
const MINTER_TOKEN = SECRETS['keg-minter-token'] ?? '';
const RUN_TOKEN = runTokenValue('overpour', 1);

function slotHarness(
  options: Partial<Parameters<typeof makeHarness>[0]> = {},
): Harness {
  return makeHarness({
    fixture: 'stream-ok.jsonl',
    result: DONE_RESULT,
    overpourDeploy: { kind: 'push' },
    coordUser: COORD_USER,
    coordSlotUidBase: 1101,
    ...options,
  });
}

function filledPassword(env: Record<string, string>, cwd: string): string {
  const filled = execFileSync('git', ['credential', 'fill'], {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
  });
  return /^password=(.*)$/m.exec(filled)?.[1] ?? '';
}

function fakeGhDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-fake-gh-'));
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "$GH_TOKEN $*"\n');
  chmodSync(join(dir, 'gh'), 0o755);
  return dir;
}

function textUnder(dir: string): string {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
    .join('\n');
}

interface Seen {
  password: string;
  gh: string;
  reachable: string;
  commit: string;
  env: Record<string, string>;
}

function inspect(record: SpawnRecord): Seen {
  const { env, cwd } = record;
  const run = (command: string, args: string[]): string =>
    execFileSync(command, args, { cwd, env, encoding: 'utf8' });
  const runDir = dirname(env['HOME'] ?? '');
  writeFileSync(join(cwd, 'change.txt'), 'change\n');
  run('git', ['add', 'change.txt']);
  run('git', ['commit', '--quiet', '-m', 'change']);
  return {
    env,
    password: filledPassword(env, cwd),
    gh: run('sh', ['-c', 'gh pr create']).trim(),
    reachable: [
      JSON.stringify(env),
      textUnder(runDir),
      textUnder(dirname(cwd)),
      run('git', ['config', '--list']),
    ].join('\n'),
    commit: run('git', ['log', '-1', '--format=%an <%ae>|%cn <%ce>']).trim(),
  };
}

async function inspectedRun(
  appTokenProjects: string[],
): Promise<{ h: Harness; seen: Seen }> {
  const seen: Seen[] = [];
  const ghDir = fakeGhDir();
  const inherited = process.env['PATH'] ?? '';
  const h = slotHarness({
    appTokenProjects,
    seed: seedFrom(originRepo().bundle),
    git: createGitRunner(),
    slotRunners: () => ({
      git: createGitRunner(),
      exec: async (args, cwd, input) =>
        asCommand(args) === KILL_COMMAND
          ? { code: 0, stdout: '', stderr: '' }
          : createCoordExec(undefined)(args, cwd, input),
    }),
    onSpawn: (record) => {
      seen.push(inspect(record));
    },
  });
  process.env["PATH"] = `${ghDir}${delimiter}${inherited}`;
  try {
    await dispatchAndWait(h);
  } finally {
    process.env['PATH'] = inherited;
  }
  const [only] = seen;
  assert.ok(only, JSON.stringify(h.events()));
  return { h, seen: only };
}

async function claudeArgsOf(h: Harness): Promise<string> {
  await dispatchAndWait(h);
  return JSON.stringify(h.spawns[0]?.args)
    .replaceAll(h.dataDir, 'DATA')
    .replaceAll(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'RUN');
}

test('BULLPEN-806: a listed project’s run holds only its own one-hour token, for git and gh, and still commits as the configured identity with the same Claude arguments', async () => {
  const { h, seen } = await inspectedRun(['overpour']);
  assert.deepEqual(h.repoTokenMints, [
    { project: 'overpour', minterToken: MINTER_TOKEN },
  ]);
  assert.equal(seen.password, RUN_TOKEN);
  assert.equal(seen.gh, `${RUN_TOKEN} pr create`);
  assert.equal(seen.reachable.includes(SHARED_TOKEN), false);
  assert.equal(seen.reachable.includes(MINTER_TOKEN), false);
  assert.equal(seen.env['GITHUB_TOKEN'], undefined);
  assert.equal(
    seen.commit,
    'Test Committer <committer@example.invalid>|Test Committer <committer@example.invalid>',
  );
  assert.equal(
    await claudeArgsOf(slotHarness({ appTokenProjects: ['overpour'] })),
    await claudeArgsOf(slotHarness()),
  );
});

test('BULLPEN-806: a project that is not listed keeps the shared token and mints nothing', async () => {
  const { h, seen } = await inspectedRun(['second']);
  assert.deepEqual(h.repoTokenMints, []);
  assert.equal(seen.env['GITHUB_TOKEN'], SHARED_TOKEN);
  assert.equal(seen.password, SHARED_TOKEN);
  assert.equal(seen.env['PATH']?.includes(join(h.dataDir, 'run')), false);
});

test('BULLPEN-806: two listed projects’ runs each get only their own project’s token', async () => {
  const held: [string, string[]][] = [];
  const h = slotHarness({
    appTokenProjects: ['overpour', 'second'],
    runLimits: { daytime: 2, sprint: 2 },
    delayMs: 500,
    onSpawn: (record) => {
      const own = textUnder(dirname(record.env['HOME'] ?? ''));
      const project = record.cwd.includes('overpour--') ? 'overpour' : 'second';
      held.push([project, [...new Set(own.match(/ghs-run-token-[a-z]+-\d/g))]]);
    },
  });
  const guards = [];
  for (const [project, ticket] of [
    ['overpour', TICKET_ID],
    ['second', 'POUR-8'],
  ] as const)
    guards.push(
      await h.sup.dispatch({
        project,
        ticket,
        directiveId: 0,
        ...QUEUE_DISPATCH,
      }),
    );
  await Promise.all(guards.map((guard) => h.sup.whenIdle(guard.runId ?? '')));
  const minted = h.repoTokenMints.map(
    ({ project }, index) =>
      [project, [runTokenValue(project, index + 1)]] as const,
  );
  assert.deepEqual(Object.fromEntries(held), Object.fromEntries(minted));
});

test('BULLPEN-806: a failed first mint blocks with its cause, and only a transient Manta failure is queued for the outage retry', async () => {
  const cases: [KegError, string, boolean][] = [
    [new KegError('no app on this repo', 403, 'app_not_installed'), 'no app on this repo (HTTP 403, app_not_installed)', false],
    [new KegError('keg HTTP 503', 503), 'keg HTTP 503 (HTTP 503)', true],
    [new KegError('keg unreachable: POST /api/run-repo-tokens: fetch failed', 0), 'fetch failed (HTTP 0)', true],
  ];
  for (const [error, cause, isOutage] of cases) {
    const h = slotHarness({ appTokenProjects: ['overpour'], repoTokenError: () => error });
    await dispatchAndWait(h);
    assert.equal(h.spawns.length, 0, cause);
    const update = JSON.stringify(h.wbCalls.filter((call) => call.method === 'updateTicket'));
    assert.match(update, /"status":"blocked"/, cause);
    assert.equal(update.includes('could not get a one-hour repository token for overpour from Manta: '), true, cause);
    assert.equal(update.includes(cause), true, cause);
    assert.equal(update.includes('Manta was down; Bullpen moves the ticket back to Ready'), isOutage, cause);
    const queued = h.events().filter((event) => event.kind === 'outage_retry').map((event) => (event.payload as { service?: unknown }).service);
    assert.deepEqual(queued, isOutage ? ['Manta'] : [], cause);
  }
});

test('BULLPEN-806: a refresh error whose event cannot be written neither crashes nor fails the run', async () => {
  let waits = 0;
  const h = slotHarness({
    appTokenProjects: ['overpour'],
    delayMs: 1_000,
    repoTokenError: (mint) => (mint === 2 ? new KegError('manta is down', 503) : undefined),
    runTokenSleep: (_ms, signal) => {
      waits += 1;
      if (waits === 1) return Promise.resolve();
      return new Promise((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    },
  });
  h.db.exec("CREATE TRIGGER refuse_refresh_event BEFORE INSERT ON events WHEN NEW.kind = 'error' AND NEW.payload LIKE '%token refresh failed%' AND NEW.payload NOT LIKE '%run_state%' BEGIN SELECT RAISE(FAIL, 'disk full'); END");
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.match(JSON.stringify(h.events()), /run state not saved: disk full/);
});

test('BULLPEN-806: a token writer that never ends does not hang the run: the slot is killed first, then the wait is bounded', { timeout: 15_000 }, async () => {
  const order: string[] = [];
  let waits = 0;
  let tokenWrites = 0;
  const h = slotHarness({
    appTokenProjects: ['overpour'],
    delayMs: 1_000,
    onSpawn: () => { order.push('spawn'); },
    slotRunners: () => ({
      git: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'add') mkdirSync(args[args[2] === '--detach' ? 3 : 4] ?? '', { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      },
      exec: async (args, cwd, input) => {
        if (asCommand(args) === KILL_COMMAND) {
          order.push('kill');
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args.some((arg) => arg.endsWith('/github-token')) && (tokenWrites += 1) > 1) return new Promise(() => undefined);
        return createCoordExec(undefined)(args, cwd, input);
      },
    }),
    runTokenSleep: (ms, signal) => {
      waits += 1;
      if (waits === 1) return Promise.resolve();
      if (ms === 10_000) {
        order.push('settle');
        return Promise.resolve();
      }
      return new Promise((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    },
  });
  const runId = await dispatchAndWait(h);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.equal(order.slice(order.indexOf('spawn') + 1, order.indexOf('settle')).includes('kill'), true, order.join(' '));
  assert.match(JSON.stringify(h.events()), /the GitHub token writer did not end after its slot was killed/);
});

test('BULLPEN-806: a failed refresh is logged and retried, and refreshing stops when the run ends', async () => {
  const waits: { ms: number; signal: AbortSignal }[] = [];
  const h = slotHarness({
    appTokenProjects: ['overpour'],
    delayMs: 1_000,
    repoTokenError: (mint) =>
      mint === 2 ? new KegError('manta is down', 503) : undefined,
    runTokenSleep: (ms, signal) => {
      waits.push({ ms, signal });
      if (waits.length === 1) return Promise.resolve();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  });
  await dispatchAndWait(h);
  assert.deepEqual(
    waits.map((wait) => wait.ms).filter((ms) => ms !== 10_000),
    [30 * 60_000, 60_000],
  );
  assert.equal(waits.find((wait) => wait.ms === 60_000)?.signal.aborted, true);
  assert.equal(h.repoTokenMints.length, 2);
  assert.match(
    JSON.stringify(h.events()),
    /GitHub token refresh failed, retrying: .*manta is down/,
  );
});
