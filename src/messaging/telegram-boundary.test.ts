import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** dist/messaging -> the repo's src (tests run from dist). */
const SRC_DIR = new URL('../../src/', import.meta.url).pathname;
/** Only these may touch the Telegram client: its own module, and app.ts (which wires it to the notifier). */
const ALLOWED_FILES = ['telegram.ts', 'app.ts'];
const APP_FILE = 'app.ts';
/** A call on anything named telegram: `telegram.send(`, `late.telegram.send(`, `deps.telegram?.send(`. */
const TELEGRAM_SEND_CALL = /\btelegram\w*\??\.send\s*\(/i;
/** Building or typing the Telegram client elsewhere would give it a path around the notifier. */
const TELEGRAM_CLIENT_USE = /\bcreateTelegram\b|import\s+(?:type\s+)?\{[^}]*\bTelegram\b[^}]*\}\s+from\s+'[^']*telegram\.js'/;

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push(path);
  }
  return files;
}

test('nothing else imports telegram.send', () => {
  const files = sourceFiles(SRC_DIR);
  assert.ok(files.length > 20, 'source scan found too few files');
  const offenders: string[] = [];
  for (const file of files) {
    const name = relative(SRC_DIR, file);
    if (ALLOWED_FILES.includes(name)) continue;
    const text = readFileSync(file, 'utf8');
    if (TELEGRAM_SEND_CALL.test(text) || TELEGRAM_CLIENT_USE.test(text)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});

test('app.ts calls telegram.send exactly once, inside the notifier wiring', () => {
  const text = readFileSync(join(SRC_DIR, APP_FILE), 'utf8');
  const calls = text.split('\n').filter((line) => TELEGRAM_SEND_CALL.test(line));
  assert.equal(calls.length, 1);
  const wiring = text.slice(text.indexOf('createNotifier({'), text.indexOf('late.notifier = notifier'));
  assert.match(wiring, TELEGRAM_SEND_CALL);
});

test('the scan pattern flags real sends and ignores unrelated .send calls', () => {
  assert.match('await late.telegram.send(text)', TELEGRAM_SEND_CALL);
  assert.match('await deps.telegram?.send(text)', TELEGRAM_SEND_CALL);
  assert.doesNotMatch('socket.send(data)', TELEGRAM_SEND_CALL);
  assert.doesNotMatch('const telegram = createFake(); await sender.send(x)', TELEGRAM_SEND_CALL);
  assert.match("import { createTelegram } from './telegram.js';", TELEGRAM_CLIENT_USE);
  assert.match("import type { OwnerMessage, Telegram } from '../telegram.js';", TELEGRAM_CLIENT_USE);
  assert.doesNotMatch("import type { OwnerMessage } from './telegram.js';", TELEGRAM_CLIENT_USE);
});
