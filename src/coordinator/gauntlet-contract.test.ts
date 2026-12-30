import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createWorkbenchClient } from '../clients/workbench.js';
import { openFindings } from './gauntlet.js';

const FIXTURE = new URL('../../test/fixtures/workbench-gauntlet-comment.json', import.meta.url);
const HEAD = { repo: 'keving3ng/overpour', number: 7, headSha: 'a'.repeat(40) };

test('BENCH-419: a comment as Workbench returns it for a signed-in gauntlet is read as findings', async () => {
  const captured = readFileSync(FIXTURE, 'utf8');
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: async () => new Response(captured) });
  const comments = await client.listComments('TST-1', 10);
  assert.match(openFindings(comments, HEAD)?.body ?? '', /The retry loses the cause/);
});
