import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const SEALED_GIT = {
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

interface GitCall {
  options: ExecFileOptions;
  input?: string;
  maxBytes?: number;
}

type Git = (args: readonly string[], limits?: Omit<GitCall, 'options'>) => Promise<Buffer>;

function gitBytes(args: readonly string[], { options, input, maxBytes = MAX_TEXT_BYTES }: GitCall): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const settings = { ...options, encoding: 'buffer' as const, timeout: GIT_TIMEOUT_MS, maxBuffer: maxBytes };
    const failed = (cause: Error): void => reject(new Error(`git ${args.find((arg) => !arg.startsWith('-')) ?? ''} failed while collecting the commits`, { cause }));
    const child = execFile('git', [...args], settings, (error, stdout) => {
      if (error === null) resolve(stdout);
      else failed(error);
    });
    child.stdin?.on('error', (error) => {
      if (input !== undefined) failed(error);
    });
    child.stdin?.end(input);
  });
}

function jobGit(checkout: Checkout): { git: Git; scratch: string } {
  const scratch = join(checkout.outDir, `collect-${randomUUID()}.git`);
  const env = {
    PATH: checkout.env['PATH'],
    HOME: checkout.homeDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(checkout.repoDir, '.git', 'objects'),
    ...SEALED_GIT,
  };
  const git: Git = (args, limits) => gitBytes(args, { options: { cwd: checkout.outDir, env, ...checkout.user }, ...limits });
  return { git, scratch };
}

async function jobHead(checkout: Checkout, git: Git): Promise<string> {
  const args = ['-C', checkout.repoDir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'HEAD^{commit}'];
  const head = (await git(args)).toString('utf8').trim();
  if (!OBJECT_ID.test(head)) throw new Error('the checkout does not name a commit');
  return head;
}

async function jobBundle(checkout: Checkout, base: string): Promise<{ head: string; bundle: Buffer } | undefined> {
  const { git, scratch } = jobGit(checkout);
  const head = await jobHead(checkout, git);
  await git(['init', '--quiet', '--bare', scratch]);
  const inScratch = [`--git-dir=${scratch}`];
  if ((await git([...inScratch, 'rev-list', '--count', `${base}..${head}`])).toString('utf8').trim() === '0') return undefined;
  await git([...inScratch, 'update-ref', WORK_REF, head]);
  const bundle = await git([...inScratch, 'bundle', 'create', '--quiet', '-', `${base}..${WORK_REF}`], { maxBytes: MAX_BUNDLE_BYTES });
  return { head, bundle };
}

function packOf(bundle: Buffer, head: string): Buffer {
  const headerEnd = bundle.indexOf(HEADER_END);
  const header = bundle.subarray(0, headerEnd).toString('utf8').split('\n');
  const refs = header.filter((line) => !/^[#@-]/.test(line));
  if (headerEnd === -1 || refs.join('\n') !== `${head} ${WORK_REF}`) throw new Error('the bundle does not hold the commit that was asked for');
  return bundle.subarray(headerEnd + HEADER_END.length);
}

async function packedObjects(git: Git, dir: string, pack: Buffer): Promise<string[]> {
  await git(['bundle', 'unbundle', 'work.bundle']);
  const packDir = join(dir, 'objects', 'pack');
  const indexes = readdirSync(packDir).filter((name) => name.endsWith('.idx'));
  if (indexes.length !== 1) throw new Error('the bundle could not be unpacked into one pack');
  const listing = await git(['verify-pack', '-v', join(packDir, indexes[0] ?? '')]);
  const end = pack.length - PACK_TRAILER_BYTES;
  const ids = listing.toString('utf8').split('\n').flatMap((line) => {
    const [, id, offset] = PACKED_OBJECT.exec(line) ?? [];
    return id !== undefined && Number(offset) < end ? [id] : [];
  });
  if (ids.length !== pack.readUInt32BE(PACK_COUNT_OFFSET)) throw new Error('the bundle holds objects that could not be listed');
  return ids;
}

async function refuseSecrets(trustedObjects: string, bundle: Buffer, pack: Buffer, redact: (text: string) => string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'scan-'));
  try {
    const env = { PATH: process.env['PATH'], HOME: dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: trustedObjects, ...SEALED_GIT };
    const git: Git = (args, limits) => gitBytes(args, { options: { cwd: dir, env }, ...limits });
    await git(['init', '--quiet', '--bare', '.']);
    writeFileSync(join(dir, 'work.bundle'), bundle);
    const ids = await packedObjects(git, dir, pack);
    const contents = await git(['cat-file', '--batch'], { input: ids.map((id) => `${id}\n`).join(''), maxBytes: MAX_SCAN_BYTES });
    const text = contents.toString('utf8');
    if (redact(text) !== text) throw new Error('the new commits hold a secret, so they were not saved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function keepBaseObjects(repoDir: string): string {
  const objects = join(mkdtempSync(join(tmpdir(), 'base-')), 'objects');
  cpSync(join(repoDir, '.git', 'objects'), objects, { recursive: true });
  return objects;
}

export async function bundleCommits(checkout: Checkout, redact: (text: string) => string): Promise<string | undefined> {
  const { base, baseObjects } = checkout;
  if (base === undefined || baseObjects === undefined) return undefined;
  const made = await jobBundle(checkout, base);
  if (made === undefined) return undefined;
  await refuseSecrets(baseObjects, made.bundle, packOf(made.bundle, made.head), redact);
  return made.bundle.toString('base64');
}
