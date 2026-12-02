import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '../store/redact.js';
import {
  ensureTranscriptsDir, pruneTranscripts, readTranscriptChunk, TRANSCRIPT_FILE_MODE, TRANSCRIPTS_DIR_MODE, transcriptPathFor, TranscriptWriter,
  TRUNCATED_LINE,
} from './transcripts.js';

const SECRET = 'sk-ant-oat-transcript-secret-value';
const DAY_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;
const NOW = new Date('2026-12-05T06:00:00Z');

function tempDir(): string {
  return join(mkdtempSync(join(tmpdir(), 'bullpen-transcripts-')), 'transcripts');
}

test('transcript capped and redacted', () => {
  const dir = tempDir();
  ensureTranscriptsDir(dir);
  assert.equal(statSync(dir).mode & 0o777, TRANSCRIPTS_DIR_MODE);
  const redactor = new Redactor();
  redactor.register(SECRET);
  const path = transcriptPathFor(dir, 'run-1');
  const cap = 100;
  const writer = new TranscriptWriter(path, redactor, cap);
  writer.append(`{"line":"token ${SECRET}"}`);
  writer.append('{"line":"second"}');
  writer.append(`{"line":"${'x'.repeat(80)}"}`);
  writer.append('{"line":"after the cap"}');
  writer.close();
  const text = readFileSync(path, 'utf8');
  assert.equal(statSync(path).mode & 0o777, TRANSCRIPT_FILE_MODE);
  assert.ok(!text.includes(SECRET), 'secret reached the transcript');
  assert.deepEqual(text.split('\n'), ['{"line":"token [redacted]"}', '{"line":"second"}', TRUNCATED_LINE, '']);
  assert.equal(TRUNCATED_LINE, '{"truncated":true}');
  // A second writer on the same run (a retry attempt) keeps the cap and the single marker.
  const again = new TranscriptWriter(path, redactor, cap);
  again.append('{"line":"more"}');
  again.close();
  assert.equal(readFileSync(path, 'utf8'), text);
});

test('transcript writer refuses a symlink and bad run ids', () => {
  const dir = tempDir();
  ensureTranscriptsDir(dir);
  const target = join(dir, '..', 'elsewhere.txt');
  writeFileSync(target, 'keep');
  symlinkSync(target, join(dir, 'run-2.jsonl'));
  const writer = new TranscriptWriter(transcriptPathFor(dir, 'run-2'), new Redactor());
  assert.throws(() => writer.append('{"a":1}'));
  assert.equal(readFileSync(target, 'utf8'), 'keep');
  assert.throws(() => transcriptPathFor(dir, '../escape'));
  assert.throws(() => transcriptPathFor(dir, ''));
});

test('readTranscriptChunk returns a bounded slice and the total size', () => {
  const dir = tempDir();
  ensureTranscriptsDir(dir);
  const writer = new TranscriptWriter(transcriptPathFor(dir, 'run-3'), new Redactor());
  writer.append('0123456789');
  writer.close();
  assert.deepEqual(readTranscriptChunk(dir, 'run-3', 2, 4), { text: '2345', total: 11 });
  assert.equal(readTranscriptChunk(dir, 'missing-run', 0, 4), undefined);
});

function plantTranscript(dir: string, name: string, bytes: number, ageMs: number): void {
  const path = join(dir, name);
  writeFileSync(path, '');
  // Sparse: the size counts toward the quota without using disk.
  truncateSync(path, bytes);
  const at = new Date(NOW.getTime() - ageMs);
  utimesSync(path, at, at);
}

test('prune by age then size', () => {
  const dir = tempDir();
  ensureTranscriptsDir(dir);
  plantTranscript(dir, 'ancient.jsonl', 10, 31 * DAY_MS);
  plantTranscript(dir, 'oldest.jsonl', 200 * MIB, 20 * DAY_MS);
  plantTranscript(dir, 'middle.jsonl', 200 * MIB, 10 * DAY_MS);
  plantTranscript(dir, 'newest.jsonl', 200 * MIB, 1 * DAY_MS);
  pruneTranscripts(dir, NOW);
  assert.deepEqual(readdirSync(dir).sort(), ['middle.jsonl', 'newest.jsonl']);
  // A missing directory is not an error.
  pruneTranscripts(join(dir, 'absent'), NOW);
  assert.equal(existsSync(join(dir, 'absent')), false);
});
