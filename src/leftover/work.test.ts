import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { linuxOnly } from '../linux-only.js';
import { applyModelSettings } from '../model-roles.js';
import type { Box } from './users.js';
import { work, type WorkDeps } from './work.js';

const CODEX_USER = { uid: 61_006, gid: 61_006 };
const GIT_USER = { uid: 61_007, gid: 61_007 };

const FAKE_CODEX = `#!/bin/sh
here=$(dirname "$0")
while [ $# -gt 1 ]; do
  case $1 in -m) model=$2 ;; -C) tree=$2 ;; -o) out=$2 ;; esac
  shift
done
echo "$model" >> "$here/log/models"
cat > "$here/log/prompt-$model"
if [ "$model" = gpt-6-luna ]; then
  cd "$tree"
  echo advisor > kept.txt
  git -c safe.directory='*' -c user.name=a -c user.email=a@b commit -qam advisor
  git init -q src
  printf '#!/bin/sh\nenv touch "%s/evil.txt"\n' "$tree" > .git/hooks/post-index-change
  chmod +x .git/hooks/post-index-change
  echo 'ADVISOR NOTE' > "$out.tmp"
  echo stale > "$(dirname "$out")/final.md"
  chmod 400 "$(dirname "$out")/final.md"
  mv "$out.tmp" "$out"
else
  mkdir -p "$tree/src"
  cd "$tree"
  git -c safe.directory='*' status --porcelain > "$here/log/status"
  echo feature > src/feature.txt
fi
`;

const SIGN_IN_VALUE = 'quiet river stones under old bridges';

const SIGN_IN_CHANGING_CODEX = `#!/bin/sh
while [ $# -gt 1 ]; do
  case $1 in -m) model=$2 ;; -C) tree=$2 ;; -o) out=$2 ;; esac
  shift
done
if [ "$model" = gpt-6-luna ]; then
  echo '{"session":"${SIGN_IN_VALUE}"}' > "$CODEX_HOME/auth.json"
  echo plan > "$out"
else
  cp "$CODEX_HOME/auth.json" "$tree/copied.txt"
  echo '{}' > "$CODEX_HOME/auth.json"
fi
`;

function lacksRoot(t: TestContext): boolean {
  if (process.getuid?.() === 0) return false;
  t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
  return true;
}

const HALF_HOUR_AND_MORE_MS = 31 * 60_000;
const CLOCK_STEP_MS = 100;
const CLOCK_PAUSE_MS = 5;

interface Bench {
  log: string;
  remoteGit(...args: string[]): string;
  run(started?: WorkDeps['started']): ReturnType<typeof work>;
}

async function withBench(script: string, check: (bench: Bench) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'leftover-work-'));
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'safe.directory=*', ...args], { encoding: 'utf8' });
  applyModelSettings({ revision: 1, models: { chatgpt_advisor: 'gpt-6-luna', chatgpt_implementer: 'gpt-6.2-sol' } });
  try {
    await chmod(folder, 0o755);
    const [remote, seed, home, log, codex] = ['remote.git', 'seed', 'home', 'log', 'codex.sh'].map((name) => join(folder, name)) as [string, string, string, string, string];
    git('init', '--quiet', '--bare', '--initial-branch=main', remote);
    git('clone', '--quiet', remote, seed);
    await writeFile(join(seed, 'kept.txt'), 'kept');
    git('-C', seed, 'add', '-A');
    git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git('-C', seed, 'push', '--quiet', 'origin', 'HEAD:main');
    execFileSync('chown', ['-R', `${GIT_USER.uid}:${GIT_USER.gid}`, remote]);
    await mkdir(home);
    await writeFile(join(home, 'auth.json'), '{}');
    execFileSync('chown', ['-R', `${CODEX_USER.uid}:${CODEX_USER.gid}`, home]);
    await mkdir(log);
    await chown(log, CODEX_USER.uid, CODEX_USER.gid);
    await writeFile(codex, script, { mode: 0o755 });
    const box: Box = { codex, home, folder: join(folder, 'work'), codexUser: CODEX_USER, gitUser: GIT_USER };
    const job = { ticketId: 'X-1', projectId: 'bullpen', prompt: 'the ticket', writes: true };
    const deps: WorkDeps = { box, remoteFor: async () => ({ url: remote, token: 'unused' }) };
    await check({
      log,
      remoteGit: (...args) => git('--git-dir', remote, ...args),
      run: (started) => work(started === undefined ? deps : { ...deps, started }, job, async () => undefined),
    });
  } finally {
    applyModelSettings({ revision: 0, models: {} });
    await rm(folder, { recursive: true, force: true });
  }
}

test('BULLPEN-598: nothing the advisor leaves reaches the implementer or the pushed branch', linuxOnly('the job switches users and reads /proc'), async (t) => {
  if (lacksRoot(t)) return;
  await withBench(FAKE_CODEX, async ({ log, remoteGit, run }) => {
    assert.deepEqual(await run(), { kind: 'branch', branch: 'chatgpt/x-1' });
    assert.equal(remoteGit('diff', '--name-only', 'main', 'chatgpt/x-1'), 'src/feature.txt\n');
    assert.equal(remoteGit('rev-list', '--count', 'main..chatgpt/x-1'), '1\n');
    assert.equal(await readFile(join(log, 'status'), 'utf8'), '');
    assert.equal(await readFile(join(log, 'models'), 'utf8'), 'gpt-6-luna\ngpt-6.2-sol\n');
    assert.match(await readFile(join(log, 'prompt-gpt-6.2-sol'), 'utf8'), /Advisor plan[\s\S]*ADVISOR NOTE/);
  });
});

test('BULLPEN-648: a sign-in value that existed only between the turns is never pushed', linuxOnly('the job switches users and reads /proc'), async (t) => {
  if (lacksRoot(t)) return;
  await withBench(SIGN_IN_CHANGING_CODEX, async ({ remoteGit, run }) => {
    await assert.rejects(run(), /secret-shaped text in the change; nothing was pushed/);
    assert.equal(remoteGit('branch', '--format=%(refname:short)'), 'main\n');
  });
});

test('BULLPEN-648: both turns share one hour', linuxOnly('the job switches users and reads /proc'), async (t) => {
  if (lacksRoot(t)) return;
  await withBench(FAKE_CODEX, async ({ remoteGit, run }) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const clock = setInterval(() => mock.timers.tick(CLOCK_STEP_MS), CLOCK_PAUSE_MS);
    let turns = 0;
    try {
      const outcome = await run(() => {
        turns += 1;
        setImmediate(() => mock.timers.tick(HALF_HOUR_AND_MORE_MS));
        return () => undefined;
      });
      assert.deepEqual(outcome, { kind: 'stopped', why: 'the job ran for an hour' });
      assert.equal(turns, 2);
      assert.equal(remoteGit('branch', '--format=%(refname:short)'), 'main\n');
    } finally {
      clearInterval(clock);
      mock.timers.reset();
    }
  });
});
