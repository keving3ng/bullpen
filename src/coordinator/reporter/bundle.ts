import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Checkout } from './checkout.js';
import { MAX_BUNDLE_BYTES, WORK_REF } from './files.js';

const GIT_TIMEOUT_MS = 120_000;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const PACK_TRAILER_BYTES = 20;
const PACK_COUNT_OFFSET = 8;
const HEADER_END = '\n\n';
const OBJECT_ID = /^[0-9a-f]{40}$/;
const PACKED_OBJECT = /^([0-9a-f]{40}) \w+ +\d+ \d+ (\d+)/;
const NO_TRANSPORTS = { GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };

interface GitCall {
  options: ExecFileOptions;
  input?: string;
  maxBytes?: number;
}

function gitBytes(args: readonly string[], { options, input, maxBytes = MAX_TEXT_BYTES }: GitCall): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const settings = { ...options, encoding: 'buffer' as const, timeout: GIT_TIMEOUT_MS, maxBuffer: maxBytes };
    const child = execFile('git', [...args], settings, (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
    child.stdin?.end(input ?? '');
  });
}

async function jobHead(checkout: Checkout): Promise<string> {
  const env = { PATH: checkout.env['PATH'], HOME: checkout.homeDir, ...NO_TRANSPORTS };
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'HEAD^{commit}'];
  const head = (await gitBytes(args, { options: { cwd: checkout.repoDir, env, ...checkout.user } })).toString('utf8').trim();
  if (!OBJECT_ID.test(head)) throw new Error('the checkout does not name a commit');
  return head;
}

interface Scratch {
  dir: string;
  git(args: readonly string[], input?: string, maxBytes?: number): Promise<Buffer>;
}

async function createScratch(checkout: Checkout, dir: string): Promise<Scratch> {
  const env = { PATH: process.env['PATH'], HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', ...NO_TRANSPORTS };
  const git = (args: readonly string[], input?: string, maxBytes?: number): Promise<Buffer> => gitBytes(args, { options: { cwd: dir, env }, input, maxBytes });
  await git(['init', '--quiet', '--bare', '.']);
  writeFileSync(join(dir, 'objects', 'info', 'alternates'), `${join(checkout.repoDir, '.git', 'objects')}\n`);
  return { dir, git };
}

async function writeBundle(scratch: Scratch, base: string, head: string): Promise<Buffer> {
  const ref = join(scratch.dir, WORK_REF);
  mkdirSync(dirname(ref), { recursive: true });
  writeFileSync(ref, `${head}\n`);
  return scratch.git(['bundle', 'create', '--quiet', '-', `${base}..${WORK_REF}`], undefined, MAX_BUNDLE_BYTES);
}

function packOf(bundle: Buffer, head: string): Buffer {
  const headerEnd = bundle.indexOf(HEADER_END);
  const header = bundle.subarray(0, headerEnd).toString('utf8').split('\n');
  const refs = header.filter((line) => !/^[#@-]/.test(line));
  if (headerEnd === -1 || refs.join('\n') !== `${head} ${WORK_REF}`) throw new Error('the bundle does not hold the commit that was asked for');
  return bundle.subarray(headerEnd + HEADER_END.length);
}

async function packedObjects(scratch: Scratch, pack: Buffer): Promise<string[]> {
  await scratch.git(['bundle', 'unbundle', 'work.bundle']);
  const packDir = join(scratch.dir, 'objects', 'pack');
  const indexes = readdirSync(packDir).filter((name) => name.endsWith('.idx'));
  if (indexes.length !== 1) throw new Error('the bundle could not be unpacked into one pack');
  const listing = await scratch.git(['verify-pack', '-v', join(packDir, indexes[0] ?? '')]);
  const end = pack.length - PACK_TRAILER_BYTES;
  const ids = listing.toString('utf8').split('\n').flatMap((line) => {
    const [, id, offset] = PACKED_OBJECT.exec(line) ?? [];
    return id !== undefined && Number(offset) < end ? [id] : [];
  });
  if (ids.length !== pack.readUInt32BE(PACK_COUNT_OFFSET)) throw new Error('the bundle holds objects that could not be listed');
  return ids;
}

async function refuseSecrets(scratch: Scratch, bundle: Buffer, pack: Buffer, redact: (text: string) => string): Promise<void> {
  writeFileSync(join(scratch.dir, 'work.bundle'), bundle);
  const ids = await packedObjects(scratch, pack);
  const contents = await scratch.git(['cat-file', '--batch'], ids.map((id) => `${id}\n`).join(''), MAX_SCAN_BYTES);
  const text = contents.toString('utf8');
  if (redact(text) !== text) throw new Error('the new commits hold a secret, so they were not saved');
}

export async function bundleCommits(checkout: Checkout, redact: (text: string) => string): Promise<string | undefined> {
  if (checkout.base === undefined) return undefined;
  const head = await jobHead(checkout);
  const dir = mkdtempSync(join(tmpdir(), 'collect-'));
  try {
    const scratch = await createScratch(checkout, dir);
    if ((await scratch.git(['rev-list', '--count', `${checkout.base}..${head}`])).toString('utf8').trim() === '0') return undefined;
    const bundle = await writeBundle(scratch, checkout.base, head);
    await refuseSecrets(scratch, bundle, packOf(bundle, head), redact);
    return bundle.toString('base64');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
