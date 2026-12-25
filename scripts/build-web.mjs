import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(ROOT, 'dist', 'web');
const ASSETS_OUT_DIR = join(OUT_DIR, 'assets');
const TEMPLATE_PATH = join(ROOT, 'web', 'index.html');
const APP_ENTRY = 'web/app.ts';
const STYLES_ENTRY = 'web/styles.css';
const APP_PLACEHOLDER = '%APP_JS%';
const STYLES_PLACEHOLDER = '%STYLES_CSS%';
const FAVICON_PATH = join(ROOT, 'web', 'favicon.svg');
const FAVICON_PLACEHOLDER = '%FAVICON%';
const FAVICON_HASH_LENGTH = 8;
const ASSETS_URL_PREFIX = '/assets/';
const FIRST_VIEW_JS_BUDGET_BYTES = 250_000;

function outputNameFor(metafile, entryPoint) {
  const match = Object.entries(metafile.outputs).find(([, output]) => output.entryPoint === entryPoint);
  if (match === undefined) throw new Error(`build-web: no output for ${entryPoint}`);
  return basename(match[0]);
}

function checkFirstViewBudget(metafile, entryPoint) {
  const { bytes } = Object.values(metafile.outputs).find((output) => output.entryPoint === entryPoint);
  if (bytes > FIRST_VIEW_JS_BUDGET_BYTES) throw new Error(`build-web: first-view JS is ${bytes} bytes, over the ${FIRST_VIEW_JS_BUDGET_BYTES} budget`);
}

function fillOnce(template, placeholder, value) {
  const parts = template.split(placeholder);
  if (parts.length !== 2) throw new Error(`build-web: ${placeholder} must occur exactly once in web/index.html`);
  return parts.join(value);
}

await rm(ASSETS_OUT_DIR, { recursive: true, force: true });
await mkdir(ASSETS_OUT_DIR, { recursive: true });
const result = await build({
  absWorkingDir: ROOT,
  entryPoints: { app: APP_ENTRY, styles: STYLES_ENTRY },
  bundle: true,
  outdir: ASSETS_OUT_DIR,
  entryNames: '[name]-[hash]',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
});
checkFirstViewBudget(result.metafile, APP_ENTRY);
const template = await readFile(TEMPLATE_PATH, 'utf8');
const withScript = fillOnce(template, APP_PLACEHOLDER, `${ASSETS_URL_PREFIX}${outputNameFor(result.metafile, APP_ENTRY)}`);
const withStyles = fillOnce(withScript, STYLES_PLACEHOLDER, `${ASSETS_URL_PREFIX}${outputNameFor(result.metafile, STYLES_ENTRY)}`);
const favicon = await readFile(FAVICON_PATH);
const faviconName = `favicon-${createHash('sha256').update(favicon).digest('hex').slice(0, FAVICON_HASH_LENGTH)}.svg`;
await writeFile(join(ASSETS_OUT_DIR, faviconName), favicon);
const page = fillOnce(withStyles, FAVICON_PLACEHOLDER, `${ASSETS_URL_PREFIX}${faviconName}`);
await writeFile(join(OUT_DIR, 'index.html'), page);
