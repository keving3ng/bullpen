import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordUser } from '../../config.js';
import { errorMessage } from '../../errors.js';
import { isMemoryName, MAX_FILE_BYTES, MAX_FILES } from '../../memory/areas.js';
import { MAX_RESULT_BYTES } from '../result.js';
import { bundleCommits } from './bundle.js';
import { killUserProcesses } from './job-user.js';
import type { Checkout } from './checkout.js';
import { NOTE_AREAS, redactFiles, RESULT_FILE } from './files.js';
import type { Files, Note } from './files.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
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
  return decoder.decode(readBounded(path, MAX_RESULT_BYTES, checkout.user));
}

function readArea(checkout: Checkout, area: Note['area'], problems: string[]): Note[] {
  const dir = checkout.noteDirs[area];
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is no longer a folder`);
  const readNote = (name: string): Note[] => {
    try {
      return [{ area, name, text: decoder.decode(readBounded(join(dir, name), MAX_FILE_BYTES, checkout.user)) }];
    } catch (error) {
      problems.push(`${area} note ${name}: ${errorMessage(error)}`);
      return [];
    }
  };
  return readdirSync(dir).filter(isMemoryName).slice(0, MAX_FILES).flatMap(readNote);
}

export async function collectFiles(checkout: Checkout, redact: (text: string) => string): Promise<Files> {
  if (checkout.user !== undefined) await killUserProcesses(checkout.user);
  const problems: string[] = [];
  const attempt = async <T>(read: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      problems.push(errorMessage(error));
      return undefined;
    }
  };
  const result = await attempt(() => readResult(checkout));
  const notes: Note[] = [];
  for (const area of NOTE_AREAS) notes.push(...((await attempt(() => readArea(checkout, area, problems))) ?? []));
  const before = problems.length;
  const bundle = await attempt(() => bundleCommits(checkout, redact));
  const unsavedCommits = problems[before];
  return redactFiles(redact, { result, notes, bundle, problems, unsavedCommits });
}
