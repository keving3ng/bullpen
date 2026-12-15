// Bundles the browser UI (web/) into dist/web: index.html plus content-hashed assets under dist/web/assets/.
// Only dist/web/assets/ is cleared: tsc writes the server's own dist/web/*.js beside index.html.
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
/**
 * BULLPEN-158: the JS a first view loads (the entry and every chunk it imports statically) stays under this, and
 * holds no three.js: the 3D office is a chunk loaded only when it is opened.
 */
const FIRST_VIEW_JS_BUDGET_BYTES = 250_000;
const LAZY_ONLY_INPUT = 'node_modules/three/';

/** The output file name esbuild wrote for one entry point. */
function outputNameFor(metafile, entryPoint) {
  const match = Object.entries(metafile.outputs).find(([, output]) => output.entryPoint === entryPoint);
  if (match === undefined) throw new Error(`build-web: no output for ${entryPoint}`);
  return basename(match[0]);
}

/** The output paths a page loads before its first view: `entry` plus its static imports, transitively. */
function firstViewOutputs(metafile, entry) {
  const seen = new Set();
  const visit = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const imported of metafile.outputs[path].imports) if (imported.kind === 'import-statement') visit(imported.path);
  };
  visit(entry);
  return [...seen];
}

/** Fails the build when the first-view JS is over budget or pulls in three.js. */
function checkFirstViewBudget(metafile, entryPoint) {
  const entry = Object.keys(metafile.outputs).find((path) => metafile.outputs[path].entryPoint === entryPoint);
  const outputs = firstViewOutputs(metafile, entry);
  const bytes = outputs.reduce((sum, path) => sum + metafile.outputs[path].bytes, 0);
  if (bytes > FIRST_VIEW_JS_BUDGET_BYTES) throw new Error(`build-web: first-view JS is ${bytes} bytes, over the ${FIRST_VIEW_JS_BUDGET_BYTES} budget`);
  const eager = outputs.flatMap((path) => Object.keys(metafile.outputs[path].inputs)).filter((input) => input.startsWith(LAZY_ONLY_INPUT));
  if (eager.length > 0) throw new Error(`build-web: three.js is in the first-view JS (${eager[0]}); load it with import()`);
}

/** Replaces a placeholder that must occur exactly once in the template. */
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
  chunkNames: 'chunk-[hash]',
  splitting: true,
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
// The icon is hashed like the other assets: without one the browser asks for /favicon.ico and logs a 404.
const favicon = await readFile(FAVICON_PATH);
const faviconName = `favicon-${createHash('sha256').update(favicon).digest('hex').slice(0, FAVICON_HASH_LENGTH)}.svg`;
await writeFile(join(ASSETS_OUT_DIR, faviconName), favicon);
const page = fillOnce(withStyles, FAVICON_PLACEHOLDER, `${ASSETS_URL_PREFIX}${faviconName}`);
await writeFile(join(OUT_DIR, 'index.html'), page);
