import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { realFsOps } from '../fs-ops.js';
import type { DirEntry } from '../fs-ops.js';
import type { Redactor } from '../store/redact.js';

/**
 * Coordinator transcripts (Task B14): each run's stream-json lines, redacted, at
 * `${data}/transcripts/<run-id>.jsonl`. The directory and files are root's own (never inside a coord
 * tree) and every open refuses a symlink. The self-audit reads them; nothing else does.
 */

export const TRANSCRIPTS_DIR_MODE = 0o700;
export const TRANSCRIPT_FILE_MODE = 0o600;
/** Per run: lines stop here and one TRUNCATED_LINE is written. */
export const MAX_TRANSCRIPT_BYTES = 5 * 1024 * 1024;
export const TRUNCATED_LINE = '{"truncated":true}';
/** Retention: files older than this go first, then the oldest until the total is under MAX_TRANSCRIPTS_TOTAL_BYTES. */
export const TRANSCRIPT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TRANSCRIPTS_TOTAL_BYTES = 500 * 1024 * 1024;

const TRANSCRIPTS_DIR_NAME = 'transcripts';
const TRANSCRIPT_SUFFIX = '.jsonl';
/** Run ids are UUIDs; this also rules out path separators and `..`. */
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TRUNCATED_TAIL = `${TRUNCATED_LINE}\n`;
/** O_NONBLOCK so a planted FIFO cannot hang the open. Read access is for the truncation check on reopen. */
const OPEN_APPEND_NO_FOLLOW = constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OPEN_READ_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function transcriptsDirFor(dataDir: string): string {
  return join(dataDir, TRANSCRIPTS_DIR_NAME);
}

export function isTranscriptRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId);
}

/** Throws on a run id that cannot safely name a file. */
export function transcriptPathFor(dir: string, runId: string): string {
  if (!isTranscriptRunId(runId)) throw new Error(`run id ${JSON.stringify(runId)} cannot name a transcript`);
  return join(dir, `${runId}${TRANSCRIPT_SUFFIX}`);
}

/** Creates the transcripts directory (root, 0700) or re-asserts its mode; throws if a symlink or file is there. */
export function ensureTranscriptsDir(dir: string): void {
  const kind = realFsOps.kind(dir);
  if (kind === 'missing') realFsOps.mkdirNew(dir, TRANSCRIPTS_DIR_MODE);
  else if (kind !== 'directory') throw new Error(`${dir} is a ${kind}, not a directory`);
  realFsOps.chmod(dir, TRANSCRIPTS_DIR_MODE);
}

function endsWithTruncatedLine(fd: number, size: number): boolean {
  const tailBytes = Buffer.byteLength(TRUNCATED_TAIL);
  if (size < tailBytes) return false;
  const buffer = Buffer.alloc(tailBytes);
  readSync(fd, buffer, 0, tailBytes, size - tailBytes);
  return buffer.toString('utf8') === TRUNCATED_TAIL;
}

/**
 * Appends one run's lines, redacted, through an O_NOFOLLOW descriptor. Once the next line would pass
 * `maxBytes` it writes TRUNCATED_LINE and ignores everything after. Reopening an existing transcript
 * continues its byte count (and stays stopped if it was already truncated).
 */
export class TranscriptWriter {
  private fd: number | undefined;
  private bytes = 0;
  private stopped = false;

  constructor(
    private readonly path: string,
    private readonly redactor: Redactor,
    private readonly maxBytes: number = MAX_TRANSCRIPT_BYTES,
  ) {}

  append(line: string): void {
    if (this.stopped) return;
    const fd = this.open();
    if (this.stopped) return;
    const data = `${this.redactor.redact(line)}\n`;
    const size = Buffer.byteLength(data);
    if (this.bytes + size > this.maxBytes) {
      writeSync(fd, TRUNCATED_TAIL);
      this.stop();
      return;
    }
    writeSync(fd, data);
    this.bytes += size;
  }

  close(): void {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
  }

  private open(): number {
    if (this.fd !== undefined) return this.fd;
    const fd = openSync(this.path, OPEN_APPEND_NO_FOLLOW, TRANSCRIPT_FILE_MODE);
    this.fd = fd;
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      this.stop();
      throw new Error(`${this.path} is not a regular file`);
    }
    fchmodSync(fd, TRANSCRIPT_FILE_MODE);
    this.bytes = stats.size;
    if (endsWithTruncatedLine(fd, this.bytes)) this.stop();
    return fd;
  }

  private stop(): void {
    this.stopped = true;
    this.close();
  }
}

/** A bounded slice of a run's transcript, or undefined when the run has none. */
export function readTranscriptChunk(dir: string, runId: string, offset: number, limit: number): { text: string; total: number } | undefined {
  const path = transcriptPathFor(dir, runId);
  if (realFsOps.kind(path) !== 'file') return undefined;
  const fd = openSync(path, OPEN_READ_NO_FOLLOW);
  try {
    const total = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.max(0, Math.min(limit, total - offset)));
    const length = buffer.length === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, offset);
    return { text: buffer.subarray(0, length).toString('utf8'), total };
  } finally {
    closeSync(fd);
  }
}

function isTranscriptFile(entry: DirEntry): boolean {
  return entry.kind === 'file' && entry.name.endsWith(TRANSCRIPT_SUFFIX);
}

function oldestFirst(a: DirEntry, b: DirEntry): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
  return a.name < b.name ? -1 : 1;
}

/**
 * Deletes transcripts older than 30 days, then the oldest until the total is under 500 MiB. Runs at
 * boot and at each audit. A missing directory is a no-op; anything but a `.jsonl` file is left alone.
 */
export function pruneTranscripts(dir: string, now: Date): void {
  if (realFsOps.kind(dir) !== 'directory') return;
  const files = realFsOps.listDir(dir).filter(isTranscriptFile).sort(oldestFirst);
  const cutoffMs = now.getTime() - TRANSCRIPT_MAX_AGE_MS;
  const kept: DirEntry[] = [];
  for (const file of files) {
    if (file.mtimeMs < cutoffMs) realFsOps.unlink(join(dir, file.name));
    else kept.push(file);
  }
  let total = kept.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of kept) {
    if (total < MAX_TRANSCRIPTS_TOTAL_BYTES) return;
    realFsOps.unlink(join(dir, file.name));
    total -= file.bytes;
  }
}
