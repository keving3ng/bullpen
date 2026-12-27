import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { linuxOnly } from '../linux-only.js';
import { applyModelSettings } from '../model-roles.js';
import type { Box } from './users.js';
import { work } from './work.js';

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

test('BULLPEN-598: nothing the advisor leaves reaches the implementer or the pushed branch', linuxOnly('the job switches users and reads /proc'), async () => {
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
    await writeFile(codex, FAKE_CODEX, { mode: 0o755 });
    const box: Box = { codex, home, folder: join(folder, 'work'), codexUser: CODEX_USER, gitUser: GIT_USER };
    const job = { ticketId: 'X-1', projectId: 'bullpen', prompt: 'the ticket', writes: true };
    const outcome = await work({ box, remoteFor: async () => ({ url: remote, token: 'unused' }) }, job, async () => undefined);
    assert.deepEqual(outcome, { kind: 'branch', branch: 'chatgpt/x-1' });
    assert.equal(git('--git-dir', remote, 'diff', '--name-only', 'main', 'chatgpt/x-1'), 'src/feature.txt\n');
    assert.equal(git('--git-dir', remote, 'rev-list', '--count', 'main..chatgpt/x-1'), '1\n');
    assert.equal(await readFile(join(log, 'status'), 'utf8'), '');
    assert.equal(await readFile(join(log, 'models'), 'utf8'), 'gpt-6-luna\ngpt-6.2-sol\n');
    assert.match(await readFile(join(log, 'prompt-gpt-6.2-sol'), 'utf8'), /Advisor plan[\s\S]*ADVISOR NOTE/);
  } finally {
    applyModelSettings({ revision: 0, models: {} });
    await rm(folder, { recursive: true, force: true });
  }
});
