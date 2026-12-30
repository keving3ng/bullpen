import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMintFailure, createKegClient, createKegMinterClient, isAlreadyRevoked, isMintableBy, KegError, mintProvenanceCode } from './keg.js';

interface Recorded { url: string; method: string; headers: Record<string, string> }

function makeFake(status: number, payload: unknown): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

async function fakeToken(service: string): Promise<string> {
  return `token-for-${service}`;
}

test('serviceStatus sends bearer from getToken and X-Agent', async () => {
  const fake = makeFake(200, { service: 'overpour', observed: { state: 'running' } });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'bullpen-leon', getToken: fakeToken, fetch: fake.fetch });
  const status = await client.serviceStatus('overpour');
  const call = fake.calls[0];
  assert.equal(call?.url, 'http://keg.test/api/services/overpour');
  assert.equal(call?.method, 'GET');
  assert.equal(call?.headers['Authorization'], 'Bearer token-for-overpour');
  assert.equal(call?.headers['X-Agent'], 'bullpen-leon');
  assert.equal(status.service, 'overpour');
  assert.equal(status.healthy, true);
});

test('serviceStatus is unhealthy when container is not running', async () => {
  const fake = makeFake(200, { service: 'overpour', observed: { state: 'exited' } });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: fake.fetch });
  assert.equal((await client.serviceStatus('overpour')).healthy, false);
});

test('serviceStatus throws KegError with status on HTTP failure', async () => {
  const fake = makeFake(403, { error: 'forbidden' });
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: fake.fetch });
  await assert.rejects(client.serviceStatus('overpour'), (error: unknown) => error instanceof KegError && error.status === 403);
});

test('serviceStatus maps network failure to KegError status 0', async () => {
  const failing = (async (): Promise<Response> => { throw new TypeError('fetch failed'); }) as typeof fetch;
  const client = createKegClient({ baseUrl: 'http://keg.test', agent: 'a', getToken: fakeToken, fetch: failing });
  await assert.rejects(client.serviceStatus('overpour'), (error: unknown) => error instanceof KegError && error.status === 0);
});

interface RecordedBody extends Recorded { body: string | undefined }

function makeBodyFake(status: number, payload: unknown): { fetch: typeof fetch; calls: RecordedBody[] } {
  const calls: RecordedBody[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) }, body });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
  return { fetch: fakeFetch, calls };
}

const MINTER_TOKEN = 'minter-token-value';
const MINTED_ID = 'a'.repeat(64);

function minterClient(fakeFetch: typeof fetch): ReturnType<typeof createKegMinterClient> {
  return createKegMinterClient({ baseUrl: 'http://keg.test/', agent: 'bullpen-supervisor', fetch: fakeFetch });
}

test('mintCredential POSTs service, subject and ttl with the minter bearer', async () => {
  const fake = makeBodyFake(201, { token: 'minted-token', id: MINTED_ID, service: 'overpour', subject: 'bullpen:run-1', expires: 123 });
  const minted = await minterClient(fake.fetch).mintCredential({ service: 'overpour', subject: 'run-1', ttlSeconds: 8100 }, MINTER_TOKEN);
  assert.deepEqual(minted, { token: 'minted-token', id: MINTED_ID, expires: 123 });
  const call = fake.calls[0];
  assert.equal(call?.url, 'http://keg.test/api/minted-credentials');
  assert.equal(call?.method, 'POST');
  assert.equal(call?.headers['Authorization'], `Bearer ${MINTER_TOKEN}`);
  assert.equal(call?.headers['X-Agent'], 'bullpen-supervisor');
  assert.equal(call?.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(call?.body ?? ''), { service: 'overpour', subject: 'run-1', ttl_seconds: 8100 });
});

test('mintCredential sends workbench_task_id only when the request carries one', async () => {
  const fake = makeBodyFake(201, { token: 'minted-token', id: MINTED_ID, expires: 123 });
  await minterClient(fake.fetch).mintCredential({ service: 'bullpen', subject: 'run-1', ttlSeconds: 8100, workbenchTaskId: 'BULLPEN-31' }, MINTER_TOKEN);
  assert.deepEqual(JSON.parse(fake.calls[0]?.body ?? ''), { service: 'bullpen', subject: 'run-1', ttl_seconds: 8100, workbench_task_id: 'BULLPEN-31' });
});

test('mintCredential rejects a malformed 201 without echoing it', async () => {
  const fake = makeBodyFake(201, { token: 'minted-token', id: 'not-hex' });
  await assert.rejects(
    minterClient(fake.fetch).mintCredential({ service: 'overpour', subject: 'run-1', ttlSeconds: 8100 }, MINTER_TOKEN),
    (error: unknown) => error instanceof KegError && error.status === 502 && !error.message.includes('minted-token'),
  );
});

test('BULLPEN-806: mintRepoToken POSTs only the project with the minter bearer, and refuses a reply with no readable expiry', async () => {
  const fake = makeBodyFake(201, { token: 'ghs-value', expires_at: '2026-12-01T13:00:00Z' });
  const minted = await minterClient(fake.fetch).mintRepoToken('overpour', MINTER_TOKEN);
  assert.deepEqual(minted, { token: 'ghs-value', expiresAt: new Date('2026-12-01T13:00:00Z') });
  const call = fake.calls[0];
  assert.deepEqual([call?.method, call?.url, call?.headers['Authorization']], ['POST', 'http://keg.test/api/run-repo-tokens', `Bearer ${MINTER_TOKEN}`]);
  assert.deepEqual(JSON.parse(call?.body ?? ''), { project: 'overpour' });
  await assert.rejects(
    minterClient(makeBodyFake(201, { token: 'ghs-value', expires_at: 'soon' }).fetch).mintRepoToken('overpour', MINTER_TOKEN),
    (error: unknown) => error instanceof KegError && error.status === 502 && !error.message.includes('ghs-value'),
  );
});

test('mintCredential errors carry the Keg code and classify', async () => {
  const cases: Array<{ status: number; payload: unknown; code: string | undefined; kind: string }> = [
    { status: 403, payload: { error: 'not opted in', code: 'minter_not_permitted' }, code: 'minter_not_permitted', kind: 'not_permitted' },
    { status: 403, payload: { error: 'protected', code: 'protected_service' }, code: 'protected_service', kind: 'not_permitted' },
    { status: 404, payload: { error: 'unregistered', code: 'registration_required' }, code: 'registration_required', kind: 'not_permitted' },
    { status: 404, payload: { error: 'Endpoint not found' }, code: undefined, kind: 'unsupported' },
    { status: 403, payload: { error: 'minter only', code: 'minter_required' }, code: 'minter_required', kind: 'unavailable' },
    { status: 401, payload: { error: 'Authentication required' }, code: undefined, kind: 'unavailable' },
    { status: 409, payload: { error: 'too many', code: 'minted_credential_limit' }, code: 'minted_credential_limit', kind: 'unavailable' },
    { status: 400, payload: { error: 'bad ttl', code: 'invalid_ttl' }, code: 'invalid_ttl', kind: 'unavailable' },
    { status: 500, payload: { error: 'Internal error' }, code: undefined, kind: 'unavailable' },
  ];
  for (const { status, payload, code, kind } of cases) {
    const fake = makeBodyFake(status, payload);
    const error = await minterClient(fake.fetch).mintCredential({ service: 'overpour', subject: 'run-1', ttlSeconds: 8100 }, MINTER_TOKEN).then(
      () => assert.fail('expected a rejection'),
      (rejection: unknown) => rejection,
    );
    assert.ok(error instanceof KegError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(classifyMintFailure(error), kind, `${status} ${String(code)}`);
  }
  const failing = (async (): Promise<Response> => { throw new TypeError('fetch failed'); }) as typeof fetch;
  const network = await minterClient(failing).mintCredential({ service: 'overpour', subject: 'r', ttlSeconds: 60 }, MINTER_TOKEN).catch((e: unknown) => e);
  assert.ok(network instanceof KegError && network.status === 0);
  assert.equal(classifyMintFailure(network), 'unavailable');
  assert.equal(classifyMintFailure(new Error('vault down')), 'unavailable');
});

test('revokeCredential DELETEs the minted id with the minter bearer', async () => {
  const fake = makeBodyFake(200, { revoked: MINTED_ID });
  await minterClient(fake.fetch).revokeCredential(MINTED_ID, MINTER_TOKEN);
  const call = fake.calls[0];
  assert.equal(call?.url, `http://keg.test/api/minted-credentials/${MINTED_ID}`);
  assert.equal(call?.method, 'DELETE');
  assert.equal(call?.headers['Authorization'], `Bearer ${MINTER_TOKEN}`);
  assert.equal(call?.body, undefined);
});

test('revokeCredential: 404 is reported as already gone, other failures throw', async () => {
  const gone = await minterClient(makeBodyFake(404, { error: 'Minted credential not found', code: 'minted_credential_not_found' }).fetch)
    .revokeCredential(MINTED_ID, MINTER_TOKEN).catch((e: unknown) => e);
  assert.ok(gone instanceof KegError && gone.status === 404);
  assert.equal(isAlreadyRevoked(gone), true);
  const denied = await minterClient(makeBodyFake(403, { error: 'no', code: 'minter_required' }).fetch).revokeCredential(MINTED_ID, MINTER_TOKEN).catch((e: unknown) => e);
  assert.equal(isAlreadyRevoked(denied), false);
  assert.equal(isAlreadyRevoked(new Error('x')), false);
});

test('revokeCredential refuses an id that is not 64 hex characters without calling Keg', async () => {
  const fake = makeBodyFake(200, {});
  await assert.rejects(minterClient(fake.fetch).revokeCredential('../services/x', MINTER_TOKEN), /invalid minted credential id/);
  assert.equal(fake.calls.length, 0);
});

test('serviceCatalog GETs /api/context with the minter bearer and returns the services map', async () => {
  const services = { overpour: { deployers: ['bullpen'] }, other: { image: 'x' } };
  const fake = makeBodyFake(200, { api_version: 1, services });
  assert.deepEqual(await minterClient(fake.fetch).serviceCatalog(MINTER_TOKEN), services);
  assert.equal(fake.calls[0]?.url, 'http://keg.test/api/context');
  assert.equal(fake.calls[0]?.method, 'GET');
  assert.equal(fake.calls[0]?.headers['Authorization'], `Bearer ${MINTER_TOKEN}`);
  await assert.rejects(minterClient(makeBodyFake(200, { api_version: 1 }).fetch).serviceCatalog(MINTER_TOKEN), (e: unknown) => e instanceof KegError && e.status === 502);
  await assert.rejects(minterClient(makeBodyFake(401, { error: 'Authentication required' }).fetch).serviceCatalog(MINTER_TOKEN), (e: unknown) => e instanceof KegError && e.status === 401);
});

test('isMintableBy: opted in through deployers, never a protected service or the minter itself', () => {
  assert.equal(isMintableBy('overpour', { overpour: { deployers: ['other', 'bullpen'] } }, 'bullpen'), true);
  assert.equal(isMintableBy('overpour', { overpour: { deployers: ['other'] } }, 'bullpen'), false);
  assert.equal(isMintableBy('overpour', { overpour: {} }, 'bullpen'), false);
  assert.equal(isMintableBy('overpour', { overpour: { deployers: 'bullpen' } }, 'bullpen'), false);
  assert.equal(isMintableBy('overpour', {}, 'bullpen'), false);
  assert.equal(isMintableBy('workbench', { workbench: { deployers: ['bullpen'] } }, 'bullpen'), false);
  assert.equal(isMintableBy('keg-config', { 'keg-config': { deployers: ['bullpen'] } }, 'bullpen'), false);
  assert.equal(isMintableBy('bullpen', { bullpen: { deployers: ['bullpen'] } }, 'bullpen'), false);
});

test('isMintableBy: the minter may mint for itself only with gated self_deploy in its catalog', () => {
  assert.equal(isMintableBy('bullpen', { bullpen: { deployers: ['bullpen'], self_deploy: { mode: 'gated' } } }, 'bullpen'), true);
  assert.equal(isMintableBy('bullpen', { bullpen: { deployers: ['bullpen'], self_deploy: { mode: 'open' } } }, 'bullpen'), false);
  assert.equal(isMintableBy('bullpen', { bullpen: { deployers: ['bullpen'], self_deploy: 'gated' } }, 'bullpen'), false);
  assert.equal(isMintableBy('bullpen', { bullpen: { deployers: [], self_deploy: { mode: 'gated' } } }, 'bullpen'), false);
  assert.equal(isMintableBy('workbench', { workbench: { deployers: ['workbench'], self_deploy: { mode: 'gated' } } }, 'workbench'), false);
});

test('mintProvenanceCode names Keg\'s three provenance refusals and nothing else', () => {
  assert.equal(mintProvenanceCode(new KegError('x', 400, 'provenance_required')), 'provenance_required');
  assert.equal(mintProvenanceCode(new KegError('x', 409, 'provenance_unavailable')), 'provenance_unavailable');
  assert.equal(mintProvenanceCode(new KegError('x', 403, 'provenance_mismatch')), 'provenance_mismatch');
  assert.equal(mintProvenanceCode(new KegError('x', 403, 'provenance_required')), undefined);
  assert.equal(mintProvenanceCode(new KegError('x', 403, 'minter_not_permitted')), undefined);
  assert.equal(mintProvenanceCode(new Error('provenance_mismatch')), undefined);
});

test('BULLPEN-678: Keg says whether it takes release branches with its self-deploy list, and an older Keg says nothing', async () => {
  for (const [body, expected] of [[{ items: [], release_branch_prefix: 'bullpen-release/' }, 'bullpen-release/'], [{ items: [] }, undefined], [{ items: [], release_branch_prefix: 7 }, undefined]] as const) {
    const fake = makeBodyFake(200, body);
    assert.equal(await minterClient(fake.fetch).releaseBranchPrefix(MINTER_TOKEN), expected);
    assert.equal(fake.calls[0]?.url, 'http://keg.test/api/services/bullpen/self-deploys?limit=1');
  }
});

test('listSelfDeploys reads bullpen\'s self-deploys with the minter bearer and keeps the window', async () => {
  const since = '2026-12-03T13:00:00.000Z';
  const inWindow = Date.parse(since) + 1000;
  const fake = makeBodyFake(200, {
    items: [
      {
        id: 'b'.repeat(32), state: 'succeeded', workbench_task_id: 'BULLPEN-35', commit_sha: 'e'.repeat(40), created_at: inWindow,
        release_id: 'rel_1', watch: { result: 'passed' }, classification: { class: 'routine', files: 2, lines: 30 },
      },
      { id: 'c'.repeat(32), state: 'succeeded', created_at: Date.parse(since) - 1 },
      { id: 'd'.repeat(32), state: 'rolled_back', created_at: new Date(inWindow).toISOString(), approved_by: 'kevin', diff_stat: { files_changed: 1, lines_changed: 5 } },
      { state: 'succeeded', created_at: inWindow },
    ],
  });
  const rows = await minterClient(fake.fetch).listSelfDeploys(since, MINTER_TOKEN);
  assert.equal(fake.calls[0]?.url, 'http://keg.test/api/services/bullpen/self-deploys?limit=50');
  assert.equal(fake.calls[0]?.headers['Authorization'], `Bearer ${MINTER_TOKEN}`);
  assert.deepEqual(rows, [
    {
      id: 'b'.repeat(32), state: 'succeeded', ticket: 'BULLPEN-35', commitSha: 'e'.repeat(40), createdAtMs: inWindow, releaseId: 'rel_1',
      watchResult: 'passed', classification: 'routine', approved: false, files: 2, lines: 30,
    },
    {
      id: 'd'.repeat(32), state: 'rolled_back', ticket: null, commitSha: null, createdAtMs: inWindow, releaseId: null,
      watchResult: null, classification: null, approved: true, files: 1, lines: 5,
    },
  ]);
});

test('BULLPEN-600: listQuietRestarts reads the restarts Keg reports, and none from a Keg without the field', async () => {
  const at = Date.parse('2026-12-03T13:00:00.000Z');
  const cases: Array<[string, unknown, unknown]> = [
    ['new Keg', { items: [], quiet_restarts: [{ id: 7, service: 'seerr', at, reason: 'unhealthy' }, { id: 8 }] }, [{ id: 7, service: 'seerr', atMs: at }]],
    ['old Keg', { items: [] }, []],
  ];
  for (const [name, payload, expected] of cases) {
    const fake = makeBodyFake(200, payload);
    assert.deepEqual(await minterClient(fake.fetch).listQuietRestarts(MINTER_TOKEN), expected, name);
    assert.equal(fake.calls[0]?.url, 'http://keg.test/api/services/bullpen/self-deploys?limit=50&quiet_restarts=shown', `${name}: Keg counts the list as read only with the marker`);
  }
});
