import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHealthServer } from '../health.js';
import type { HealthDeps } from '../health.js';
import { openDatabase } from '../store/db.js';
import {
  ASSET_CACHE_CONTROL,
  contentSecurityPolicy,
  defaultSiteDir,
  INDEX_CACHE_CONTROL,
  loadStaticSite,
} from './static.js';
import type { StaticSite } from './static.js';
import { clientAddress } from './client-gate.js';

const NOW = new Date('2026-12-03T19:00:00Z');
const STATUS_OK = 200;
const STATUS_FORBIDDEN = 403;
const STATUS_NOT_FOUND = 404;
const STATUS_UNAVAILABLE = 503;
const PUBLIC_URL = 'https://bullpen.example.test';
/** The test gate refuses this forwarded address (the real gate is tested in client-gate.test.ts). */
const REFUSED_CLIENT = '172.27.0.2';
const EXPECTED_CSP =
  "default-src 'self'; connect-src 'self' wss://bullpen.example.test; img-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const INDEX_BODY = '<!doctype html><title>fixture index</title>';
const APP_NAME = 'app-ABCD1234.js';
const STYLES_NAME = 'styles-ABCD1234.css';
const APP_BODY = 'console.log("app");';

interface Harness {
  base: string;
}

/** A site directory like dist/web: index.html, assets/ with a script, a stylesheet and files that must not be served. */
function makeSiteDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-static-'));
  mkdirSync(join(dir, 'assets', 'nested'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), INDEX_BODY);
  writeFileSync(join(dir, 'static.js'), 'server code');
  writeFileSync(join(dir, 'assets', APP_NAME), APP_BODY);
  writeFileSync(join(dir, 'assets', STYLES_NAME), 'body{}');
  writeFileSync(join(dir, 'assets', `${APP_NAME}.map`), '{}');
  writeFileSync(join(dir, 'assets', 'notes.txt'), 'not an asset');
  writeFileSync(join(dir, 'assets', 'nested', 'deep.js'), 'nested');
  return dir;
}

async function withSite(site: StaticSite, run: (harness: Harness) => Promise<void>): Promise<void> {
  const web = { publicOrigin: '', allowClient: (req: IncomingMessage) => clientAddress(req) !== REFUSED_CLIENT, auth: { db: openDatabase(':memory:'), now: () => NOW }, site };
  const deps: HealthDeps = {
    startedAt: NOW.getTime(),
    isDbOk: () => true,
    lastPollOkAt: () => undefined,
    lastSchedulerTickAt: () => undefined,
    now: () => NOW.getTime(),
    web,
  };
  const server = createHealthServer(deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  web.publicOrigin = `http://127.0.0.1:${port}`;
  try {
    await run({ base: web.publicOrigin });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function withFixtureSite(run: (harness: Harness) => Promise<void>): Promise<void> {
  const dir = makeSiteDir();
  try {
    await withSite(loadStaticSite(dir, PUBLIC_URL), run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A GET with the raw target as written (fetch would normalise `..` and `%2e`). */
async function rawGet(base: string, path: string, host = new URL(base).host, forwardedFor?: string): Promise<{ status: number; body: string }> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: Number(port), path, method: 'GET', headers: forwardedFor === undefined ? { host } : { host, 'x-forwarded-for': forwardedFor } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('static serves with CSP: index has CSP, nosniff and no-cache', async () => {
  await withFixtureSite(async ({ base }) => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, STATUS_OK);
    assert.equal(await response.text(), INDEX_BODY);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('content-security-policy'), EXPECTED_CSP);
    assert.equal(contentSecurityPolicy(PUBLIC_URL), EXPECTED_CSP);
    assert.doesNotMatch(EXPECTED_CSP, /wss:(?!\/\/)/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), INDEX_CACHE_CONTROL);
    assert.equal(INDEX_CACHE_CONTROL, 'private, no-cache');
  });
});

test('static serves hashed assets with long cache and their content type', async () => {
  await withFixtureSite(async ({ base }) => {
    const script = await fetch(`${base}/assets/${APP_NAME}`);
    assert.equal(script.status, STATUS_OK);
    assert.equal(await script.text(), APP_BODY);
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(script.headers.get('cache-control'), ASSET_CACHE_CONTROL);
    assert.equal(ASSET_CACHE_CONTROL, 'private, max-age=31536000, immutable');
    assert.equal(script.headers.get('content-security-policy'), EXPECTED_CSP);
    assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
    const styles = await fetch(`${base}/assets/${STYLES_NAME}`);
    assert.equal(styles.status, STATUS_OK);
    assert.equal(styles.headers.get('content-type'), 'text/css; charset=utf-8');
  });
});

test('unknown path 404 not index', async () => {
  await withFixtureSite(async ({ base }) => {
    for (const path of ['/assets/missing.js', '/assets/', `/assets/${APP_NAME}.map`, '/assets/notes.txt', '/assets/nested/deep.js', '/index.html', '/app', '/static.js']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, STATUS_NOT_FOUND, path);
      assert.notEqual(await response.text(), INDEX_BODY, path);
    }
  });
});

test('static rejects path traversal', async () => {
  await withFixtureSite(async ({ base }) => {
    const attempts = [
      '/assets/../index.html',
      '/assets/../static.js',
      '/assets/..%2Fstatic.js',
      '/assets/%2e%2e/static.js',
      '/assets/%2e%2e%2fstatic.js',
      '/assets/..\\static.js',
      '/assets//etc/passwd',
      '/assets/../../package.json',
      '/../index.html',
      `/assets/./${APP_NAME}`,
    ];
    for (const path of attempts) {
      const response = await rawGet(base, path);
      assert.equal(response.status, STATUS_NOT_FOUND, path);
      assert.notEqual(response.body, INDEX_BODY, path);
      assert.notEqual(response.body, 'server code', path);
    }
  });
});

test('BULLPEN-89: a request with any Host but the public one, or from a client the gate refuses, is refused before routing; /healthz stays open', async () => {
  await withFixtureSite(async ({ base }) => {
    const port = new URL(base).port;
    const hostile = ['rebind.attacker.example', `rebind.attacker.example:${port}`, `localhost:${port}`, `127.0.0.1:${port}.evil`];
    for (const host of hostile) {
      for (const path of ['/', `/assets/${APP_NAME}`, '/api/events', '/login', '/nope']) {
        const response = await rawGet(base, path, host);
        assert.equal(response.status, STATUS_FORBIDDEN, `${host} ${path}`);
        assert.notEqual(response.body, INDEX_BODY, `${host} ${path}`);
      }
      assert.equal((await rawGet(base, '/healthz', host)).status, STATUS_OK, `${host} /healthz`);
    }
    for (const path of ['/', `/assets/${APP_NAME}`, '/api/events', '/login', '/nope']) {
      const refused = await rawGet(base, path, undefined, REFUSED_CLIENT);
      assert.equal(refused.status, STATUS_FORBIDDEN, `gate ${path}`);
      assert.notEqual(refused.body, INDEX_BODY, `gate ${path}`);
    }
    assert.equal((await rawGet(base, '/healthz', undefined, REFUSED_CLIENT)).status, STATUS_OK, 'gate /healthz');
    assert.equal((await rawGet(base, '/', new URL(base).host.toUpperCase())).status, STATUS_OK, 'host names are case-insensitive');
  });
});

test('an unbuilt site answers 503 at / and 404 for assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-static-empty-'));
  try {
    await withSite(loadStaticSite(dir, PUBLIC_URL), async ({ base }) => {
      assert.equal((await fetch(`${base}/`)).status, STATUS_UNAVAILABLE);
      assert.equal((await fetch(`${base}/assets/${APP_NAME}`)).status, STATUS_NOT_FOUND);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('npm run build produces dist/web/index.html that loads only whitelisted assets and has no inline code', () => {
  // npm test runs the build first; this reads the real output beside the compiled static.js.
  const site = loadStaticSite(defaultSiteDir(), PUBLIC_URL);
  const html = site.index?.toString('utf8');
  assert.ok(html !== undefined, 'dist/web/index.html is missing: run npm run build');
  const assetRefs = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)].map((match) => match[1] ?? '');
  assert.equal(assetRefs.length, 3);
  for (const name of assetRefs) assert.ok(site.assets.has(name), `index.html references ${name}, which is not in dist/web/assets`);
  assert.ok(assetRefs.some((name) => name.endsWith('.js')));
  assert.ok(assetRefs.some((name) => name.endsWith('.css')));
  assert.ok(assetRefs.some((name) => name.endsWith('.svg')), 'BULLPEN-158: an icon, so no load logs a /favicon.ico 404');
  assert.doesNotMatch(html, /%[A-Z_]+%/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<style/i);
  assert.doesNotMatch(html, /\sstyle=/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.match(html, /<div[^>]*id="office"|<section[^>]*id="office"/);
  for (const file of site.assets.values()) assert.doesNotMatch(file.body.toString('utf8'), /sourceMappingURL/);
});
