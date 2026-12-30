import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSecretReader, SecretError } from './secrets.js';
import { Redactor } from './store/redact.js';

const BAO_ADDR = 'http://bao.test:8200';
const SECRET_ID = 'secret-id-should-never-leak';
const CLIENT_TOKEN = 'client-token-should-never-leak';
const SECRET_VALUE = 'the-actual-secret-value';

interface RecordedRequest {
  url: string;
  method: string;
  token: string | null;
  body: string | null;
}

type Responder = (request: RecordedRequest, index: number) => Response;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function loginOk(token: string = CLIENT_TOKEN): Response {
  return json(200, { auth: { client_token: token } });
}

function readOk(value: unknown = SECRET_VALUE): Response {
  return json(200, { data: { data: { value } } });
}

function readWithoutValue(): Response {
  return json(200, { data: { data: {} } });
}

function makeFetch(responder: Responder): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      token: headers.get('X-Vault-Token'),
      body: typeof init?.body === 'string' ? init.body : null,
    };
    requests.push(request);
    return responder(request, requests.length - 1);
  };
  return { fetch: fakeFetch as typeof fetch, requests };
}

function makeReader(fakeFetch: typeof fetch, redactor: Redactor = new Redactor()) {
  return createSecretReader({
    baoAddr: BAO_ADDR,
    roleId: 'role-1',
    readSecretId: async () => SECRET_ID,
    fetch: fakeFetch,
    redactor,
  });
}

async function rejection(promise: Promise<unknown>): Promise<SecretError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SecretError, `expected SecretError, got ${String(error)}`);
    return error;
  }
  throw new Error('expected rejection');
}

test('logs in with AppRole then reads kv/data/projects/bullpen/<name> field value', async () => {
  const { fetch: fakeFetch, requests } = makeFetch((request) =>
    request.url.endsWith('/v1/auth/approle/login') ? loginOk() : readOk(),
  );
  const value = await makeReader(fakeFetch).getSecret('github-token');
  assert.equal(value, SECRET_VALUE);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.method, 'POST');
  assert.equal(requests[0]?.url, `${BAO_ADDR}/v1/auth/approle/login`);
  assert.deepEqual(JSON.parse(requests[0]?.body ?? ''), { role_id: 'role-1', secret_id: SECRET_ID });
  assert.equal(requests[1]?.method, 'GET');
  assert.equal(requests[1]?.url, `${BAO_ADDR}/v1/kv/data/projects/bullpen/github-token`);
  assert.equal(requests[1]?.token, CLIENT_TOKEN);
});

test('caches the client token across reads', async () => {
  const { fetch: fakeFetch, requests } = makeFetch((request) =>
    request.url.endsWith('/v1/auth/approle/login') ? loginOk() : readOk(),
  );
  const reader = makeReader(fakeFetch);
  await reader.getSecret('github-token');
  await reader.getSecret('claude-oauth-token');
  const logins = requests.filter((request) => request.method === 'POST');
  assert.equal(logins.length, 1);
  assert.equal(requests.length, 3);
});

test('re-logs-in once on 403 and retries the read', async () => {
  let reads = 0;
  const { fetch: fakeFetch, requests } = makeFetch((request) => {
    if (request.method === 'POST') return loginOk(`token-${requests.length}`);
    reads += 1;
    return reads === 1 ? json(403, { errors: ['permission denied'] }) : readOk();
  });
  const value = await makeReader(fakeFetch).getSecret('github-token');
  assert.equal(value, SECRET_VALUE);
  assert.deepEqual(requests.map((request) => request.method), ['POST', 'GET', 'POST', 'GET']);
  assert.notEqual(requests[1]?.token, requests[3]?.token);
});

test('second 403 is vault_auth_failed', async () => {
  const { fetch: fakeFetch } = makeFetch((request) =>
    request.method === 'POST' ? loginOk() : json(403, {}),
  );
  const error = await rejection(makeReader(fakeFetch).getSecret('github-token'));
  assert.equal(error.code, 'vault_auth_failed');
});

test('login 401 and 403 are vault_auth_failed', async () => {
  for (const status of [401, 403]) {
    const { fetch: fakeFetch } = makeFetch(() => json(status, {}));
    const error = await rejection(makeReader(fakeFetch).getSecret('github-token'));
    assert.equal(error.code, 'vault_auth_failed');
  }
});

test('404 is vault_secret_missing and names the secret', async () => {
  const { fetch: fakeFetch } = makeFetch((request) =>
    request.method === 'POST' ? loginOk() : json(404, {}),
  );
  const error = await rejection(makeReader(fakeFetch).getSecret('keg-token-overpour'));
  assert.equal(error.code, 'vault_secret_missing');
  assert.ok(error.message.includes('keg-token-overpour'));
  assert.ok(error.message.includes('vault_secret_missing'));
});

test('missing or non-string value field is vault_secret_missing', async () => {
  for (const read of [readWithoutValue, () => readOk(42), () => readOk(null)]) {
    const { fetch: fakeFetch } = makeFetch((request) =>
      request.method === 'POST' ? loginOk() : read(),
    );
    const error = await rejection(makeReader(fakeFetch).getSecret('github-token'));
    assert.equal(error.code, 'vault_secret_missing');
  }
});

test('network error is vault_unavailable', async () => {
  const failingFetch = (async (): Promise<Response> => {
    throw new TypeError(`fetch failed for ${SECRET_ID}`);
  }) as typeof fetch;
  const error = await rejection(makeReader(failingFetch).getSecret('github-token'));
  assert.equal(error.code, 'vault_unavailable');
  assert.ok(!error.message.includes(SECRET_ID));
});

test('5xx on login or read is vault_unavailable', async () => {
  const loginDown = makeFetch(() => json(503, {}));
  const loginError = await rejection(makeReader(loginDown.fetch).getSecret('github-token'));
  assert.equal(loginError.code, 'vault_unavailable');

  const readDown = makeFetch((request) => (request.method === 'POST' ? loginOk() : json(500, {})));
  const readError = await rejection(makeReader(readDown.fetch).getSecret('github-token'));
  assert.equal(readError.code, 'vault_unavailable');
});

test('every returned value is registered with the redactor', async () => {
  const redactor = new Redactor();
  const { fetch: fakeFetch } = makeFetch((request) =>
    request.method === 'POST' ? loginOk() : readOk(),
  );
  await makeReader(fakeFetch, redactor).getSecret('github-token');
  assert.equal(redactor.redact(`leaked ${SECRET_VALUE} here`), 'leaked [redacted] here');
});

test('error messages never contain the secret id or token', async () => {
  const scenarios: Responder[] = [
    () => json(401, { secret_id: SECRET_ID }),
    (request) => (request.method === 'POST' ? loginOk() : json(403, { token: CLIENT_TOKEN })),
    (request) => (request.method === 'POST' ? loginOk() : json(404, {})),
    (request) => (request.method === 'POST' ? loginOk() : json(500, {})),
  ];
  for (const responder of scenarios) {
    const error = await rejection(makeReader(makeFetch(responder).fetch).getSecret('github-token'));
    assert.ok(!error.message.includes(SECRET_ID));
    assert.ok(!error.message.includes(CLIENT_TOKEN));
  }
});

test('unreadable secret id file is vault_auth_failed', async () => {
  const { fetch: fakeFetch } = makeFetch(() => loginOk());
  const reader = createSecretReader({
    baoAddr: BAO_ADDR,
    roleId: 'role-1',
    readSecretId: async () => {
      throw new Error('ENOENT');
    },
    fetch: fakeFetch,
    redactor: new Redactor(),
  });
  const error = await rejection(reader.getSecret('github-token'));
  assert.equal(error.code, 'vault_auth_failed');
});

test('rejects secret names that could escape the kv prefix', async () => {
  const { fetch: fakeFetch, requests } = makeFetch(() => readOk());
  const reader = makeReader(fakeFetch);
  const error = await rejection(reader.getSecret('keg-token-../other' as `keg-token-${string}`));
  assert.equal(error.code, 'vault_secret_missing');
  assert.equal(requests.length, 0);
});

function hangingFetch(signals: (AbortSignal | undefined)[], answerLogin: boolean): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    signals.push(signal);
    if (answerLogin && String(input).endsWith('/v1/auth/approle/login')) return loginOk();
    return new Promise<Response>((_resolve, reject) => {
      const keepAlive = setInterval(() => undefined, 1_000);
      signal?.addEventListener('abort', () => {
        clearInterval(keepAlive);
        reject(signal.reason);
      });
    });
  }) as typeof fetch;
}

function makeTimedReader(fakeFetch: typeof fetch): ReturnType<typeof createSecretReader> {
  return createSecretReader({
    baoAddr: BAO_ADDR,
    roleId: 'role-1',
    readSecretId: async () => SECRET_ID,
    fetch: fakeFetch,
    redactor: new Redactor(),
    timeoutMs: 20,
  });
}

test('a login that never answers times out as vault_unavailable', async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const error = await rejection(makeTimedReader(hangingFetch(signals, false)).getSecret('github-token'));
  assert.equal(error.code, 'vault_unavailable');
  assert.equal(signals.length, 2, "the login is retried once");
  assert.ok(signals[0] instanceof AbortSignal);
});

test('a read that never answers times out as vault_unavailable, after one retry', async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const error = await rejection(makeTimedReader(hangingFetch(signals, true)).getSecret('github-token'));
  assert.equal(error.code, 'vault_unavailable');
  assert.equal(signals.length, 3, 'login and read, then the one retry: the read only, the token is cached');
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
});

test('Factory slowdown: one transient vault_unavailable (a 503 read) is retried once and the secret is returned', async () => {
  const { fetch: fakeFetch, requests } = makeFetch((request, index) => {
    if (request.url.endsWith('/v1/auth/approle/login')) return loginOk();
    return index === 1 ? json(503, { errors: ['sealed'] }) : readOk();
  });
  const value = await makeReader(fakeFetch).getSecret('github-token');
  assert.equal(value, SECRET_VALUE);
  assert.equal(requests.filter((r) => r.method === 'GET').length, 2, 'the failed read was retried once');
});

test('BULLPEN-217: checkHealth reports up or down and when the store last answered, with no login and no secret', async () => {
  const start = Date.parse('2026-12-17T09:00:00.000Z');
  const HOUR_MS = 3_600_000;
  const cases: [string, () => Response, { reachable: boolean; state: string }][] = [
    ['unsealed', () => json(200, { version: CLIENT_TOKEN }), { reachable: true, state: 'up' }],
    ['sealed', () => json(503, { version: CLIENT_TOKEN }), { reachable: false, state: 'sealed' }],
    ['not initialized', () => json(501, {}), { reachable: false, state: 'not_initialized' }],
    ['other failure', () => json(500, {}), { reachable: false, state: 'error' }],
    ['network error', () => { throw new TypeError(`fetch failed for ${SECRET_ID}`); }, { reachable: false, state: 'no_answer' }],
  ];
  for (const [label, health, expected] of cases) {
    let clock = start;
    const { fetch: fakeFetch, requests } = makeFetch((request) => {
      if (request.url.includes('/v1/sys/health')) return health();
      return request.method === 'POST' ? loginOk() : readOk();
    });
    const reader = createSecretReader({ baoAddr: BAO_ADDR, roleId: 'role-1', readSecretId: async () => SECRET_ID, fetch: fakeFetch, redactor: new Redactor(), now: () => clock });
    const lastReachedAt = (time: number): string | null => (expected.reachable ? new Date(time).toISOString() : null);
    assert.deepEqual(await reader.checkHealth(), { ...expected, checkedAt: new Date(start).toISOString(), lastReachedAt: lastReachedAt(start) }, `${label}: before any read`);
    assert.deepEqual(requests.map(({ method, token, body }) => ({ method, token, body })), [{ method: 'GET', token: null, body: null }], `${label}: one GET, no credentials`);

    await reader.getSecret('github-token');
    clock += HOUR_MS;
    const later = await reader.checkHealth();
    assert.deepEqual(later, { ...expected, checkedAt: new Date(clock).toISOString(), lastReachedAt: new Date(expected.reachable ? clock : start).toISOString() }, `${label}: after a read`);
    for (const hidden of [SECRET_VALUE, SECRET_ID, CLIENT_TOKEN]) assert.ok(!JSON.stringify(later).includes(hidden), label);
  }
});

test('BULLPEN-217: a store that never answers the health check is down, not a hang', async () => {
  const health = await makeTimedReader(hangingFetch([], false)).checkHealth();
  assert.equal(health.state, 'no_answer');
});

test('token secrets have all whitespace removed, including a line break from a wrapped paste', async () => {
  const wrapped = 'sk-ant-oat01-abcdefgh\nijklmnop  \r\n';
  const redactor = new Redactor();
  const { fetch: fakeFetch } = makeFetch((_request, index) => (index === 0 ? loginOk() : readOk(wrapped)));
  const reader = makeReader(fakeFetch, redactor);
  const value = await reader.getSecret('claude-oauth-token');
  assert.equal(value, 'sk-ant-oat01-abcdefghijklmnop');
  assert.equal(redactor.redact(`x ${value} y`).includes(value), false);
  assert.equal(redactor.redact(`log ${wrapped}`).includes('ijklmnop'), false);
});

test('getSecretMetadata reads updated_time and current_version from the metadata path', async () => {
  const { fetch: fakeFetch, requests } = makeFetch((request) => {
    if (request.url.endsWith('/v1/auth/approle/login')) return loginOk();
    return json(200, { data: { current_version: 4, updated_time: '2026-11-01T00:00:00Z', versions: {} } });
  });
  const metadata = await makeReader(fakeFetch).getSecretMetadata('rotation-canary');
  assert.deepEqual(metadata, { updatedTime: '2026-11-01T00:00:00Z', version: 4 });
  assert.equal(requests[1]?.url, `${BAO_ADDR}/v1/kv/metadata/projects/bullpen/rotation-canary`);
});

test('putSecret registers the value with the redactor before the request and sends cas', async () => {
  const redactor = new Redactor();
  const newValue = 'brand-new-secret-value';
  const { fetch: fakeFetch, requests } = makeFetch((request) => {
    assert.equal(redactor.redact(newValue), '[redacted]', 'value registered before any request');
    if (request.url.endsWith('/v1/auth/approle/login')) return loginOk();
    return json(200, { data: { version: 6 } });
  });
  assert.equal(await makeReader(fakeFetch, redactor).putSecret('rotation-canary', newValue, 5), 6);
  const write = requests[1];
  assert.equal(write?.method, 'POST');
  assert.equal(write?.url, `${BAO_ADDR}/v1/kv/data/projects/bullpen/rotation-canary`);
  assert.deepEqual(JSON.parse(write?.body ?? '{}'), { options: { cas: 5 }, data: { value: newValue } });
});

test('putSecret CAS mismatch → vault_cas_conflict without the value in the error', async () => {
  const newValue = 'brand-new-secret-value';
  const { fetch: fakeFetch } = makeFetch((request) => {
    if (request.url.endsWith('/v1/auth/approle/login')) return loginOk();
    return json(400, { errors: ['check-and-set parameter did not match the current version'] });
  });
  const error = await rejection(makeReader(fakeFetch).putSecret('rotation-canary', newValue, 5));
  assert.equal(error.code, 'vault_cas_conflict');
  assert.ok(!error.message.includes(newValue));
});

test('BULLPEN-206: a metadata body that does not parse is vault_bad_response, not an outage', async () => {
  const { fetch: fakeFetch } = makeFetch((request) => (request.url.includes('/metadata/') ? json(200, {}) : loginOk()));
  const error = await rejection(makeReader(fakeFetch).getSecretMetadata('github-token'));
  assert.equal(error.code, 'vault_bad_response');
});

test('BULLPEN-577: a failed read keeps what caused it as a short kind, never the response body', async () => {
  const read = (status: number): Responder => (request) => (request.url.endsWith('/v1/auth/approle/login') ? loginOk() : json(status, { errors: ['body-text'] }));
  const cases: [string, Responder, string, string?][] = [
    ['read refused twice', read(403), 'http_403', 'vault_auth_failed'],
    ['read answered 503', read(503), 'http_503'],
    ['timed out', () => { throw new DOMException('slow', 'TimeoutError'); }, 'timeout'],
    ['connection refused', () => { throw new TypeError('fetch failed'); }, 'network'],
    ['login answered 502', () => json(502, { errors: ['body-text'] }), 'http_502'],
    ['read answered 429', read(429), 'http_429'],
  ];
  for (const [name, responder, kind, code = 'vault_unavailable'] of cases) {
    const error = await rejection(makeReader(makeFetch(responder).fetch).getSecret('github-token'));
    assert.deepEqual([error.code, error.failureKind], [code, kind], name);
    assert.doesNotMatch(error.message, /body-text/, name);
  }
});

test('INFRA-424: the reviewer key is read from kv/data/infra/keg-reviewer/key unaltered and redacted', async () => {
  const key = 'reviewer key with spaces 0123456789';
  const { fetch: fakeFetch, requests } = makeFetch((request) => (request.url.endsWith('/v1/auth/approle/login') ? loginOk() : readOk(key)));
  const redactor = new Redactor();
  assert.equal(await makeReader(fakeFetch, redactor).getReviewerKey(), key);
  assert.equal(requests[1]?.url, `${BAO_ADDR}/v1/kv/data/infra/keg-reviewer/key`);
  assert.equal(redactor.redact(`leaked ${key}`).includes(key), false);
});

test('INFRA-424: an empty or denied reviewer key is an error, never a signing key', async () => {
  const cases: [Response, string][] = [[readOk(''), 'vault_secret_missing'], [json(403, {}), 'vault_auth_failed'], [json(404, {}), 'vault_secret_missing']];
  for (const [response, code] of cases) {
    const { fetch: fakeFetch } = makeFetch((request) => (request.url.endsWith('/v1/auth/approle/login') ? loginOk() : response.clone()));
    assert.equal((await rejection(makeReader(fakeFetch).getReviewerKey())).code, code, code);
  }
});
