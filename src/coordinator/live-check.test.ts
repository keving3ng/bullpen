import { test } from 'node:test';
import { roleModel } from '../model-roles.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { ProjectConfig } from '../config.js';
import type { QueryFn } from '../leon/agent.js';
import { routesFromDiff } from './diff-routes.js';
import { enrolledProofs, isEnrolled } from './live-check-proofs.js';
import { LiveCheckGate, liveUrlFor, needsChecker, pagesNamedBy, pagesToCapture, releaseProblem, screenshotRefusal } from './live-check.js';
import type { LiveCheckDeps, LiveCheckInput, ScreenshotPair } from './live-check.js';
import { createChromiumScreenshot, NO_SCREENSHOT_USER } from './live-screenshot.js';
import type { CoordExec } from './coord-exec.js';

const COMMIT = 'a'.repeat(40);
const ORIGIN = 'https://overpour.example.test';
const SECRET = 'held-secret-value-123';
const PNG_BEFORE = new Uint8Array([1, 2, 3]);
const PNG_AFTER = new Uint8Array([4, 5, 6]);

const KEG_PROJECT: ProjectConfig = {
  name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'https://github.com/keving3ng/overpour.git', testCommand: ['npm', 'test'],
  deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: `${ORIGIN}/healthz`,
};

const redact = (text: string): string => text.split(SECRET).join('[redacted]');

test('BULLPEN-90: only a docs-only or test-only change skips the checker; unknown or empty path lists never do', () => {
  const cases: Array<[string[] | undefined, boolean]> = [
    [['README.md', 'docs/guide.md'], false],
    [['src/timer.test.ts', 'tests/test_api.py', 'web/__snapshots__/a.snap'], false],
    [['docs/a.md', 'src/x.spec.tsx'], false],
    [['src/timer.ts', 'README.md'], true],
    [['.github/workflows/test.yml'], true],
    [['src/fixtures/seed.ts'], true],
    [['public/test/app.js'], true],
    [['src/e2e/flow.ts'], true],
    [['CLAUDE.md'], true],
    [undefined, true],
    [[], true],
  ];
  for (const [paths, expected] of cases) assert.equal(needsChecker(paths), expected, JSON.stringify(paths));
});

test('BULLPEN-90: Keg\'s newest release must name the commit and not be a failed state', () => {
  const cases: Array<[Parameters<typeof releaseProblem>[0], boolean]> = [
    [{ id: 'r1', commit: COMMIT, state: 'live' }, true],
    [{ id: 'r1', commit: COMMIT, state: undefined }, false],
    [{ id: 'r1', commit: COMMIT, state: 'deploying' }, false],
    [{ id: 'r1', commit: 'b'.repeat(40), state: 'live' }, false],
    [{ id: 'r1', commit: COMMIT, state: 'rolled_back' }, false],
    [undefined, false],
  ];
  for (const [release, ok] of cases) assert.equal(releaseProblem(release, COMMIT) === undefined, ok, JSON.stringify(release));
});

test('BULLPEN-90: screenshots are refused for sign-in pages, redirects, error pages and anything showing a secret', () => {
  const page = (status: number, body: string): Parameters<typeof screenshotRefusal>[0] => ({ status, location: undefined, body });
  const cases: Array<[Parameters<typeof screenshotRefusal>[0], boolean]> = [
    [page(200, '<html><title>Pour timer</title><p>Timer</p></html>'), true],
    [page(302, ''), false],
    [page(401, 'nope'), false],
    [page(200, '<form><input name="p" type="password"></form>'), false],
    [page(200, '<title>Sign in to Overpour</title>'), false],
    [page(200, `<pre>${SECRET}</pre>`), false],
    [page(200, '<pre>token: abcdefghijklmnopqrstuvwxyz012345</pre>'), false],
    [page(200, '<p>ghp_abcdefghijklmnopqrstuvwxyz0123456789</p>'), false],
  ];
  for (const [input, allowed] of cases) assert.equal(screenshotRefusal(input, redact) === undefined, allowed, input.body || String(input.status));
});

test('BULLPEN-90: the checker may fetch only paths on the live site\'s own origin', () => {
  const cases: Array<[string, string | undefined]> = [
    ['/timer?x=1', `${ORIGIN}/timer?x=1`],
    ['https://evil.example/', undefined],
    ['//evil.example/', undefined],
    ['timer', undefined],
    ['/\\evil.example', undefined],
  ];
  for (const [path, expected] of cases) assert.equal(liveUrlFor(ORIGIN, path), expected, path);
});

interface Script {
  calls: Array<[string, unknown]>;
  throws?: boolean;
}

interface Fixture {
  deps: LiveCheckDeps;
  queries: Array<Options | undefined>;
  sent: ScreenshotPair[];
  logs: string[];
  fetched: string[];
}

function fixture(script: Script, overrides: { home?: string; dom?: string; release?: unknown; shots?: Uint8Array[]; deployment?: string; health?: string[] } = {}): Fixture {
  const queries: Array<Options | undefined> = [];
  const sent: ScreenshotPair[] = [];
  const logs: string[] = [];
  const fetched: string[] = [];
  let tools: SdkMcpToolDefinition[] = [];
  const shots = [...(overrides.shots ?? [PNG_BEFORE, PNG_AFTER])];
  const healthBodies = [...(overrides.health ?? [])];
  const query: QueryFn = (params) => {
    queries.push(params.options);
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (script.throws === true) throw new Error('claude would not start');
      for (const [name, input] of script.calls) {
        const found = tools.find((candidate) => candidate.name === name);
        assert.ok(found, `tool ${name}`);
        await found.handler(input as Record<string, unknown>, {});
      }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's' } as unknown as SDKMessage;
    })();
  };
  const fakeFetch = (async (url: string | URL | Request) => {
    const text = String(url);
    fetched.push(text);
    const path = new URL(text).pathname;
    const body = path === '/' || path === '/settings' ? overrides.home ?? '<title>Pour</title><p>Timer: 3:00</p>' : path === '/healthz' ? healthBodies.shift() ?? 'ok' : 'not found';
    return new Response(body, { status: path === '/' || path === '/healthz' || path === '/settings' ? 200 : 404 });
  }) as typeof fetch;
  const deps: LiveCheckDeps = {
    query,
    fetch: fakeFetch,
    redact,
    buildServer: (list) => {
      tools = list;
      return {} as McpSdkServerConfigWithInstance;
    },
    dataDir: mkdtempSync(join(tmpdir(), 'bullpen-live-')),
    now: () => Date.now(),
    sleep: async () => undefined,
    deployWaitMs: 0,
    releases: async () => overrides.release ?? { items: [{ id: 'rel-1', commit: COMMIT, state: 'live' }] },
    screenshot: async () => ({ png: shots.shift() ?? PNG_AFTER, dom: overrides.dom ?? '<html><p>Timer</p></html>' }),
    pushDeployment: async () => overrides.deployment,
    sendScreenshots: async (pair) => {
      sent.push(pair);
    },
    log: (_runId, stage, message) => logs.push(`${stage}: ${message}`),
  };
  return { deps, queries, sent, logs, fetched };
}

function input(overrides: Partial<LiveCheckInput> = {}): LiveCheckInput {
  return {
    runId: 'run-1',
    project: KEG_PROJECT,
    ticket: { id: 'POUR-7', title: 'Add pour timer', description: 'Timer', acceptance: 'The home page shows a timer' },
    commit: COMMIT,
    changedPaths: ['src/timer.ts'],
    onMain: true,
    kegTokens: async () => ['keg-token'],
    releaseVerified: false,
    plainLine: 'The pour page shows a countdown timer',
    ...overrides,
  };
}

const MET = ['submit_check', { criteria: [{ criterion: 'The home page shows a timer', result: 'met', evidence: 'GET / shows Timer: 3:00' }], visible_change: true }] as [string, unknown];
const NOT_MET = ['submit_check', { criteria: [{ criterion: 'The home page shows a timer', result: 'not_met', evidence: 'GET / has no timer' }], visible_change: false }] as [string, unknown];
const FETCH_HOME = ['fetch_live', { path: '/' }] as [string, unknown];

test('BULLPEN-90: a passing check sends Kevin before and after screenshots with one plain line; the checker is fresh, tool-less and on the cheap model', async () => {
  const f = fixture({ calls: [FETCH_HOME, MET] });
  const gate = new LiveCheckGate(f.deps);
  await gate.captureBefore('run-1', KEG_PROJECT);
  const outcome = await gate.verify(input());
  assert.equal(outcome.kind, 'pass');
  assert.match(outcome.kind === 'pass' ? outcome.note : '', new RegExp(`commit ${COMMIT} is live and healthy; acceptance met`));
  const options = f.queries[0];
  assert.deepEqual([options?.model, options?.effort], [roleModel('live_check').model, roleModel('live_check').effort]);
  assert.deepEqual(options?.tools, [], 'no built-in tools: no repo, no shell, no writes');
  assert.deepEqual(options?.settingSources, []);
  assert.equal(options?.persistSession, false);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]?.caption, 'Live now: The pour page shows a countdown timer');
  assert.deepEqual([...(f.sent[0]?.before ?? [])], [...PNG_BEFORE]);
  assert.deepEqual([...(f.sent[0]?.after ?? [])], [...PNG_AFTER]);
});

test('BULLPEN-98: pagesNamedBy takes plain routes from ticket text, not files, folders, commands, URLs or the home page', () => {
  const cases: Array<[string, string[]]> = [
    ['The /settings page shows a timer', ['/settings']],
    ['Look at `/stats/weekly` and /settings, then /about and /extra', ['/stats/weekly', '/settings']],
    ['edit src/leon/agent.ts and /src/app.ts and /tmp/x.png', []],
    ['Reply /hold or /approve; GET /api/users and /healthz', []],
    ['see https://example.com/pricing and the / page, a/b too', []],
    ['/settings and again /settings', ['/settings']],
    ['/Settings.json and /UPPER', []],
  ];
  for (const [text, expected] of cases) assert.deepEqual(pagesNamedBy(text), expected, text);
});

test('BULLPEN-98: a ticket naming /settings gets a before and after pair for that page too, captioned with the route', async () => {
  const b2 = new Uint8Array([7]);
  const a2 = new Uint8Array([8]);
  const f = fixture({ calls: [FETCH_HOME, MET] }, { shots: [PNG_BEFORE, b2, PNG_AFTER, a2] });
  const gate = new LiveCheckGate(f.deps);
  await gate.captureBefore('run-1', KEG_PROJECT, ['/settings']);
  const ticket = { id: 'POUR-7', title: 'Add pour timer', description: 'Timer on the /settings page', acceptance: 'The home page shows a timer' };
  const outcome = await gate.verify(input({ ticket }));
  assert.equal(outcome.kind, 'pass');
  assert.deepEqual(f.sent.map((pair) => pair.caption), ['Live now: The pour page shows a countdown timer', 'Live now: The pour page shows a countdown timer (/settings)']);
  assert.deepEqual([...(f.sent[1]?.before ?? [])], [...b2]);
  assert.deepEqual([...(f.sent[1]?.after ?? [])], [...a2]);
});

test('BULLPEN-90: a broken change, a checker that cannot run, and a release that is not the commit all block; none is a pass', async () => {
  const cases: Array<[string, Script, Parameters<typeof fixture>[1], RegExp]> = [
    ['broken change', { calls: [FETCH_HOME, NOT_MET] }, {}, /does not meet the ticket: not_met: The home page shows a timer/],
    ['checker cannot start', { calls: [], throws: true }, {}, /could not give a verdict \(the checker could not run: claude would not start\); this is an error, not a pass/],
    ['no verdict', { calls: [FETCH_HOME] }, {}, /the checker gave no verdict/],
    ['verdict without looking', { calls: [MET] }, {}, /never read the live site/],
    ['another commit live', { calls: [FETCH_HOME, MET] }, { release: { items: [{ id: 'rel-0', commit: 'b'.repeat(40), state: 'live' }] } }, /newest release is commit b{40}, not a{40}/],
    ['push, never deployed', { calls: [FETCH_HOME, MET] }, { deployment: 'GitHub records no deployment of commit' }, /GitHub records no deployment/],
  ];
  for (const [label, script, overrides, reason] of cases) {
    const f = fixture(script, overrides);
    const project: ProjectConfig = label.startsWith('push') ? { ...KEG_PROJECT, deploy: { kind: 'push' } } : KEG_PROJECT;
    const outcome = await new LiveCheckGate(f.deps).verify(input({ project }));
    assert.equal(outcome.kind, 'blocked', label);
    assert.match(outcome.kind === 'blocked' ? outcome.reason : '', reason, label);
    assert.deepEqual(f.sent, [], `${label}: no screenshots`);
  }
  const f = fixture({ calls: [FETCH_HOME, ['submit_check', { criteria: [{ criterion: 'Leon retries', result: 'not_observable', evidence: 'internal' }], visible_change: false }]] });
  const outcome = await new LiveCheckGate(f.deps).verify(input());
  assert.equal(outcome.kind === 'blocked' ? outcome.cause : 'pass', 'user_input');
});

test('BULLPEN-90: docs-only changes skip the checker but still need the release live and healthy', async () => {
  const f = fixture({ calls: [] });
  const outcome = await new LiveCheckGate(f.deps).verify(input({ changedPaths: ['README.md'] }));
  assert.equal(outcome.kind, 'pass');
  assert.equal(f.queries.length, 0, 'no checker ran');
  assert.ok(f.fetched.includes(`${ORIGIN}/healthz`), 'health still checked');
});

test('BULLPEN-90: no screenshot of a sign-in page or a secret, whether the raw page or the rendered one shows it; never of a prototype', async () => {
  const cases: Array<[string, Parameters<typeof fixture>[1], ProjectConfig, string]> = [
    ['raw sign-in', { home: '<title>Log in</title><input type="password">' }, KEG_PROJECT, 'sign-in page'],
    ['rendered secret', { dom: `<p>${SECRET}</p>` }, KEG_PROJECT, 'the rendered page'],
    ['prototype', {}, { ...KEG_PROJECT, prototype: 'proto-x' }, ''],
  ];
  for (const [label, overrides, project, logged] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] }, overrides);
    const gate = new LiveCheckGate({ ...f.deps, prototypeHealth: async () => ({ ok: true, release_id: 'rel-1' }) });
    await gate.captureBefore('run-1', project);
    assert.equal((await gate.verify(input({ project }))).kind, 'pass', label);
    assert.deepEqual(f.sent, [], label);
    if (logged !== '') assert.ok(f.logs.some((line) => line.includes(logged)), label);
  }
});

test('BULLPEN-179: a picture Kevin asks for keeps the page guards, and no browser opens an unregistered prototype or runs while screenshots are off (security)', async () => {
  const cases: Array<[string, Parameters<typeof fixture>[1], Partial<ProjectConfig>, boolean, boolean]> = [
    ['own project', {}, {}, true, true],
    ['sign-in page', { home: '<title>Log in</title><input type="password">' }, {}, true, false],
    ['rendered secret', { dom: `<p>${SECRET}</p>` }, {}, true, false],
    ['prototype', {}, { prototype: 'proto-x' }, true, false],
    ['screenshots off', {}, {}, false, false],
  ];
  for (const [label, overrides, project, on, taken] of cases) {
    const f = fixture({ calls: [] }, overrides);
    const { screenshot, ...off } = f.deps;
    const opened: string[] = [];
    const camera: LiveCheckDeps['screenshot'] = async (url) => { opened.push(url); assert.ok(screenshot); return screenshot(url); };
    const gate = new LiveCheckGate(on ? { ...off, screenshot: camera } : off);
    const target = { ...KEG_PROJECT, ...project };
    assert.equal((await gate.photographOnRequest(target)) !== undefined, taken, label);
    assert.equal(gate.canPhotographOnRequest(target), on && target.prototype === undefined, label);
    assert.deepEqual(opened, taken || label === 'rendered secret' ? [`${ORIGIN}/`] : [], label);
  }
});

test('BULLPEN-90 (directive #27): the browser runs only as the screenshot user, one load per shot, one shot at a time, its processes killed around it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'live-shot-test-'));
  const calls: string[] = [];
  const exec: CoordExec = async (args) => {
    const shot = args.find((arg) => arg.startsWith('--screenshot='));
    if (shot === undefined) {
      calls.push(args.join(' '));
      return { code: 0, stdout: '', stderr: '' };
    }
    calls.push(`chromium ${args.at(-1)} dom=${args.includes('--dump-dom')}`);
    await new Promise((resolve) => setImmediate(resolve));
    if (args.at(-1)?.endsWith('/broken') === true) return { code: 1, stdout: '', stderr: '' };
    if (args.at(-1)?.endsWith('/hangs') === true) return new Promise(() => undefined);
    writeFileSync(shot.slice('--screenshot='.length), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]));
    return { code: 0, stdout: `<p>${args.at(-1)}</p>`, stderr: '' };
  };
  await assert.rejects(createChromiumScreenshot({ dataDir, user: undefined, exec })(`${ORIGIN}/`), { message: NO_SCREENSHOT_USER });
  assert.deepEqual(calls, []);

  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const screenshot = createChromiumScreenshot({ dataDir, user, exec, timeoutMs: 1_000 });
  const [first, broken, hangs] = await Promise.allSettled([screenshot(`${ORIGIN}/a`), screenshot(`${ORIGIN}/broken`), screenshot(`${ORIGIN}/hangs`)]);
  assert.equal(first.status === 'fulfilled' ? first.value.dom : '', `<p>${ORIGIN}/a</p>`, 'the DOM checked is from the load that was photographed');
  assert.equal(broken.status, 'rejected');
  assert.match(hangs.status === 'rejected' ? String(hangs.reason) : '', /took longer/, 'a page that never loads fails instead of holding the run');
  const kill = 'sh -c kill -KILL -1';
  assert.deepEqual(calls, [kill, `chromium ${ORIGIN}/a dom=true`, kill, kill, `chromium ${ORIGIN}/broken dom=true`, kill, kill, `chromium ${ORIGIN}/hangs dom=true`, kill]);
});

test('BULLPEN-90 (directive #27): the browser\'s network reaches only the photographed origin, through a proxy that closes with the shot', async () => {
  const servers: Server[] = [];
  const listen = async (server: Server): Promise<number> => {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };
  const site = await listen(createServer((_req, res) => res.end('origin')));
  const other = await listen(createServer((_req, res) => res.end('other')));
  const tls = await listen(createNetServer((socket) => socket.pipe(socket)));
  type Answer = string | number;
  const viaProxy = (port: number, method: string, path: string): Promise<Answer> => new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path });
    req.on('connect', (res: IncomingMessage, socket: Socket) => {
      if (res.statusCode !== 200) return resolve(res.statusCode ?? 0);
      socket.once('data', (data) => { resolve(String(data)); socket.destroy(); });
      socket.write('tunnel');
    });
    req.on('response', (res: IncomingMessage) => {
      let body = '';
      res.on('data', (chunk) => { body += String(chunk); });
      res.on('end', () => resolve(res.statusCode === 200 ? body : res.statusCode ?? 0));
    });
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
    req.end();
  });
  const seen: Record<string, Answer[]> = {};
  let proxyPort = 0;
  const exec: CoordExec = async (args) => {
    const shot = args.find((arg) => arg.startsWith('--screenshot='));
    if (shot === undefined) return { code: 0, stdout: '', stderr: '' };
    proxyPort = Number(args.find((arg) => arg.startsWith('--proxy-server='))?.split(':').at(-1));
    assert.ok(args.includes('--proxy-bypass-list=<-loopback>'), 'loopback goes through the proxy too');
    const page = args.at(-1) ?? '';
    seen[page] = await Promise.all(page.startsWith('https:')
      ? [viaProxy(proxyPort, 'CONNECT', `127.0.0.1:${tls}`), viaProxy(proxyPort, 'CONNECT', `127.0.0.1:${other}`), viaProxy(proxyPort, 'GET', `http://127.0.0.1:${tls}/`)]
      : [viaProxy(proxyPort, 'GET', `http://127.0.0.1:${site}/x`), viaProxy(proxyPort, 'GET', `http://127.0.0.1:${other}/`),
        viaProxy(proxyPort, 'GET', `http://localhost:${site}/`), viaProxy(proxyPort, 'CONNECT', `127.0.0.1:${site}`)]);
    writeFileSync(shot.slice('--screenshot='.length), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { code: 0, stdout: '<p></p>', stderr: '' };
  };
  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const screenshot = createChromiumScreenshot({ dataDir: mkdtempSync(join(tmpdir(), 'live-shot-net-')), user, exec });
  await screenshot(`http://127.0.0.1:${site}/`);
  await screenshot(`https://127.0.0.1:${tls}/`);
  assert.deepEqual(seen, {
    [`http://127.0.0.1:${site}/`]: ['origin', 403, 403, 403],
    [`https://127.0.0.1:${tls}/`]: ['tunnel', 403, 403],
  });
  assert.equal(await viaProxy(proxyPort, 'GET', `http://127.0.0.1:${site}/`), 'ECONNREFUSED', 'the proxy closes with the shot');
  for (const server of servers) server.close();
});

test('BULLPEN-493: a prototype is photographed only at its registered address (security)', async () => {
  const address = 'https://gut.protos.keg.example.test';
  const prototype: ProjectConfig = { ...KEG_PROJECT, name: 'proto-gut', prototype: 'gut', healthUrl: undefined } as ProjectConfig;
  const cases: Array<[string, string | undefined, boolean]> = [
    ['registered', `${address}/`, true],
    ['no record', undefined, false],
    ['plain http', 'http://gut.protos.keg.example.test/', false],
    ['another prototype', 'https://other.protos.keg.example.test/', false],
    ['not a prototype host', 'https://workbench.keg.example.test/', false],
    ['not an address', 'gut', false],
  ];
  for (const [label, registered, taken] of cases) {
    const f = fixture({ calls: [] });
    const { screenshot, ...off } = f.deps;
    const opened: string[] = [];
    const camera: LiveCheckDeps['screenshot'] = async (url) => { opened.push(url); assert.ok(screenshot); return screenshot(url); };
    const gate = new LiveCheckGate({ ...off, screenshot: camera, prototypeAddress: async (name) => (name === 'gut' ? registered : undefined) });
    assert.equal((await gate.photographOnRequest(prototype)) !== undefined, taken, label);
    assert.deepEqual(opened, taken ? [`${address}/`] : [], label);
    assert.deepEqual(f.fetched, taken ? [`${address}/`] : [], label);
  }
});

test('BULLPEN-493: a failed prototype address lookup takes no picture and logs why', async () => {
  const prototype: ProjectConfig = { ...KEG_PROJECT, name: 'proto-gut', prototype: 'gut', healthUrl: undefined } as ProjectConfig;
  const f = fixture({ calls: [] });
  const logged: string[] = [];
  const gate = new LiveCheckGate({
    ...f.deps,
    prototypeAddress: async () => { throw new Error('Keg timed out'); },
    redact: (text) => text.replace('Keg', '[redacted]'),
    log: (_runId, kind, message) => { logged.push(`${kind}: ${message}`); },
  });
  assert.equal(await gate.photographOnRequest(prototype), undefined);
  assert.deepEqual(logged, ['live_check_screenshot: no screenshot: could not look up prototype gut: [redacted] timed out']);
  assert.deepEqual(f.fetched, []);
});

test('BULLPEN-493: a prototype page\'s redirects and subresources cannot leave its registered address (security)', async () => {
  const address = 'https://gut.protos.keg.example.test';
  const elsewhere = ['other.protos.keg.example.test:443', 'gut.protos.keg.example.test:8410', 'workbench:80', '127.0.0.1:8410'];
  const answers: Array<number | undefined> = [];
  const tunnel = (port: number, target: string): Promise<number | undefined> => new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    req.on('connect', (res: IncomingMessage, socket: Socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('error', () => resolve(undefined));
    req.end();
  });
  const exec: CoordExec = async (args) => {
    const shot = args.find((arg) => arg.startsWith('--screenshot='));
    if (shot === undefined) return { code: 0, stdout: '', stderr: '' };
    const port = Number(args.find((arg) => arg.startsWith('--proxy-server='))?.split(':').at(-1));
    answers.push(...await Promise.all(elsewhere.map((target) => tunnel(port, target))));
    writeFileSync(shot.slice('--screenshot='.length), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    return { code: 0, stdout: '<p></p>', stderr: '' };
  };
  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  const f = fixture({ calls: [] });
  const camera = createChromiumScreenshot({ dataDir: f.deps.dataDir, user, exec });
  const gate = new LiveCheckGate({ ...f.deps, screenshot: camera, prototypeAddress: async () => address });
  const prototype: ProjectConfig = { ...KEG_PROJECT, name: 'proto-gut', prototype: 'gut', healthUrl: undefined } as ProjectConfig;
  assert.notEqual(await gate.photographOnRequest(prototype), undefined);
  assert.deepEqual(answers, [403, 403, 403, 403]);

  const redirected = new LiveCheckGate({ ...f.deps, screenshot: camera, prototypeAddress: async () => address, fetch: (async () => new Response('', { status: 302, headers: { location: 'http://workbench/' } })) as typeof fetch });
  assert.equal(await redirected.photographOnRequest(prototype), undefined);
  assert.equal(answers.length, elsewhere.length, 'a redirecting page is never opened');
});

test('release fix: a prototype with no health URL passes on Keg\'s own release health; other projects without one still block', async () => {
  const started = Date.parse('2026-12-08T10:00:00Z');
  const proto: ProjectConfig = { ...KEG_PROJECT, name: 'proto-gut', prototype: 'gut', healthUrl: undefined } as ProjectConfig;
  const after = started / 1000 + 60;
  const release = { id: 'rel-1', commit: null, created: after };
  const healthy = { ok: true, release_id: 'rel-1' };
  const cases: Array<[string, ProjectConfig, object, { ok: boolean; release_id: string } | undefined, 'pass' | 'blocked']> = [
    ['healthy release of this run', proto, release, healthy, 'pass'],
    ['healthy release naming the commit', proto, { ...release, commit: COMMIT, created: 1 }, healthy, 'pass'],
    ['another commit', proto, { ...release, commit: 'b'.repeat(40) }, healthy, 'blocked'],
    ['release older than the run', proto, { ...release, created: started / 1000 - 60 }, healthy, 'blocked'],
    ['health of an older release', proto, release, { ok: true, release_id: 'rel-0' }, 'blocked'],
    ['unhealthy', proto, release, { ok: false, release_id: 'rel-1' }, 'blocked'],
    ['never checked', proto, release, undefined, 'blocked'],
    ['not a prototype', { ...KEG_PROJECT, healthUrl: undefined } as ProjectConfig, { ...release, commit: COMMIT, state: 'live' }, healthy, 'blocked'],
  ];
  for (const [name, project, row, health, expected] of cases) {
    const f = fixture({ calls: [] }, { release: { items: [row] } });
    const gate = new LiveCheckGate({ ...f.deps, prototypeHealth: async () => health });
    const outcome = await gate.verify(input({ project, runStartedAtMs: started }));
    assert.equal(outcome.kind, expected, `${name}: ${JSON.stringify(outcome)}`);
    assert.deepEqual([f.queries.length, f.fetched.length], [0, 0], name);
  }
});

test('BULLPEN-134: a vivisualizer-style release row (no commit, no state) is matched through its deploy job', async () => {
  const row = { id: 'rel-9', job: 'a'.repeat(32), commit: null };
  const job = (overrides: Record<string, unknown>): unknown => ({
    id: 'a'.repeat(32),
    state: 'succeeded',
    result: { health: 'passed', source_commit: { checked: true, commit: COMMIT.toUpperCase() } },
    ...overrides,
  });
  const cases: Array<[string, unknown, boolean | 'unreadable']> = [
    ['job of this commit, healthy', job({}), true],
    ['job of another commit', job({ result: { health: 'passed', source_commit: { checked: true, commit: 'b'.repeat(40) } } }), false],
    ['commit not checked by Keg', job({ result: { health: 'passed', source_commit: { checked: false, commit: COMMIT } } }), false],
    ['health failed', job({ result: { health: 'failed', source_commit: { checked: true, commit: COMMIT } } }), false],
    ['job failed', job({ state: 'failed' }), false],
    ['job unreadable', undefined, 'unreadable'],
  ];
  for (const [name, payload, expected] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] }, { release: { items: [row] } });
    const deployJob = async (): Promise<unknown> => {
      if (expected === 'unreadable') throw new Error('keg 500');
      return payload;
    };
    const outcome = await new LiveCheckGate({ ...f.deps, deployJob }).verify(input());
    assert.equal(outcome.kind === 'pass', expected === true, `${name}: ${JSON.stringify(outcome)}`);
  }
  const vivi: ProjectConfig = { ...KEG_PROJECT, name: 'vivisualizer' };
  const health = JSON.stringify({ status: 'ok', reasons: [] });
  const v = fixture({ calls: [FETCH_HOME, MET] }, { release: { items: [row] }, health: [health, health] });
  const viviGate = new LiveCheckGate({ ...v.deps, perProject: true, deployJob: async () => job({}), uiSmoke: async () => ({ kind: 'passed', after: 'https://a', before: undefined }) });
  await viviGate.captureBefore('run-1', vivi);
  assert.equal((await viviGate.verify(input({ project: vivi }))).kind, 'pass', 'vivisualizer done passes on its job-matched release row');
  const withoutReader = fixture({ calls: [] }, { release: { items: [row] } });
  assert.equal((await new LiveCheckGate(withoutReader.deps).verify(input())).kind, 'blocked', 'no job reader: as before');
});

test('release fix: Bullpen\'s own ticket passes on the self-deploy record and health, with no checker reading its closed page', async () => {
  const f = fixture({ calls: [] });
  const gate = new LiveCheckGate(f.deps);
  assert.equal((await gate.verify(input({ releaseVerified: true, kegTokens: async () => [] }))).kind, 'pass');
  assert.deepEqual([f.queries.length, f.fetched], [0, [`${ORIGIN}/healthz`]]);
  assert.equal((await gate.verify(input({ releaseVerified: false }))).kind, 'blocked');
});

test('BULLPEN-147: only vivisualizer is enrolled by default; a project\'s own live_check_proofs wins, an empty list opts out; per-project off enrols everyone', () => {
  const named = (name: string, liveCheckProofs?: ProjectConfig['liveCheckProofs']): ProjectConfig => (liveCheckProofs === undefined ? { ...KEG_PROJECT, name } : { ...KEG_PROJECT, name, liveCheckProofs });
  const cases: Array<[ProjectConfig, boolean, boolean, string]> = [
    [named('vivisualizer'), true, true, 'built-in enrolment'],
    [named('overpour'), true, false, 'default is off'],
    [named('overpour', ['health']), true, true, 'enrolled by its own list'],
    [named('vivisualizer', []), true, false, 'empty list opts out'],
    [named('overpour'), false, true, 'flag off: everything is checked as before'],
  ];
  for (const [project, perProject, expected, label] of cases) assert.equal(isEnrolled(perProject, project), expected, label);
  assert.deepEqual(enrolledProofs(named('vivisualizer')), ['release', 'health', 'screenshots', 'health_reasons', 'ui_smoke'], 'BULLPEN-134: vivi also rests on its health reasons and ui:smoke screenshots');
});

test('BULLPEN-147: with per-project enrolment on, a proof the project does not name is not required; with it off every proof counts', async () => {
  const wrongCommit = { release: { items: [{ id: 'rel-0', commit: 'b'.repeat(40), state: 'live' }] } };
  const healthOnly: ProjectConfig = { ...KEG_PROJECT, liveCheckProofs: ['health'] };
  const f = fixture({ calls: [FETCH_HOME, MET] }, wrongCommit);
  const skipped = await new LiveCheckGate({ ...f.deps, perProject: true }).verify(input({ project: healthOnly }));
  assert.equal(skipped.kind, 'pass', 'release row not enrolled: not read');
  const g = fixture({ calls: [FETCH_HOME, MET] }, wrongCommit);
  for (const perProject of [false, undefined]) {
    const counted = await new LiveCheckGate({ ...g.deps, perProject }).verify(input({ project: healthOnly }));
    assert.equal(counted.kind, 'blocked', `perProject ${String(perProject)}: the release row still counts`);
  }
});

test('BULLPEN-147: screenshots are taken only for a project whose enrolled proofs include them (and only with per-project enrolment on, else as before)', async () => {
  const cases: Array<[boolean, ProjectConfig['liveCheckProofs'], number]> = [[true, ['release', 'health'], 0], [true, ['screenshots'], 1], [false, ['release', 'health'], 1]];
  for (const [perProject, proofs, sent] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] });
    const gate = new LiveCheckGate({ ...f.deps, perProject });
    const project: ProjectConfig = { ...KEG_PROJECT, liveCheckProofs: proofs ?? [] };
    await gate.captureBefore('run-1', project);
    assert.equal((await gate.verify(input({ project }))).kind, 'pass');
    assert.equal(f.sent.length, sent, JSON.stringify([perProject, proofs]));
  }
});

test('BULLPEN-148: changed page files map to routes for kgeng.dev and vivisualizer only; detail, CMS, test and other files map to none', () => {
  const kgeng = { repo: 'https://github.com/keving3ng/kgeng.dev.git' };
  const vivi = { repo: 'https://github.com/keving3ng/vivisualizer.git' };
  const cases: Array<[Pick<ProjectConfig, 'repo'>, string[] | undefined, string[]]> = [
    [kgeng, ['src/pages/About.tsx', 'src/pages/Trips.tsx', 'src/pages/About.tsx'], ['/about', '/trips']],
    [kgeng, ['src/pages/TripDetail.tsx', 'src/pages/CmsPosts.tsx', 'src/pages/Index.tsx', 'src/pages/CV.test.tsx', 'src/config/paths.ts'], []],
    [vivi, ['web/src/pages/settings.tsx', 'web/src/pages/post-detail.tsx', 'src/routes/settings.ts', 'web/src/pages/prompt-builder.tsx'], ['/settings', '/prompts/new']],
    [vivi, ['src/pages/About.tsx'], []],
    [{ repo: 'https://github.com/keving3ng/overpour.git' }, ['src/pages/About.tsx'], []],
    [kgeng, undefined, []],
  ];
  for (const [project, paths, expected] of cases) assert.deepEqual(routesFromDiff(project, paths), expected, JSON.stringify(paths));
});

test('BULLPEN-148: with diff routes on, a page the diff touched is photographed after the ticket-named pages, at most two extra, and a page that fails the guards is skipped; off, only ticket pages', async () => {
  const project: ProjectConfig = { ...KEG_PROJECT, repo: 'https://github.com/keving3ng/vivisualizer.git' };
  const changedPaths = ['web/src/pages/settings.tsx', 'web/src/pages/exports.tsx', 'web/src/pages/tags.tsx'];
  const cases: Array<[boolean, string[]]> = [[true, ['Live now: The pour page shows a countdown timer', 'Live now: The pour page shows a countdown timer (/settings)']], [false, ['Live now: The pour page shows a countdown timer']]];
  for (const [diffRoutes, captions] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] }, { shots: [PNG_BEFORE, new Uint8Array([7]), PNG_AFTER, new Uint8Array([8])] });
    const gate = new LiveCheckGate({ ...f.deps, diffRoutes });
    await gate.captureBefore('run-1', project, ['/settings', '/exports']);
    assert.equal((await gate.verify(input({ project, changedPaths }))).kind, 'pass');
    assert.deepEqual(f.sent.map((pair) => pair.caption), captions, `diffRoutes ${String(diffRoutes)}`);
    assert.ok(!f.fetched.some((url) => url.endsWith('/tags')), 'the cap keeps a third page out');
  }
});

test('BULLPEN-154: a page the ticket names only as a file gets a before image at dispatch, so the diff-derived route sends a pair; the cap of two still holds and off predicts nothing', async () => {
  const project: ProjectConfig = { ...KEG_PROJECT, repo: 'https://github.com/keving3ng/vivisualizer.git' };
  const ticket = { description: 'Edit web/src/pages/settings.tsx, web/src/pages/exports.tsx and web/src/pages/tags.tsx; the timer in /stats stays' };
  assert.deepEqual(pagesToCapture(project, ticket, true), ['/stats', '/settings'], 'named pages first, then predicted, two in all');
  assert.deepEqual(pagesToCapture(project, ticket, false), ['/stats'], 'off: only the pages the ticket names');
  assert.deepEqual(pagesToCapture(project, { description: 'Edit web/src/pages/settings.tsx' }, true), ['/settings']);
  const f = fixture({ calls: [FETCH_HOME, MET] }, { shots: [PNG_BEFORE, new Uint8Array([7]), PNG_AFTER, new Uint8Array([8])] });
  const gate = new LiveCheckGate({ ...f.deps, diffRoutes: true });
  await gate.captureBefore('run-1', project, pagesToCapture(project, { description: 'Edit web/src/pages/settings.tsx' }, true));
  assert.equal((await gate.verify(input({ project, changedPaths: ['web/src/pages/settings.tsx'] }))).kind, 'pass');
  assert.deepEqual(f.sent.map((pair) => pair.caption), ['Live now: The pour page shows a countdown timer', 'Live now: The pour page shows a countdown timer (/settings)']);
});

test('BULLPEN-134: with health_reasons enrolled, a /health reason the run brought blocks; one there before does not; no before reading blocks any reason', async () => {
  const vivi = (proofs: ProjectConfig['liveCheckProofs']): ProjectConfig => ({ ...KEG_PROJECT, name: 'vivisualizer', liveCheckProofs: proofs });
  const health = (...reasons: string[]): string => JSON.stringify({ status: reasons.length === 0 ? 'ok' : 'degraded', reasons });
  const both: ProjectConfig['liveCheckProofs'] = ['health', 'health_reasons'];
  const cases: Array<[string, ProjectConfig, string | undefined, string, 'pass' | 'blocked']> = [
    ['healthy before and after', vivi(both), health(), health(), 'pass'],
    ['a new reason', vivi(both), health(), health('database_disconnected'), 'blocked'],
    ['a reason that was there before', vivi(both), health('instagram_collection_stale'), health('instagram_collection_stale'), 'pass'],
    ['a reason fixed by the run', vivi(both), health('instagram_collection_stale'), health(), 'pass'],
    ['no before reading, healthy after', vivi(both), undefined, health(), 'pass'],
    ['no before reading, a reason after', vivi(both), undefined, health('instagram_collection_stale'), 'blocked'],
    ['no reasons list after', vivi(both), health(), 'ok', 'blocked'],
    ['proof not enrolled: reasons not read', vivi(['health']), health(), health('database_disconnected'), 'pass'],
  ];
  for (const [name, project, before, after, expected] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] }, { health: before === undefined ? [after] : [before, after] });
    const gate = new LiveCheckGate({ ...f.deps, perProject: true });
    if (before !== undefined) await gate.captureBefore('run-1', project);
    const outcome = await gate.verify(input({ project }));
    assert.equal(outcome.kind, expected, `${name}: ${JSON.stringify(outcome)}`);
  }
});

test('BULLPEN-134: with ui_smoke enrolled, the commit\'s ui-smoke screenshots must have passed in CI, and the pass links before and after', async () => {
  const project: ProjectConfig = { ...KEG_PROJECT, name: 'vivisualizer', liveCheckProofs: ['ui_smoke'] };
  const passed = { kind: 'passed', after: 'https://github.com/o/r/actions/runs/2/artifacts/20', before: 'https://github.com/o/r/actions/runs/1/artifacts/10' } as const;
  const cases: Array<[string, LiveCheckDeps['uiSmoke'], ProjectConfig, string | 'blocked']> = [
    ['passed', async () => passed, project, 'before https://github.com/o/r/actions/runs/1/artifacts/10'],
    ['job failed', async () => ({ kind: 'failed', reason: 'the ui-smoke job did not pass' }), project, 'blocked'],
    ['still pending at the deadline', async () => ({ kind: 'pending', reason: 'not finished' }), project, 'blocked'],
    ['GitHub refused once: blocks at once, no retry', (() => { let calls = 0; return async () => (calls++ === 0 ? Promise.reject(new Error('GitHub HTTP 403')) : passed); })(), project, 'blocked'],
    ['GitHub 5xx until the deadline', async () => Promise.reject(new Error('GitHub HTTP 503')), project, 'blocked'],
    ['GitHub 5xx once, then passed', (() => { let calls = 0; return async () => (calls++ === 0 ? Promise.reject(new Error('GitHub HTTP 502')) : passed); })(), project, 'after https://github.com/o/r/actions/runs/2/artifacts/20'],
    ['no reader', undefined, project, 'blocked'],
    ['not enrolled: never read', async () => Promise.reject(new Error('read')), { ...project, liveCheckProofs: ['health'] }, 'acceptance met'],
  ];
  for (const [name, uiSmoke, target, expected] of cases) {
    const f = fixture({ calls: [FETCH_HOME, MET] });
    let clock = 0;
    const outcome = await new LiveCheckGate({ ...f.deps, now: () => clock, sleep: async (ms) => void (clock += ms), deployWaitMs: 120_000, perProject: true, uiSmoke }).verify(input({ project: target }));
    if (expected === 'blocked') assert.equal(outcome.kind, 'blocked', name);
    else assert.ok(outcome.kind === 'pass' && outcome.note.includes(expected), `${name}: ${JSON.stringify(outcome)}`);
  }
});
