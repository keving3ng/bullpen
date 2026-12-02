#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format stream-json` in tests.
// FAKE_CLAUDE_FIXTURE  path of a JSONL file whose lines are replayed to stdout
// FAKE_CLAUDE_RESULT   JSON text written to $BULLPEN_RESULT_FILE (optional)
// FAKE_CLAUDE_EXIT     exit code (default 0)
// FAKE_CLAUDE_DELAY_MS wait this long after replaying before exiting (default 0)
// FAKE_CLAUDE_ECHO     extra Bash command emitted as a tool_use line (optional)
// FAKE_CLAUDE_IGNORE_SIGTERM  "1" to ignore SIGTERM (exercises the SIGKILL escalation)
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
setTimeout(() => process.exit(exitCode), delayMs);
