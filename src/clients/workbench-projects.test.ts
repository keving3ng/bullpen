import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkbenchProjectSaver } from './workbench-projects.js';

const PROJECT = { id: 'proto', name: 'Proto', description: 'Does a thing', repoUrl: 'https://github.com/x/proto' };

test('BULLPEN-604: saving an existing project updates it after the 409', async () => {
  const calls: string[] = [];
  const save = createWorkbenchProjectSaver({
    baseUrl: 'http://wb/', agent: 'leon', token: undefined,
    fetch: (url, init) => {
      calls.push(`${String(init?.method)} ${String(url)}`);
      return Promise.resolve(new Response('{}', { status: init?.method === 'POST' ? 409 : 200 }));
    },
  });
  await save(PROJECT);
  assert.deepEqual(calls, ['POST http://wb/api/projects', 'PATCH http://wb/api/projects/proto']);
});

test('BULLPEN-604: a refused save still throws', async () => {
  const save = createWorkbenchProjectSaver({ baseUrl: 'http://wb', agent: 'leon', token: undefined, fetch: () => Promise.resolve(new Response('{}', { status: 403 })) });
  await assert.rejects(save(PROJECT), /HTTP 403/);
});
