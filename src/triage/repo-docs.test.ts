import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectConfig } from '../config.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { createRepoDocsReader, DOC_READ_BYTES, readDocCommand } from './repo-docs.js';

const PROJECTS: ProjectConfig[] = [{
  name: 'overpour', workbenchProject: 'pour', repo: 'https://example.invalid/overpour.git',
  testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: 'https://example.invalid/',
}];

test('docs are read as coord with head -c, never followed or run', () => {
  assert.deepEqual(readDocCommand('/data/repos/overpour/README.md'), ['head', '-c', String(DOC_READ_BYTES), '--', '/data/repos/overpour/README.md']);
});

test('a managed project gets its README and AGENTS from the local clone; a missing one is left out', async () => {
  const commands: string[][] = [];
  const exec: CoordExec = async (args) => {
    commands.push(args);
    const path = args[args.length - 1] ?? '';
    if (path.endsWith('AGENTS.md')) return { code: 1, stdout: '', stderr: 'No such file' };
    return { code: 0, stdout: '# Overpour', stderr: '' };
  };
  const docs = await createRepoDocsReader({ exec, dataDir: '/data', projects: PROJECTS })('pour');
  assert.deepEqual(docs, [{ name: 'README.md', text: '# Overpour' }]);
  assert.deepEqual(commands.map((args) => args[args.length - 1]), ['/data/repos/overpour/README.md', '/data/repos/overpour/AGENTS.md']);
});

test('a project Bullpen does not manage has no docs and reads nothing', async () => {
  let called = false;
  const exec: CoordExec = async () => {
    called = true;
    return { code: 0, stdout: 'x', stderr: '' };
  };
  assert.deepEqual(await createRepoDocsReader({ exec, dataDir: '/data', projects: PROJECTS })('infra'), []);
  assert.equal(called, false);
});
