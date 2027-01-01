import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchAskClient, createWorkbenchAuditWriter, createWorkbenchAuthInfoReader, createWorkbenchClient, createWorkbenchHistoryReader, createWorkbenchQuestionCheckClient, createWorkbenchRunReporter, createWorkbenchUsageRowPoster, WorkbenchError } from './workbench.js';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  hasSignal: boolean;
}

const TASK_JSON = {
  id: 'T-1',
  project_id: 'pour',
  title: 'Title',
  description: 'Desc',
  acceptance: 'Accept',
  status: 'ready',
  version: 3,
  labels: ['a'],
  priority: 1,
};

function makeFake(status: number, payload: unknown): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: raw === undefined ? undefined : JSON.parse(raw),
      hasSignal: init?.signal instanceof AbortSignal,
    });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

function clientWith(fake: { fetch: typeof fetch }): ReturnType<typeof createWorkbenchClient> {
  return createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch });
}

test('BULLPEN-287: malformed labels cannot look like an empty Workbench approval scope, in any project', async () => {
  for (const project of ['bench', 'bullpen', 'agentconfig', 'overpour']) {
    for (const labels of [undefined, ['security', null]]) {
      const fake = makeFake(200, { items: [{ ...TASK_JSON, project_id: project, labels }] });
      assert.equal((await clientWith(fake).listReady(project))[0]?.labelsUnreadable, true, `${project} ${String(labels)}`);
    }
  }
});

test('BULLPEN-297: the history reader follows `more`, not the page size Workbench happens to use', async () => {
  const urls: string[] = [];
  const pages = [{ items: [{ id: 1 }], next_cursor: 1, more: true }, { items: [{ id: 2 }], next_cursor: 2, more: false }];
  const fetch = (async (input: string | URL | Request): Promise<Response> => {
    urls.push(String(input));
    return new Response(JSON.stringify(pages[urls.length - 1]), { status: 200 });
  }) as typeof globalThis.fetch;
  const reader = createWorkbenchHistoryReader({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch });
  assert.deepEqual(await reader.listEvents(), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(urls, ['http://wb.test/api/events?after=0&limit=500', 'http://wb.test/api/events?after=1&limit=500']);
});

test('BULLPEN-297: an event page that does not say whether more follow is an error, never a short history', async () => {
  const reader = createWorkbenchHistoryReader({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: makeFake(200, { items: [] }).fetch });
  await assert.rejects(reader.listEvents(), /whether more follow/);
});

test('listReady requests ready tasks for the project and maps fields', async () => {
  const fake = makeFake(200, { items: [TASK_JSON] });
  const tickets = await clientWith(fake).listReady('pour');
  const call = fake.calls[0];
  assert.equal(call?.method, 'GET');
  assert.equal(call?.url, 'http://wb.test/api/tasks?project_id=pour&status=ready&limit=500&offset=0');
  assert.equal(call?.headers['X-Agent'], 'bullpen-leon');
  assert.equal(call?.headers['Authorization'], undefined);
  assert.equal(call?.hasSignal, true);
  assert.deepEqual(tickets[0], {
    id: 'T-1', projectId: 'pour', title: 'Title', description: 'Desc', acceptance: 'Accept', status: 'ready', version: 3, labels: ['a'], priority: 1, createdBy: '', createdByAuthenticated: false, createdAt: undefined, blockedBy: [], dependsOn: [], heldForHumanMissing: true, externalSource: false,
  });
});

test('ticket priority is the Workbench integer 0–3; anything else reads as 2', async () => {
  for (const [raw, expected] of [[0, 0], [3, 3], [undefined, 2], [4, 2], [-1, 2], [1.5, 2], ['1', 2]] as const) {
    const ticket = await clientWith(makeFake(200, { ...TASK_JSON, priority: raw })).getTicket('T-1');
    assert.equal(ticket.priority, expected, `priority ${String(raw)}`);
  }
});

test('createTicket POSTs snake_case body with idempotency_key', async () => {
  const fake = makeFake(201, TASK_JSON);
  await clientWith(fake).createTicket({
    projectId: 'pour', title: 'Title', description: 'Desc', acceptance: 'Accept', labels: ['a'], status: 'needs_spec', idempotencyKey: 'key-1',
  });
  const call = fake.calls[0];
  assert.equal(call?.method, 'POST');
  assert.equal(call?.url, 'http://wb.test/api/tasks');
  assert.equal(call?.headers['Content-Type'], 'application/json');
  assert.deepEqual(call?.body, {
    project_id: 'pour', title: 'Title', description: 'Desc', acceptance: 'Accept', labels: ['a'], status: 'needs_spec', idempotency_key: 'key-1',
  });
});

test('updateTicket PATCHes with version and claim token header', async () => {
  const fake = makeFake(200, TASK_JSON);
  await clientWith(fake).updateTicket('T-1', 3, { status: 'review' }, 'tok');
  const call = fake.calls[0];
  assert.equal(call?.method, 'PATCH');
  assert.equal(call?.url, 'http://wb.test/api/tasks/T-1');
  assert.equal(call?.headers['X-Claim-Token'], 'tok');
  assert.deepEqual(call?.body, { status: 'review', version: 3 });
});

test('updateTicket omits claim token header when not given', async () => {
  const fake = makeFake(200, TASK_JSON);
  await clientWith(fake).updateTicket('T-1', 3, { status: 'review' });
  assert.equal(fake.calls[0]?.headers['X-Claim-Token'], undefined);
});

test('claim returns claimToken from claim_token and the ticket', async () => {
  const fake = makeFake(200, { ...TASK_JSON, claim_token: 'secret-claim' });
  const result = await clientWith(fake).claim('T-1', 1800);
  assert.equal(result.claimToken, 'secret-claim');
  assert.equal(result.ticket.id, 'T-1');
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks/T-1/claim');
  assert.deepEqual(fake.calls[0]?.body, { lease_seconds: 1800 });
  await clientWith(fake).claim('T-1', 120, 'answer lost');
  assert.deepEqual(fake.calls[1]?.body, { lease_seconds: 120, reason: 'answer lost' }, 'BULLPEN-188: a recovery claim carries its reason');
});

test('claim without a claim_token in the response throws', async () => {
  const fake = makeFake(200, TASK_JSON);
  await assert.rejects(clientWith(fake).claim('T-1', 1800), WorkbenchError);
});

test('heartbeat sends claim token header', async () => {
  const fake = makeFake(200, TASK_JSON);
  await clientWith(fake).heartbeat('T-1', 'tok');
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks/T-1/heartbeat');
  assert.equal(fake.calls[0]?.method, 'POST');
  assert.equal(fake.calls[0]?.headers['X-Claim-Token'], 'tok');
});

test('heartbeat 409 surfaces as WorkbenchError with status 409 and code', async () => {
  const fake = makeFake(409, { error: 'claim lost', code: 'claim_lost' });
  await assert.rejects(clientWith(fake).heartbeat('T-1', 'tok'), (error: unknown) => {
    assert.ok(error instanceof WorkbenchError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'claim_lost');
    assert.ok(error.message.includes('claim lost'));
    return true;
  });
});

test('release with a blocker parks the ticket as blocked', async () => {
  const fake = makeFake(200, {});
  const blocker = { cause: 'user_input', reason: 'stopped', resolution: { owner: 'user', action: 'resume' } };
  await clientWith(fake).release('T-1', 'tok', 'stopped', blocker);
  const sent = { ...blocker, resolution: { ...blocker.resolution, user_action: 'resume' } };
  assert.deepEqual(fake.calls[0]?.body, { reason: 'stopped', to_status: 'blocked', blocker: sent });
});

test('listReady reads whether a ticket came from outside', async () => {
  const items = [{ ...TASK_JSON, source: { external: true } }, { ...TASK_JSON, source: { source: 'github', repository: 'someone/else' } }, { ...TASK_JSON, source: {} }];
  const tickets = await clientWith(makeFake(200, { items })).listReady('pour');
  assert.deepEqual(tickets.map((ticket) => ticket.externalSource), [true, true, false]);
});

test('SITE-94: listReady and getTicket carry Workbench\'s dispatch hold', async () => {
  const hold = { code: 'initiative_hold', initiative_id: 'MS-1', reason: 'MS-1 is on a dispatch hold while it is planned' };
  const items = [{ ...TASK_JSON, dispatch_hold: hold }, { ...TASK_JSON, dispatch_hold: null }, TASK_JSON];
  const tickets = await clientWith(makeFake(200, { items })).listReady('pour');
  assert.deepEqual(tickets.map((ticket) => ticket.dispatchHold), [hold.reason, undefined, undefined]);
  assert.equal((await clientWith(makeFake(200, { ...TASK_JSON, dispatch_hold: hold })).getTicket('T-1')).dispatchHold, hold.reason);
});

test('BULLPEN-652: getTicket carries the decisions Workbench recorded as Kevin\'s', async () => {
  const decisions = [{ id: 'BR-1', what: 'Drop the flag?', outcome: 'yes' }, { what: 3, outcome: 'yes' }];
  assert.deepEqual((await clientWith(makeFake(200, { ...TASK_JSON, decisions })).getTicket('T-1')).decisions, [{ what: 'Drop the flag?', outcome: 'yes' }]);
});

test('BULLPEN-652: decisions that cannot be read whole are marked unreadable, never read as none', async () => {
  const cases: Array<[string, object, true | undefined]> = [
    ['none', { decisions: [] }, undefined],
    ['missing', {}, true],
    ['not a list', { decisions: null }, true],
    ['one malformed', { decisions: [{ what: 'Drop?', outcome: null }] }, true],
  ];
  for (const [name, extra, unreadable] of cases) {
    assert.equal((await clientWith(makeFake(200, { ...TASK_JSON, ...extra })).getTicket('T-1')).decisionsUnreadable, unreadable, name);
  }
});

test('BULLPEN-652: a recorded decision says whether it closes and marks a cut-off answer', async () => {
  const fake = makeFake(200, {});
  const client = createWorkbenchAskClient({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: fake.fetch, token: 'approve-1' });
  await client.recordDecision('T-1', 'Ship?', `yes ${'x'.repeat(300)}`, '42', false);
  const body = fake.calls[0]?.body as { outcome: string; closes: boolean };
  assert.deepEqual([body.closes, body.outcome.length, body.outcome.endsWith('…')], [false, 200, true]);
});

test('release posts reason with claim token', async () => {
  const fake = makeFake(200, TASK_JSON);
  await clientWith(fake).release('T-1', 'tok', 'done here');
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks/T-1/release');
  assert.equal(fake.calls[0]?.headers['X-Claim-Token'], 'tok');
  assert.deepEqual(fake.calls[0]?.body, { reason: 'done here' });
});

test('BULLPEN-214: a read or a claim that times out is retried within the budget; a claim Workbench shows taken, a comment or a refused answer is tried once', async () => {
  type Call = (client: ReturnType<typeof createWorkbenchClient>) => Promise<unknown>;
  const claim: Call = (c) => c.claim('T-1', 1800);
  const cases: Array<[string, number, number, Call, number, boolean, boolean]> = [
    ['a claim recovers after a timeout while Workbench shows the ticket Ready and unclaimed', 1, 200, claim, 2, true, false], ['a claim gives up after three tries', 99, 200, claim, 3, false, false],
    ['listing recovers after one', 1, 200, (c) => c.listTasks('pour', 'active'), 2, true, false], ['read gives up after three tries', 99, 200, (c) => c.getTicket('T-1'), 3, false, false],
    ['a claim is not retried once Workbench shows it claimed (the first try may hold the lease)', 2, 200, claim, 1, false, true], ['a comment is not retried', 99, 200, (c) => c.comment('T-1', 'x'), 1, false, false], ['a refused claim is not retried', 0, 409, claim, 1, false, false],
    ['a claim refused after a lost answer is reported as unreachable, so the caller checks whether it landed', 1, 409, claim, 2, false, false],
  ];
  for (const [name, timeouts, status, call, tries, succeeds, claimActive] of cases) {
    let calls = 0;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      if (call === claim && init?.method === 'GET') return new Response(JSON.stringify({ ...TASK_JSON, claim_active: claimActive }), { status: 200 });
      if ((calls += 1) <= timeouts) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return new Response(JSON.stringify({ ...TASK_JSON, claim_token: 'tok', items: [] }), { status });
    }) as typeof fetch;
    const result = call(createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch: fetchFn, retryDelaysMs: [0, 0] }));
    if (succeeds) await result; else await assert.rejects(result, (error: unknown) => error instanceof WorkbenchError && (status !== 200 || (error.status === 0 && /timeout/.test(error.message))), name);
    assert.equal(calls, tries, name);
  }
});

test('createDocument posts a proposal and returns id, version and revision; submitDocument submits that version (BULLPEN-163, BENCH-145)', async () => {
  const fake = makeFake(201, { id: 'DOC-9', version: 1, revision: 2, title: 'x' });
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test/', agent: 'bullpen-audit', fetch: fake.fetch });
  const doc = await client.createDocument({ projectId: 'bullpen', kind: 'proposal', title: 'Audit', content: '# Audit' });
  assert.deepEqual(doc, { id: 'DOC-9', version: 1, revision: 2 });
  await client.submitDocument('DOC-9', 1, 2);
  assert.deepEqual(fake.calls.map((call) => [call.method, call.url, call.body]), [
    ['POST', 'http://wb.test/api/documents', { project_id: 'bullpen', kind: 'proposal', title: 'Audit', content: '# Audit' }],
    ['POST', 'http://wb.test/api/documents/DOC-9/reviews', { action: 'submit', version: 1, revision: 2, review_reason: 'proposal_review' }],
  ]);
  assert.equal(fake.calls[0]?.headers['X-Agent'], 'bullpen-audit');
  await client.createDocument({ projectId: 'bullpen', kind: 'proposal', title: 'Audit', content: 'x', task: { id: 'BULLPEN-76', claimToken: 'claim-76' } });
  await client.submitDocument('DOC-9', 1, 2, { routine: true, claimToken: 'claim-76' });
  assert.equal((fake.calls[2]?.body as Record<string, unknown> | undefined)?.['task_id'], 'BULLPEN-76', 'BULLPEN-483: Workbench can check the ticket behind the document');
  assert.deepEqual(fake.calls.map((call) => call.headers['X-Claim-Token']), [undefined, undefined, 'claim-76', 'claim-76']);
});

test('BULLPEN-335: submitDocument sends a routine document with routine true and no review_reason; any other document keeps its review (BULLPEN-299)', async () => {
  const fake = makeFake(200, { id: 'DOC-9', version: 2, revision: 2 });
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-audit', fetch: fake.fetch });
  await client.submitDocument('DOC-9', 1, 2);
  await client.submitDocument('DOC-9', 1, 2, { routine: false });
  await client.submitDocument('DOC-9', 1, 2, { routine: true });
  assert.deepEqual(fake.calls.map((call) => call.body), [
    { action: 'submit', version: 1, revision: 2, review_reason: 'proposal_review' },
    { action: 'submit', version: 1, revision: 2, review_reason: 'proposal_review' },
    { action: 'submit', version: 1, revision: 2, routine: true },
  ]);
});

test('createDocument rejects a response without id, version or revision', async () => {
  const fake = makeFake(201, { id: 'DOC-9', version: 1 });
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch: fake.fetch });
  await assert.rejects(
    client.createDocument({ projectId: 'bullpen', kind: 'proposal', title: 'Audit', content: 'x' }),
    (error: unknown) => error instanceof WorkbenchError && error.status === 502,
  );
});

test('listProjects GETs every Workbench project and keeps id, name and status (a missing status reads as active)', async () => {
  const fake = makeFake(200, { items: [{ id: 'pour', name: 'Overpour', locations: {} }, { id: 'infra', name: 'Infra', status: 'paused' }, { id: 'old', name: 'Old', status: 'archived' }] });
  const projects = await clientWith(fake).listProjects();
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/projects');
  assert.deepEqual(projects, [{ id: 'pour', name: 'Overpour', status: 'active' }, { id: 'infra', name: 'Infra', status: 'paused' }, { id: 'old', name: 'Old', status: 'archived' }]);
});

test('listTasks maps created_at, claim_active, work_type and upper-cases depends_on', async () => {
  const raw = { ...TASK_JSON, status: 'needs_spec', created_at: 1700000000.5, claim_active: true, claim_owner: 'claude-mac', claim_owner_authenticated: true, work_type: 'research', depends_on: ['t-2', 'T-3'] };
  const fake = makeFake(200, { items: [raw] });
  const tasks = await clientWith(fake).listTasks('pour', 'active');
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks?project_id=pour&status=active&limit=500&offset=0');
  assert.deepEqual(tasks[0], {
    id: 'T-1', projectId: 'pour', title: 'Title', description: 'Desc', acceptance: 'Accept', status: 'needs_spec', version: 3, labels: ['a'], priority: 1,
    createdAt: 1700000000.5, claimActive: true, claimOwner: 'claude-mac', claimOwnerAuthenticated: true, workType: 'research', dependsOn: ['T-2', 'T-3'], createdBy: '', createdByAuthenticated: false, blockedBy: [], heldForHumanMissing: true, externalSource: false,
  });
});

test('BULLPEN-343: listTasks confirms a claim owner only on a literal claim_owner_authenticated true', async () => {
  const cases: [unknown, true | undefined][] = [[true, true], [false, undefined], [undefined, undefined], [null, undefined], ['false', undefined], [1, undefined]];
  const items = cases.map(([flag]) => ({ ...TASK_JSON, claim_active: true, claim_owner: 'claude-mac', claim_owner_authenticated: flag }));
  const tasks = await clientWith(makeFake(200, { items })).listTasks('pour', 'active');
  assert.deepEqual(tasks.map((task) => [task.claimOwner, task.claimOwnerAuthenticated]), cases.map(([, confirmed]) => ['claude-mac', confirmed]));
});

test('BENCH-440: listTasks reads a literal source.external true, and every GitHub source whatever its flags, as external', async () => {
  const items = [
    { ...TASK_JSON, created_by: 'github-sync', source: { external: true } },
    { ...TASK_JSON, created_by: 'human', source: { external: 'yes' } },
    { ...TASK_JSON, source: null },
    { ...TASK_JSON, created_by: 'claude-mac', source: { source: 'github', url: 'https://github.com/x/y/issues/1' } },
    { ...TASK_JSON, created_by: 'claude-mac', source: { source: 'github', repository: 'keving3ng/workbench-intake', issue_number: 4 } },
    { ...TASK_JSON, created_by: 'claude-mac', source: { source: 'github', repository: 'someone/else', issue_number: 4 } },
    { ...TASK_JSON, created_by: 'claude-mac', source: { source: 'github', repository: 'keving3ng/workbench-intake', external: true } },
    { ...TASK_JSON, created_by: 'claude-mac', source: { source: 'github', repository: 'keving3ng/workbench-intake', external: false } },
  ];
  const tasks = await clientWith(makeFake(200, { items })).listTasks('pour', 'active');
  assert.deepEqual(tasks.map((task) => task.externalSource), [true, false, false, true, true, true, true, true]);
});

test('BULLPEN-663: listBlocked lists the blocked tickets of every project', async () => {
  const fake = makeFake(200, { items: [{ ...TASK_JSON, status: 'blocked' }] });
  assert.deepEqual((await clientWith(fake).listBlocked()).map((task) => task.id), ['T-1']);
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks?status=blocked&limit=500&offset=0');
});

test('listTasks reads every page until a short one', async () => {
  const calls: string[] = [];
  const fullPage = Array.from({ length: 500 }, (_, index) => ({ ...TASK_JSON, id: `T-${index}` }));
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    calls.push(String(input));
    const items = calls.length === 1 ? fullPage : [{ ...TASK_JSON, id: 'T-LAST' }];
    return new Response(JSON.stringify({ items }), { status: 200 });
  }) as typeof fetch;
  const tasks = await clientWith({ fetch: fakeFetch }).listTasks('pour', 'needs_spec');
  assert.equal(tasks.length, 501);
  assert.deepEqual(calls, [
    'http://wb.test/api/tasks?project_id=pour&status=needs_spec&limit=500&offset=0',
    'http://wb.test/api/tasks?project_id=pour&status=needs_spec&limit=500&offset=500',
  ]);
});

test('BULLPEN-PICK-1: listReady reads every page, so Ready tickets past Workbench\'s default page of 100 are offered', async () => {
  const ready = Array.from({ length: 150 }, (_, index) => ({ ...TASK_JSON, id: `T-${index}` }));
  const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
    const query = new URL(String(input)).searchParams;
    const limit = Number(query.get('limit') ?? 100);
    const offset = Number(query.get('offset') ?? 0);
    return new Response(JSON.stringify({ items: ready.slice(offset, offset + limit) }), { status: 200 });
  }) as typeof fetch;
  const tickets = await clientWith({ fetch: fakeFetch }).listReady('pour');
  assert.deepEqual(tickets.map((ticket) => ticket.id), ready.map((task) => task.id));
});

test('listComments reads the task detail and keeps the latest comments, oldest first', async () => {
  const events = [
    { kind: 'created', actor: 'human', body: '{}' },
    { kind: 'comment', actor: 'human', body: 'one' },
    { kind: 'comment', actor: 'bullpen-triage', body: 'two' },
    { kind: 'updated', actor: 'human', body: '{}' },
    { kind: 'comment', actor: 'human', body: 'three', actor_authenticated: true, created_at: 1700000000 },
  ];
  const fake = makeFake(200, { ...TASK_JSON, events });
  const comments = await clientWith(fake).listComments('T-1', 2);
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/tasks/T-1?events=full');
  assert.deepEqual(comments, [{ actor: 'bullpen-triage', body: 'two', actorAuthenticated: false, createdAt: undefined }, { actor: 'human', body: 'three', actorAuthenticated: true, createdAt: 1700000000 }]);
  await assert.rejects(clientWith(makeFake(200, TASK_JSON)).listComments('T-1', 2), WorkbenchError);
});

test('getTicketState reads the blocker resolution owner and task id (upper-case)', async () => {
  const blocker = { cause: 'dependency', reason: 'waits', resolution: { owner: 'agent', task_id: 'bullpen-62' } };
  const state = await clientWith(makeFake(200, { ...TASK_JSON, blocker })).getTicketState('T-1');
  assert.deepEqual(state.blocker, { cause: 'dependency', reason: 'waits', resolutionOwner: 'agent', resolutionTaskId: 'BULLPEN-62' });
});

test('getTicketState reads the ticket, its blocker (BULLPEN-163: with the resolution action) and whether a claim is live', async () => {
  const blocker = { cause: 'user_input', reason: 'A or B?', resolution: { owner: 'user', action: 'x', user_action: 'A or B?', task_id: '', url: '' } };
  const state = await clientWith(makeFake(200, { ...TASK_JSON, created_by: 'human', blocker, claim_active: true, claim_owner: 'bullpen-x' })).getTicketState('T-1');
  assert.equal(state.ticket.id, 'T-1');
  assert.equal(state.claimOwner, 'bullpen-x', 'BULLPEN-188: who holds the claim');
  assert.deepEqual(state.blocker, { cause: 'user_input', reason: 'A or B?', resolutionOwner: 'user', resolutionAction: 'x' });
  assert.equal(state.claimActive, true);
  assert.equal((await clientWith(makeFake(200, { ...TASK_JSON, blocker: null })).getTicketState('T-1')).blocker, undefined);
});

test('BULLPEN-711: getTicketState reads whether a review asks Kevin something', async () => {
  for (const [fields, expected] of [[{}, undefined], [{ review_reason: null, review_question: null }, undefined], [{ review_reason: 'decision' }, true], [{ review_reason: '', review_question: { what: 'Ship it?' } }, true]] as const) {
    assert.equal((await clientWith(makeFake(200, { ...TASK_JSON, ...fields })).getTicketState('T-1')).asksForReview, expected, JSON.stringify(fields));
  }
});

test('getTicket upper-cases blocked_by; missing reads as none; BULLPEN-156: reads dependencies_resolved, parent_id and claim_active only when present', async () => {
  const waiting = await clientWith(makeFake(200, { ...TASK_JSON, blocked_by: ['bullpen-35'], dependencies_resolved: false, parent_id: 'bullpen-9', claim_active: true })).getTicket('T-1');
  assert.deepEqual([waiting.blockedBy, waiting.parentId, waiting.claimActive], [['BULLPEN-35'], 'BULLPEN-9', true]);
  const free = await clientWith(makeFake(200, { ...TASK_JSON, dependencies_resolved: 'no', parent_id: '', claim_active: 'yes' })).getTicket('T-1');
  assert.deepEqual([free.blockedBy, free.parentId, free.claimActive], [[], undefined, undefined]);
});

const WB_TOKEN = 'wb-bearer-token-value';

async function callEveryMethod(client: ReturnType<typeof createWorkbenchClient>): Promise<void> {
  await client.listReady('pour');
  await client.listProjects();
  await client.listTasks('pour', 'needs_spec');
  await client.getTicketState('T-1');
  await client.listComments('T-1', 5);
  await client.getTicket('T-1');
  await client.createTicket({ projectId: 'pour', title: 't', description: 'd', acceptance: 'a', labels: [], status: 'needs_spec', idempotencyKey: 'k' });
  await client.updateTicket('T-1', 3, { status: 'review' }, 'tok');
  await client.claim('T-1', 60);
  await client.heartbeat('T-1', 'tok');
  await client.release('T-1', 'tok', 'r');
  await client.comment('T-1', 'b');
  await client.createDocument({ projectId: 'pour', kind: 'proposal', title: 't', content: 'c' });
  await client.submitDocument('D-1', 1, 1);
}

const EVERYTHING = { ...TASK_JSON, items: [{ id: 'pour', name: 'Pour' }], events: [], claim_token: 'tok', revision: 1 };
const METHOD_COUNT = 14;

test('BENCH-85: with a token, every Workbench request carries Authorization: Bearer and keeps X-Agent', async () => {
  const fake = makeFake(200, EVERYTHING);
  await callEveryMethod(createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch, token: WB_TOKEN }));
  assert.equal(fake.calls.length, METHOD_COUNT);
  for (const call of fake.calls) {
    assert.equal(call.headers['Authorization'], `Bearer ${WB_TOKEN}`, `${call.method} ${call.url}`);
    assert.equal(call.headers['X-Agent'], 'bullpen-leon');
  }
});

test('BENCH-85: with no token (absent or empty), no request carries an Authorization header', async () => {
  for (const token of [undefined, '']) {
    const fake = makeFake(200, EVERYTHING);
    await callEveryMethod(createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch, ...(token === undefined ? {} : { token }) }));
    assert.equal(fake.calls.length, METHOD_COUNT);
    for (const call of fake.calls) assert.equal('Authorization' in call.headers, false, `${call.method} ${call.url}`);
  }
});

test('BENCH-85: the token is not in a WorkbenchError message', async () => {
  const fake = makeFake(401, { error: 'unauthorized', code: 'auth_required' });
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch, token: WB_TOKEN });
  await assert.rejects(client.getTicket('T-1'), (error: unknown) => error instanceof WorkbenchError && !error.message.includes(WB_TOKEN));
});

test('BENCH-418: held_for_human is read as Workbench sends it; a value that cannot be read holds the ticket', async () => {
  const cases: Array<[Record<string, unknown>, string[] | undefined]> = [
    [{}, undefined],
    [{ held_for_human: [] }, []],
    [{ held_for_human: ['needs-kevin', 'security-review'] }, ['needs-kevin', 'security-review']],
    [{ held_for_human: 'needs-kevin' }, ['unreadable']],
    [{ held_for_human: [1] }, ['unreadable']],
  ];
  for (const [fields, held] of cases) {
    const fake = makeFake(200, { ...TASK_JSON, ...fields });
    const ticket = await createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch }).getTicket('T-1');
    assert.deepEqual(ticket.heldForHuman, held, JSON.stringify(fields));
  }
});

test('BENCH-85: created_by_authenticated is true only when Workbench says true; created_at is read as epoch seconds', async () => {
  const cases: Array<[Record<string, unknown>, boolean, number | undefined]> = [
    [{ created_by_authenticated: true, created_at: 1_796_000_000 }, true, 1_796_000_000],
    [{ created_by_authenticated: false, created_at: '2026-12-04T00:00:00Z' }, false, Date.parse('2026-12-04T00:00:00Z') / 1000],
    [{ created_by_authenticated: 'true' }, false, undefined],
    [{}, false, undefined],
  ];
  for (const [fields, authenticated, createdAt] of cases) {
    const fake = makeFake(200, { ...TASK_JSON, ...fields });
    const ticket = await createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen-leon', fetch: fake.fetch }).getTicket('T-1');
    assert.equal(ticket.createdByAuthenticated, authenticated, JSON.stringify(fields));
    assert.equal(ticket.createdAt, createdAt, JSON.stringify(fields));
  }
});

test('BENCH-85: the auth info reader GETs /api/auth/info with the Bearer token and returns the body raw', async () => {
  const body = { mode: 'warn', authenticated_since: 1_796_000_000 };
  const fake = makeFake(200, body);
  const read = createWorkbenchAuthInfoReader({ baseUrl: 'http://wb.test/', agent: 'bullpen-leon', fetch: fake.fetch, token: WB_TOKEN });
  assert.deepEqual(await read(), body);
  assert.equal(fake.calls[0]?.url, 'http://wb.test/api/auth/info');
  assert.equal(fake.calls[0]?.method, 'GET');
  assert.equal(fake.calls[0]?.headers['Authorization'], `Bearer ${WB_TOKEN}`);
  await assert.rejects(createWorkbenchAuthInfoReader({ baseUrl: 'http://wb.test', agent: 'a', fetch: makeFake(404, {}).fetch })(), WorkbenchError);
});

test('BULLPEN-71: ticket complexity and model_selection.implementation_model are read when well-formed', async () => {
  const cases: [Record<string, unknown>, number | undefined, string | undefined][] = [
    [{ complexity: 2, score: 0.5, model_selection: { implementation_model: ' sonnet ' } }, 2, 'sonnet'],
    [{ complexity: 2.5, model_selection: 'haiku implements' }, undefined, undefined],
    [{ complexity: '2', model_selection: { implementation_model: '' } }, undefined, undefined],
    [{}, undefined, undefined],
  ];
  for (const [fields, complexity, model] of cases) {
    const ticket = await clientWith(makeFake(200, { ...TASK_JSON, ...fields })).getTicket('T-1');
    assert.deepEqual([ticket.complexity, ticket.implementationModel, ticket.score], [complexity, model, fields['score']], JSON.stringify(fields));
  }
});

test('BULLPEN-140: the audit writer posts a dispatch (run context, outcome, reason) and a delivery with the claim token', async () => {
  const fake = makeFake(201, {});
  const audit = createWorkbenchAuditWriter({ baseUrl: 'https://wb.test/', agent: 'bullpen-x', fetch: fake.fetch, token: 'bearer-1' });
  await audit.recordDispatch('T-1', { runId: 'r1', server: 'beckwith', directiveId: 7, model: 'claude-sonnet-5-5', trigger: 'auto', outcome: 'failed', reason: 'claim failed: 409' });
  await audit.recordDelivery('T-1', 'claim-1', { commitSha: 'abc', branch: 'main', healthStatus: 'healthy', releaseId: 'rel', summary: 's', evidence: 'e' });
  assert.deepEqual(fake.calls.map((call) => [call.method, call.url]), [['POST', 'https://wb.test/api/tasks/T-1/dispatches'], ['POST', 'https://wb.test/api/tasks/T-1/delivery']]);
  assert.deepEqual(fake.calls[0]?.body, {
    machine: 'beckwith', coordinator: 'bullpen', model: 'claude-sonnet-5-5', effort: 'medium', phase: 'implementation',
    run_id: 'r1', directive: '7', trigger: 'auto', outcome: 'failed', reason: 'claim failed: 409',
  });
  assert.deepEqual(fake.calls[1]?.body, { commit_sha: 'abc', branch: 'main', health_status: 'healthy', summary: 's', evidence: 'e', release_id: 'rel' });
  assert.equal(fake.calls[0]?.headers['X-Claim-Token'], undefined);
  assert.equal(fake.calls[1]?.headers['X-Claim-Token'], 'claim-1');
});

test('BULLPEN-614: a delivery for a ticket nobody holds posts the same record under the same identity, with no claim token', async () => {
  const fake = makeFake(201, {});
  const client = createWorkbenchClient({ baseUrl: 'https://wb.test/', agent: 'bullpen-x', fetch: fake.fetch, token: 'bearer-1' });
  await client.recordUnclaimedDelivery?.('T-1', { commitSha: 'abc', branch: 'main', healthStatus: 'unknown', summary: 's', evidence: 'e' });
  assert.deepEqual(fake.calls.map((call) => [call.method, call.url, call.body]), [['POST', 'https://wb.test/api/tasks/T-1/delivery', { commit_sha: 'abc', branch: 'main', health_status: 'unknown', summary: 's', evidence: 'e' }]]);
  assert.deepEqual([fake.calls[0]?.headers['X-Agent'], fake.calls[0]?.headers['Authorization'], fake.calls[0]?.headers['X-Claim-Token']], ['bullpen-x', 'Bearer bearer-1', undefined]);
});

const RUN_REPORT = { runKey: 'run-9', taskId: 'BENCH-1', turns: 4, toolCalls: 7, outcome: 'succeeded' as const, durationSeconds: 12.5, startedAt: 1797000000 };

test('BULLPEN-222: a run report posts the run key, counts, outcome, duration and start to /api/agent-runs', async () => {
  const fake = makeFake(201, {});
  await createWorkbenchRunReporter({ baseUrl: 'https://wb.test/', agent: 'bullpen-x', fetch: fake.fetch, token: 'bearer-1' }).report(RUN_REPORT);
  assert.deepEqual(fake.calls.map((call) => [call.method, call.url]), [['POST', 'https://wb.test/api/agent-runs']]);
  assert.deepEqual(fake.calls[0]?.body, {
    run_key: 'run-9', task_id: 'BENCH-1', turns: 4, tool_calls: 7, outcome: 'succeeded', duration_seconds: 12.5, started_at: 1797000000,
  });
});

test('BULLPEN-222: a retried report that Workbench already holds (409) counts as recorded, not an error', async () => {
  const fake = makeFake(409, { error: 'This run is already recorded' });
  await createWorkbenchRunReporter({ baseUrl: 'https://wb.test', agent: 'bullpen-x', fetch: fake.fetch }).report(RUN_REPORT);
  assert.equal(fake.calls.length, 1);
});

test('BULLPEN-222: any other refusal of a run report is thrown to the caller', async () => {
  const fake = makeFake(400, { error: 'outcome must be succeeded or failed' });
  await assert.rejects(createWorkbenchRunReporter({ baseUrl: 'https://wb.test', agent: 'bullpen-x', fetch: fake.fetch }).report(RUN_REPORT), WorkbenchError);
});

test('BULLPEN-219: a usage row posts its key, ticket, raw tokens, source and estimated dollars; 409 is taken, 422 refused, 404 retried', async () => {
  const row = {
    key: 's-1:BULLPEN-7', sessionId: 's-1', ticketId: null, source: 'leon_chat' as const, runId: null, attempt: null, chosenModel: null, model: 'claude-opus-5-6', inputTokens: 1,
    outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, estimatedCostUsd: 0.5, modelUsage: null, flags: [], recordedAt: '2026-12-18T09:00:00.000Z',
  };
  const wire = {
    idempotency_key: 's-1:BULLPEN-7', session_id: 's-1', task_id: null, source: 'leon_chat', machine: 'jonas', model: 'claude-opus-5-6',
    input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4, estimated_cost_usd: 0.5, quality_flags: null, recorded_at: '2026-12-18T09:00:00.000Z',
    run_id: null, attempt: null, chosen_model: null, model_usage: null,
  };
  const stopped = { ...row, model: null, inputTokens: 9, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, estimatedCostUsd: null, flags: ['interrupted' as const, 'output_placeholder' as const] };
  const stoppedWire = { ...wire, model: null, input_tokens: 9, output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, estimated_cost_usd: null, quality_flags: ['interrupted', 'output_placeholder'] };
  const counts = { inputTokens: 1, outputTokens: null, cacheReadTokens: 0, cacheWriteTokens: 4 };
  const detailed = { ...row, runId: 'run-1', attempt: 0, chosenModel: 'claude-sonnet-5-6', modelUsage: { 'claude-opus-5-6': counts } };
  const detailedWire = { ...wire, run_id: 'run-1', attempt: 0, chosen_model: 'claude-sonnet-5-6', model_usage: { 'claude-opus-5-6': { input_tokens: 1, output_tokens: null, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 } } };
  const noModels = { ...row, modelUsage: {} };
  const tooManyModels = { ...row, modelUsage: Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`model-${index}`, counts])) };
  for (const [posted, body] of [[row, wire], [stopped, stoppedWire], [detailed, detailedWire], [noModels, wire], [tooManyModels, wire]] as const) {
    const fake = makeFake(201, {});
    assert.equal(await createWorkbenchUsageRowPoster({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: fake.fetch }).post(posted), 'taken');
    assert.deepEqual(fake.calls.map((call) => [call.method, call.url]), [['POST', 'https://wb.test/api/usage-rows']]);
    assert.deepEqual(fake.calls[0]?.body, body, posted.key);
  }
  for (const [status, answer] of [[200, 'taken'], [409, 'taken'], [422, 'refused']] as const) {
    assert.equal(await createWorkbenchUsageRowPoster({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: makeFake(status, { error: 'no' }).fetch }).post(row), answer, String(status));
  }
  await assert.rejects(createWorkbenchUsageRowPoster({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: makeFake(404, { error: 'no route' }).fetch }).post(row), WorkbenchError);
});

test('BULLPEN-220: the Ask client lists open Asks and approves one with the approve token and Kevin\'s Telegram id', async () => {
  const listing = makeFake(200, { items: [{ id: 'BR-A91F515D', body: { version: 2, what: 'Raise', why: 'Flat', default_action: 'keep', deadline: 1797600000 } }] });
  const asks = createWorkbenchAskClient({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: listing.fetch, token: 'approve-1' });
  assert.deepEqual(await asks.listOpenAsks(), [{ id: 'BR-A91F515D', version: 2, what: 'Raise', why: 'Flat', defaultAction: 'keep', deadline: 1797600000 }]);
  assert.equal(listing.calls[0]?.headers['Authorization'], 'Bearer approve-1');
  const approved = makeFake(200, {});
  const client = createWorkbenchAskClient({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: approved.fetch, token: 'approve-1' });
  assert.equal(await client.approveAsk('BR-A91F515D', 2, '42'), 'approved');
  assert.deepEqual(approved.calls[0]?.body, { version: 2, outcome: 'approved', telegram_user_id: '42' });
});

function boardroomLists(payload: unknown): [string, () => Promise<{ id: string }[]>][] {
  const opts = { baseUrl: 'https://wb.test', agent: 'bullpen', fetch: makeFake(200, payload).fetch };
  return [
    ['ask', () => createWorkbenchAskClient(opts).listOpenAsks()],
    ['unchecked question', () => createWorkbenchQuestionCheckClient(opts).listUnchecked()],
  ];
}

test('BULLPEN-854: a Boardroom answer with no item list is an error, and only an empty list means nothing waits', async () => {
  for (const payload of [{}, [], null, { items: null }, { items: {} }, { error: 'busy' }]) {
    for (const [what, list] of boardroomLists(payload)) {
      await assert.rejects(list(), new RegExp(`workbench ${what} list missing items`), `${what}: ${JSON.stringify(payload)}`);
    }
  }
  for (const [what, list] of boardroomLists({ items: [] })) assert.deepEqual(await list(), [], what);
});

test('BULLPEN-854: each malformed Boardroom record is logged without its text and the rest are still listed', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const good = { id: 'BR-GOOD', task_id: 'APP-1', body: { version: 1, what: 'Raise', deadline: 1797600000 } };
  const last = { ...good, id: 'BR-LAST' };
  for (const [what, list] of boardroomLists({ items: [good, { id: 'BR-BAD', body: { what: 'private words' } }, 'private words', last] })) {
    warn.mock.resetCalls();
    assert.deepEqual((await list()).map((item) => item.id), ['BR-GOOD', 'BR-LAST'], what);
    assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
      [`workbench ${what} list: dropped malformed record 2 of 4 (id "BR-BAD")`],
      [`workbench ${what} list: dropped malformed record 3 of 4 (no id)`],
    ]);
  }
});

test('BULLPEN-220: a stale or expired approval (409) is refused, not thrown', async () => {
  const fake = makeFake(409, { error: 'Ask BR-A91F515D version 2 is stale' });
  const client = createWorkbenchAskClient({ baseUrl: 'https://wb.test', agent: 'bullpen', fetch: fake.fetch });
  assert.equal(await client.approveAsk('BR-A91F515D', 2, '42'), 'refused');
});

test('LEON-RETRY-1: creating a ticket that times out is retried with the same idempotency key instead of asking Kevin to send it again', async () => {
  const keys: unknown[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    keys.push((JSON.parse(String(init?.body)) as Record<string, unknown>)['idempotency_key']);
    if (keys.length === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return new Response(JSON.stringify(TASK_JSON), { status: 201 });
  }) as typeof fetch;
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch: fetchFn, retryDelaysMs: [0, 0] });
  const ticket = await client.createTicket({ projectId: 'pour', title: 't', description: 'd', acceptance: 'a', labels: [], status: 'ready', idempotencyKey: 'capture-1' });
  assert.equal(ticket.id, TASK_JSON.id);
  assert.deepEqual(keys, ['capture-1', 'capture-1']);
});

test('LEON-RETRY-3: creating a ticket that gets a 502 from Workbench or its proxy is retried with the same idempotency key and files one ticket', async () => {
  const filed = new Map<unknown, string>();
  const keys: unknown[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const key = (JSON.parse(String(init?.body)) as Record<string, unknown>)['idempotency_key'];
    keys.push(key);
    if (!filed.has(key)) filed.set(key, `T-${filed.size + 1}`);
    if (keys.length === 1) return new Response('<html>Bad Gateway</html>', { status: 502 });
    return new Response(JSON.stringify({ ...TASK_JSON, id: filed.get(key) }), { status: 201 });
  }) as typeof fetch;
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch: fetchFn, retryDelaysMs: [0, 0] });
  const ticket = await client.createTicket({ projectId: 'pour', title: 't', description: 'd', acceptance: 'a', labels: [], status: 'ready', idempotencyKey: 'capture-1' });
  assert.deepEqual([ticket.id, keys, filed.size], ['T-1', ['capture-1', 'capture-1'], 1]);
});

test('LEON-RETRY-3: a ticket create that keeps getting 503 busy stops after the retry budget and reports the 503', async () => {
  let tries = 0;
  const fetchFn = (async () => {
    tries += 1;
    return new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
  }) as typeof fetch;
  const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'a', fetch: fetchFn, retryDelaysMs: [0, 0] });
  const create = client.createTicket({ projectId: 'pour', title: 't', description: 'd', acceptance: 'a', labels: [], status: 'ready', idempotencyKey: 'capture-1' });
  await assert.rejects(create, (error: unknown) => error instanceof WorkbenchError && error.status === 503);
  assert.equal(tries, 3);
});

test('BULLPEN-650: every blocker Bullpen sends names what ends it, and no wait for Kevin gets a timer', async () => {
  const dashboard = 'https://bullpen.test';
  const soon = (sent: number): boolean => Math.abs(sent - (Date.now() / 1000 + 86_400)) < 60;
  const blocked = (cause: string, resolution: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ cause, reason: 'why', ...more, resolution });
  const kevin = { owner: 'user', action: 'Move it back to Ready' };
  const release = { owner: 'agent', action: 'ships with next self-deploy' };
  const review = { owner: 'agent', action: 'Leon reviews' };
  const operator = { owner: 'external_party', action: 'Operator: release it' };
  const named = { owner: 'agent', action: 'resume', task_id: 'BENCH-2' };
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ['a wait for Kevin gets his step, never a time', blocked('user_input', kevin), blocked('user_input', { ...kevin, user_action: kevin.action })],
    ['a release wait keeps Workbench\'s own default time', blocked('dependency', release), blocked('dependency', { ...release, url: dashboard })],
    ['an operator release', blocked('verification', operator), blocked('verification', { ...operator, url: dashboard })],
    ['a named task already ends it', blocked('dependency', named), blocked('dependency', named)],
    ['a restored default is left for Workbench to set again', blocked('dependency', release, { check_after: 5, check_after_default: true, keeps_coming_back: true }), blocked('dependency', { ...release, url: dashboard })],
    ['a set time is kept', blocked('resource', review, { check_after: 7 }), blocked('resource', review, { check_after: 7 })],
  ];
  for (const [name, blocker, expected] of cases) {
    const fake = makeFake(200, TASK_JSON);
    const client = createWorkbenchClient({ baseUrl: 'http://wb.test', agent: 'bullpen', fetch: fake.fetch, waitUrl: dashboard });
    await client.updateTicket('T-1', 3, { status: 'blocked', blocker });
    await client.release('T-1', 'claim', 'stopped', blocker);
    assert.deepEqual(fake.calls.map((call) => (call.body as Record<string, unknown>)['blocker']), [expected, expected], name);
  }
  const fake = makeFake(200, TASK_JSON);
  await clientWith(fake).updateTicket('T-1', 3, { status: 'blocked', blocker: blocked('verification', review) });
  const sent = (fake.calls[0]?.body as { blocker: { check_after: number } }).blocker;
  assert.equal(soon(sent.check_after), true, 'a Leon review is due in a day');
});
