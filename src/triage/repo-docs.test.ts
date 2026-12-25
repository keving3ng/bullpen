import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '../config.js';
import { createCoordExec } from '../coordinator/coord-exec.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { linuxOnly } from '../linux-only.js';
import { createRepoDocsReader, DOC_READ_BYTES, readDocCommand, READ_DOC_SCRIPT } from './repo-docs.js';

const PROJECTS: ProjectConfig[] = [{
  name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'https://example.invalid/overpour.git',
  deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] },
  testCommand: ['npm', 'test'], healthUrl: 'https://example.invalid/',
}];

test('docs are read as coord through a script that refuses symlinks and paths outside the repo', () => {
  assert.deepEqual(readDocCommand('/data/repos/overpour/README.md', '/data/repos/overpour'), ['timeout', '5', 'sh', '-c', READ_DOC_SCRIPT, 'sh', '/data/repos/overpour/README.md', '/data/repos/overpour']);
  assert.match(READ_DOC_SCRIPT, new RegExp(`head -c ${DOC_READ_BYTES}`));
});

test('a managed project gets its README and AGENTS from the local clone; a missing one is left out', async () => {
  const commands: string[][] = [];
  const exec: CoordExec = async (args) => {
    commands.push(args);
    const path = args[args.length - 2] ?? '';
    if (path.endsWith('AGENTS.md')) return { code: 1, stdout: '', stderr: 'No such file' };
    return { code: 0, stdout: '# Overpour', stderr: '' };
  };
  const docs = await createRepoDocsReader({ exec, dataDir: '/data', projects: PROJECTS, isRepoBusy: () => false })('pour');
  assert.deepEqual(docs, [{ name: 'README.md', text: '# Overpour' }]);
  assert.deepEqual(commands.map((args) => args[args.length - 2]), ['/data/repos/overpour/README.md', '/data/repos/overpour/AGENTS.md']);
});

test('the real script reads a plain doc and refuses a symlink, a FIFO and a file outside the repo', linuxOnly('the doc reader runs under the GNU timeout command'), async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-docs-'));
  const repo = join(dataDir, 'repos', 'overpour');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(dataDir, 'secret'), 'root-only secret');
  const exec = createCoordExec(undefined);
  const read = createRepoDocsReader({ exec, dataDir, projects: PROJECTS, isRepoBusy: () => false });
  writeFileSync(join(repo, 'README.md'), '# Overpour');
  symlinkSync(join(dataDir, 'secret'), join(repo, 'AGENTS.md'));
  assert.deepEqual(await read('pour'), [{ name: 'README.md', text: '# Overpour' }]);
  const fifoRepo = join(dataDir, 'fifo');
  mkdirSync(fifoRepo);
  execFileSync('mkfifo', [join(fifoRepo, 'README.md')]);
  assert.notEqual((await exec(readDocCommand(join(fifoRepo, 'README.md'), fifoRepo), '/')).code, 0);
  assert.notEqual((await exec(readDocCommand(join(dataDir, 'secret'), repo), '/')).code, 0);
});

test('a project Bullpen does not manage has no docs and reads nothing', async () => {
  let called = false;
  const exec: CoordExec = async () => {
    called = true;
    return { code: 0, stdout: 'x', stderr: '' };
  };
  assert.deepEqual(await createRepoDocsReader({ exec, dataDir: '/data', projects: PROJECTS, isRepoBusy: () => false })('infra'), []);
  assert.equal(called, false);
});

test('a clone with an active coordinator run is not read', async () => {
  let called = false;
  const exec: CoordExec = async () => {
    called = true;
    return { code: 0, stdout: 'x', stderr: '' };
  };
  const busy: string[] = [];
  const read = createRepoDocsReader({ exec, dataDir: '/data', projects: PROJECTS, isRepoBusy: (name) => { busy.push(name); return true; } });
  assert.deepEqual(await read('pour'), []);
  assert.deepEqual(busy, ['overpour']);
  assert.equal(called, false);
});
