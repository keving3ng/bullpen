import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient, WorkbenchError } from './clients/workbench.js';
import type { KevinHoldClient, WorkbenchClient } from './clients/workbench.js';
import { AGENT_STOP_ACTION, isKevinsBlocker, KEVIN_ACTION, recordKevinHold, STOP_ACTION, TAP_ACTION, writeLifted } from './kevin-hold.js';
import { kevinCloses } from './leon/kevin-words.js';
import type { TurnOrigin } from './leon/turn-context.js';

const TICKET = { id: 'T-1', project_id: 'p', title: 't', description: '', acceptance: '', status: 'blocked', version: 9, labels: [], priority: 2 };

function client(status: number, approveToken: string | undefined): { wb: WorkbenchClient; calls: Array<[string, string | undefined, unknown]> } {
  const calls: Array<[string, string | undefined, unknown]> = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string>;
    calls.push([new URL(String(url)).pathname, headers['authorization'] ?? headers['Authorization'], JSON.parse(String(init?.body))]);
    return new Response(JSON.stringify(TICKET), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const approval = approveToken === undefined ? {} : { approveToken };
  return { wb: createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen', fetch: fetchFn, token: 'agent-token', retryDelaysMs: [0, 0], kevinTelegramId: '42', ...approval }), calls };
}

test('BENCH-309: a hold is placed and lifted with the approve token and Kevin\'s Telegram id', async () => {
  const { wb, calls } = client(200, 'approve-token');
  assert.equal(await wb.kevinHold?.place('T-1', 'Run stopped: no', STOP_ACTION), true);
  assert.equal(await wb.kevinHold?.lift('T-1', 8), 9);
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
    assert.equal(await wb.kevinHold?.lift('T-1', 8), 8);
  });
}

test('BENCH-309: without the approve token there is no hold client', () => {
  assert.equal(client(200, undefined).wb.kevinHold, undefined);
});

for (const [name, status, attempts] of [['a server error is retried', 500, 3], ['a conflict is not retried', 409, 1]] as const) {
  test(`BENCH-309: when ${name} and the hold is still not recorded, the caller keeps its own write`, async () => {
    const { wb, calls } = client(status, 'approve-token');
    assert.equal(await wb.kevinHold?.place('T-1', 'x', STOP_ACTION), false);
    assert.equal(calls.length, attempts);
  });
}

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

test('BENCH-309: a write that fails after the lift puts the hold back with its reason and action', async () => {
  const placed: unknown[] = [];
  const kevinHold: KevinHoldClient = { place: async (...args) => { placed.push(args); return true; }, lift: async (_id, version) => version + 1 };
  const state = { ticket: { ...TICKET, projectId: 'p', createdBy: 'human', kevinHeld: true as const }, blocker: { cause: 'user_input', reason: 'Run stopped: no', resolutionAction: STOP_ACTION } };
  const neverHeld = { ...state, ticket: { ...state.ticket, kevinHeld: undefined } };
  await assert.rejects(writeLifted({ kevinHold }, neverHeld as never, async () => { throw new WorkbenchError('refused', 409); }), /refused/);
  assert.deepEqual(placed, [], 'a ticket that was not held never gains a hold from a failed write');
  await assert.rejects(writeLifted({ kevinHold }, state, async () => { throw new WorkbenchError('refused', 409); }), /refused/);
  assert.deepEqual(placed, [['T-1', 'Run stopped: no', STOP_ACTION]]);
  assert.equal(await writeLifted({ kevinHold }, state, async (version) => version), 10);
  assert.equal(placed.length, 1);
});

test('BENCH-309: former Kevin blockers still read as his, and Leon\'s own stop does not', () => {
  for (const action of [STOP_ACTION, KEVIN_ACTION, TAP_ACTION]) assert.equal(isKevinsBlocker({ resolutionOwner: 'agent', resolutionAction: action }), true, action);
  assert.equal(isKevinsBlocker({ resolutionOwner: 'agent', resolutionAction: AGENT_STOP_ACTION }), false);
});

const typed = (text: string): TurnOrigin => ({ kind: 'kevin_telegram', messageId: 1, text });

for (const [origin, said] of [
  [typed('cancel BENCH-1'), true],
  [typed('yes please drop BENCH-1 now'), true],
  [typed('what is BENCH-1?'), false],
  [typed("don't cancel BENCH-1"), false],
  [typed('cancel BENCH-1 tomorrow'), false],
  [typed('cancel BENCH-1 and BENCH-2'), false],
  [typed('BENCH-1 looks stuck'), false],
  [{ ...typed('Cancel it'), tapped: true, answered: { tickets: ['BENCH-1'], option: 'Cancel it', closes: 'cancelled' } }, true],
  [{ ...typed('Cancel it'), tapped: true, answered: { tickets: ['BENCH-2'], option: 'Cancel it', closes: 'cancelled' } }, false],
  [{ kind: 'heartbeat' }, false],
] as Array<[TurnOrigin, boolean]>) {
  test(`BENCH-309: only an explicit close counts as Kevin's: ${JSON.stringify(origin)}`, () => {
    assert.equal(kevinCloses(origin, 'cancelled', 'BENCH-1'), said);
  });
}
