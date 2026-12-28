import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const BATCH_COUNT = 6;
const HEAP_LIMIT_MIB = 1024;
const OUTPUT_LIMIT_BYTES = 256 * 1024 * 1024;
const BATCH_SCRIPT = fileURLToPath(new URL('lint-batch.mjs', import.meta.url));

function refuseSymlink(path) {
  if (lstatSync(path).isSymbolicLink()) throw new Error(`lint: symbolic links are not allowed in lint targets: ${path}`);
}

function filesAt(path) {
  refuseSymlink(path);
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) refuseSymlink(child);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : filesAt(child);
    return entry.isFile() ? [child] : [];
  });
}

async function lintableFiles(root, target) {
  const eslint = new ESLint({ cwd: root });
  const files = filesAt(join(root, target));
  const ignored = await Promise.all(files.map((file) => eslint.isPathIgnored(file)));
  const lintable = files.filter((_, index) => !ignored[index]);
  if (lintable.length === 0) throw new Error(`lint: no files to lint in ${target}`);
  return lintable;
}

function lintBatch(root, files, spawn) {
  const result = spawn(process.execPath, [`--max-old-space-size=${HEAP_LIMIT_MIB}`, BATCH_SCRIPT, ...files], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: OUTPUT_LIMIT_BYTES,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw new Error('lint: could not run an ESLint batch', { cause: result.error });
  if (result.status !== 0) {
    const reason = result.signal ?? `exit ${result.status}`;
    throw new Error(`lint: an ESLint batch crashed (${reason}) on ${files[0]} to ${files.at(-1)}`);
  }
  const results = JSON.parse(result.stdout);
  const reported = new Set(results.map((each) => each.filePath));
  const missing = files.find((file) => !reported.has(file));
  if (missing !== undefined) throw new Error(`lint: an ESLint batch did not report ${missing}`);
  return results;
}

export async function lintInBatches(root, targets, spawn = spawnSync) {
  const perTarget = [];
  for (const target of targets) perTarget.push(...(await lintableFiles(root, target)));
  const size = Math.ceil(perTarget.length / BATCH_COUNT);
  const results = [];
  for (let start = 0; start < perTarget.length; start += size)
    results.push(...lintBatch(root, perTarget.slice(start, start + size), spawn));
  return results;
}
