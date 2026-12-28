import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient, WorkbenchError } from './clients/workbench.js';
import type { KevinHoldClient, WorkbenchClient } from './clients/workbench.js';
import { liftedVersion, recordKevinHold, STOP_ACTION } from './kevin-hold.js';

const TICKET = { id: 'T-1', project_id: 'p', title: 't', description: '', acceptance: '', status: 'blocked', version: 9, labels: [], priority: 2 };

function client(status: number, approveToken: string | undefined): { wb: WorkbenchClient; calls: Array<[string, string | undefined, unknown]> } {
  const calls: Array<[string, string | undefined, unknown]> = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string>;
    calls.push([new URL(String(url)).pathname, headers['authorization'] ?? headers['Authorization'], JSON.parse(String(init?.body))]);
    return new Response(JSON.stringify(TICKET), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const approval = approveToken === undefined ? {} : { approveToken };
  return { wb: createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen', fetch: fetchFn, token: 'agent-token', kevinTelegramId: '42', ...approval }), calls };
}

test('BENCH-309: a hold is placed and lifted with the approve token and Kevin\'s Telegram id', async () => {
  const { wb, calls } = client(200, 'approve-token');
  assert.equal(await wb.kevinHold?.place('T-1', 'Run stopped: no', STOP_ACTION), true);
  assert.equal(await liftedVersion(wb, { id: 'T-1', version: 8 }), 9);
  assert.deepEqual(calls.map(([path, auth]) => [path, auth]), [['/api/boardroom/holds', 'Bearer approve-token'], ['/api/boardroom/holds/lift', 'Bearer approve-token']]);
  assert.deepEqual(calls.map(([, , body]) => body), [
    { task_id: 'T-1', reason: 'Run stopped: no', action: STOP_ACTION, telegram_user_id: '42' },
    { task_id: 'T-1', version: 8, telegram_user_id: '42' },
  ]);
});

for (const status of [403, 404]) {
  test(`BENCH-309: a Workbench that answers ${status} to a hold leaves the caller its own write`, async () => {
    const { wb } = client(status, 'approve-token');
    assert.equal(await wb.kevinHold?.place('T-1', 'x', STOP_ACTION), false);
    assert.equal(await liftedVersion(wb, { id: 'T-1', version: 8 }), 8);
  });
}

test('BENCH-309: without the approve token there is no hold client, and any other failure is not swallowed', async () => {
  assert.equal(client(200, undefined).wb.kevinHold, undefined);
  await assert.rejects(client(500, 'approve-token').wb.kevinHold?.place('T-1', 'x', STOP_ACTION) ?? Promise.resolve(), WorkbenchError);
});

function holdClient(placed: boolean): KevinHoldClient {
  return { place: async () => placed, lift: async (_id, version) => version };
}

for (const [name, kevinHold, refuseUser, owners] of [
  ['the hold is recorded', holdClient(true), false, []],
  ['the hold is unavailable', holdClient(false), false, ['user']],
  ['there is no hold client and user blockers are refused', undefined, true, ['user', 'agent']],
] as const) {
  test(`BENCH-309: a stop is never lost when ${name}`, async () => {
    const written: string[] = [];
    await recordKevinHold({ kevinHold, ticketId: 'T-1', reason: 'r', action: STOP_ACTION, write: async (blocker) => {
      const { owner } = blocker['resolution'] as { owner: string };
      written.push(owner);
      if (refuseUser && owner === 'user') throw new WorkbenchError('refused', 403);
    } });
    assert.deepEqual(written, owners);
  });
}
