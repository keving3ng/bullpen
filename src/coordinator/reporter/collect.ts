import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../../config.js';
import { errorMessage } from '../../errors.js';
import { isMemoryName, MAX_AREA_BYTES, MAX_FILE_BYTES, MAX_FILES } from '../../memory/areas.js';
import { MAX_RESULT_BYTES } from '../result.js';
import { git } from './checkout.js';
import type { Checkout } from './checkout.js';
import { MAX_BUNDLE_BYTES, NOTE_AREAS, problemText, RESULT_FILE, WORK_REF } from './files.js';
import type { Files, Note } from './files.js';

const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readBounded(path: string, maxBytes: number, user: CoordUser | undefined): Buffer {
  const fd = openSync(path, READ_SAFELY);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`${path} is not a regular file`);
    if (user !== undefined && stats.uid !== user.uid) throw new Error(`${path} does not belong to the job`);
    if (stats.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes`);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function isMissing(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined;
}

function readResult(checkout: Checkout): string | undefined {
  const path = join(checkout.outDir, RESULT_FILE);
  if (isMissing(path)) return undefined;
  return readBounded(path, MAX_RESULT_BYTES, checkout.user).toString('utf8');
}

function readArea(checkout: Checkout, area: Note['area'], problems: string[]): Note[] {
  const dir = checkout.noteDirs[area];
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is no longer a folder`);
  let total = 0;
  const readNote = (name: string): Note[] => {
    try {
      const bytes = readBounded(join(dir, name), MAX_FILE_BYTES, checkout.user);
      total += bytes.length;
      if (total > MAX_AREA_BYTES) throw new Error(`the ${area} notes are larger than ${MAX_AREA_BYTES} bytes`);
      return [{ area, name, text: bytes.toString('utf8') }];
    } catch (error) {
      problems.push(problemText(errorMessage(error)));
      return [];
    }
  };
  return readdirSync(dir).filter(isMemoryName).slice(0, MAX_FILES).flatMap(readNote);
}

async function bundleCommits(checkout: Checkout, redact: (text: string) => string): Promise<string | undefined> {
  if (checkout.base === undefined) return undefined;
  await git(checkout, ['update-ref', WORK_REF, 'HEAD']);
  const range = `${checkout.base}..${WORK_REF}`;
  if ((await git(checkout, ['rev-list', '--count', range])).trim() === '0') return undefined;
  const history = await git(checkout, ['log', '-m', '-p', '--text', '--no-ext-diff', '--no-textconv', '--format=raw', range]);
  if (redact(history) !== history) throw new Error('the new commits hold a secret, so they were not saved');
  await git(checkout, ['bundle', 'create', '--quiet', checkout.bundleFile, range]);
  return readBounded(checkout.bundleFile, MAX_BUNDLE_BYTES, checkout.user).toString('base64');
}

export async function collectFiles(checkout: Checkout, redact: (text: string) => string): Promise<Files> {
  const problems: string[] = [];
  const attempt = async <T>(read: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      problems.push(problemText(redact(errorMessage(error))));
      return undefined;
    }
  };
  const result = await attempt(() => readResult(checkout));
  const notes: Note[] = [];
  for (const area of NOTE_AREAS) notes.push(...((await attempt(() => readArea(checkout, area, problems))) ?? []));
  const bundle = await attempt(() => bundleCommits(checkout, redact));
  return {
    result: result === undefined ? undefined : redact(result),
    notes: notes.map((note) => ({ ...note, text: redact(note.text) })),
    bundle,
    problems: problems.length === 0 ? undefined : problems,
  };
}
