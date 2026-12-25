import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';

export const INDEX_PATH = '/';
export const ASSETS_PREFIX = '/assets/';
export const INDEX_FILE = 'index.html';
export const ASSETS_DIR = 'assets';
export function contentSecurityPolicy(publicUrl: string): string {
  const streamOrigin = `wss://${new URL(publicUrl).host}`;
  return [
    "default-src 'self'",
    `connect-src 'self' ${streamOrigin}`,
    "img-src 'self'",
    "style-src 'self'",
    "script-src 'self'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
}
export const INDEX_CACHE_CONTROL = 'private, no-cache';
export const ASSET_CACHE_CONTROL = 'private, max-age=31536000, immutable';
const ASSET_CONTENT_TYPES = new Map<string, string>([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const PLAIN_CONTENT_TYPE = 'text/plain; charset=utf-8';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const NOT_FOUND_PAGE = 'Not found.\n';
const NOT_BUILT_PAGE = 'The web UI is not built (run npm run build).\n';

interface StaticFile {
  body: Buffer;
  contentType: string;
}

export interface StaticSite {
  index: Buffer | undefined;
  csp: string;
  assets: ReadonlyMap<string, StaticFile>;
}

export function defaultSiteDir(): string {
  return fileURLToPath(new URL('.', import.meta.url));
}

function readAssets(assetsDir: string): Map<string, StaticFile> {
  const assets = new Map<string, StaticFile>();
  if (!existsSync(assetsDir)) return assets;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    const contentType = ASSET_CONTENT_TYPES.get(extname(entry.name));
    if (!entry.isFile() || contentType === undefined) continue;
    assets.set(entry.name, { body: readFileSync(join(assetsDir, entry.name)), contentType });
  }
  return assets;
}

export function loadStaticSite(dir: string, publicUrl: string): StaticSite {
  const indexPath = join(dir, INDEX_FILE);
  const index = existsSync(indexPath) ? readFileSync(indexPath) : undefined;
  return { index, csp: contentSecurityPolicy(publicUrl), assets: readAssets(join(dir, ASSETS_DIR)) };
}

export function isStaticPath(path: string): boolean {
  return path === INDEX_PATH || path.startsWith(ASSETS_PREFIX);
}

function securityHeaders(site: StaticSite, contentType: string, cacheControl: string): Record<string, string> {
  return {
    'content-type': contentType,
    'cache-control': cacheControl,
    'content-security-policy': site.csp,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  };
}

function sendPlain(res: ServerResponse, site: StaticSite, status: number, body: string): void {
  res.writeHead(status, securityHeaders(site, PLAIN_CONTENT_TYPE, 'no-store'));
  res.end(body);
}

function serveIndex(res: ServerResponse, site: StaticSite): void {
  if (site.index === undefined) return sendPlain(res, site, HTTP_UNAVAILABLE, NOT_BUILT_PAGE);
  res.writeHead(HTTP_OK, securityHeaders(site, HTML_CONTENT_TYPE, INDEX_CACHE_CONTROL));
  res.end(site.index);
}

function serveAsset(res: ServerResponse, site: StaticSite, name: string): void {
  const file = site.assets.get(name);
  if (file === undefined) return sendPlain(res, site, HTTP_NOT_FOUND, NOT_FOUND_PAGE);
  res.writeHead(HTTP_OK, securityHeaders(site, file.contentType, ASSET_CACHE_CONTROL));
  res.end(file.body);
}

export function serveStatic(res: ServerResponse, site: StaticSite, path: string): void {
  if (path === INDEX_PATH) return serveIndex(res, site);
  return serveAsset(res, site, path.slice(ASSETS_PREFIX.length));
}
