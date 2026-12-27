#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

function replayFixture(path) {
  if (path === undefined || path === '') return;
  const text = readFileSync(path, 'utf8');
  for (const line of text.split('\n')) {
    if (line.length > 0) process.stdout.write(`${line}\n`);
  }
}

function echoCommand(command) {
  if (command === undefined || command === '') return;
  const line = {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tu_echo', name: 'Bash', input: { command } }],
    },
  };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

function writeResult(json, resultFile) {
  if (json === undefined || json === '' || resultFile === undefined) return;
  writeFileSync(resultFile, json);
}

if (process.env.FAKE_CLAUDE_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});
replayFixture(process.env.FAKE_CLAUDE_FIXTURE);
echoCommand(process.env.FAKE_CLAUDE_ECHO);
writeResult(process.env.FAKE_CLAUDE_RESULT, process.env.BULLPEN_RESULT_FILE);
const exitCode = Number(process.env.FAKE_CLAUDE_EXIT ?? '0');
const delayMs = Number(process.env.FAKE_CLAUDE_DELAY_MS ?? '0');
setTimeout(() => process.stdout.write('', () => process.exit(exitCode)), delayMs);
