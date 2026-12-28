#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commentsInTree } from './file-comments.mjs';
import { lintInBatches } from './lint-batches.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const BASELINE_PATH = join('scripts', 'lint-baseline.json');
const LINT_TARGETS = ['src', 'web', 'scripts', 'test', 'eslint.config.mjs'];
const NO_RULE = '(eslint: parse error or inline directive)';
const chosenFiles = process.argv.slice(2);

function readBaseline() {
  const raw = JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'));
  const allowed = new Map();
  for (const [rule, entry] of Object.entries(raw)) {
    for (const [file, count] of Object.entries(entry.files))
      allowed.set(`${rule}\t${file}`, { count, ticket: entry.ticket });
  }
  return allowed;
}

function groupMessages(results) {
  const groups = new Map();
  for (const result of results) {
    const file = relative(root, result.filePath);
    for (const message of result.messages) {
      const key = `${message.ruleId ?? NO_RULE}\t${file}`;
      const list = groups.get(key) ?? [];
      list.push(message);
      groups.set(key, list);
    }
  }
  return groups;
}

function describe(key, message) {
  const [rule, file] = key.split('\t');
  return `  ${file}:${message.line}:${message.column}  ${rule}  ${message.message}`;
}

const results = await lintInBatches(root, chosenFiles.length > 0 ? chosenFiles : LINT_TARGETS);
const groups = groupMessages(results);
const baseline = readBaseline();
const newProblems = [];
const shrinkable = [];

for (const { file, line } of commentsInTree(root))
  newProblems.push(`  ${file}:${line}:1  bullpen/no-comment  Delete the comment; a reason goes on the ticket.`);

for (const [key, messages] of groups) {
  const allowedCount = baseline.get(key)?.count ?? 0;
  if (messages.length > allowedCount) newProblems.push(...messages.map((m) => describe(key, m)));
}
for (const [key, { count, ticket }] of baseline) {
  const [, file] = key.split('\t');
  if (chosenFiles.length > 0 && !chosenFiles.includes(file)) continue;
  const actual = groups.get(key)?.length ?? 0;
  if (actual < count) shrinkable.push(`  ${key.replace('\t', '  ')}: ${count} -> ${actual} (${ticket})`);
}

if (newProblems.length > 0) {
  console.error('lint: new violations (each message says what to do instead):');
  for (const line of newProblems) console.error(line);
  console.error(`Fix them. Do not add them to ${BASELINE_PATH}: it lists old violations and may only shrink.`);
}
if (shrinkable.length > 0) {
  console.error(
    `lint: these files have fewer violations than ${BASELINE_PATH} allows; lower (or remove) their entries:`,
  );
  for (const line of shrinkable) console.error(line);
}
if (newProblems.length > 0 || shrinkable.length > 0) process.exit(1);

const baselined = [...baseline.values()].reduce((sum, entry) => sum + entry.count, 0);
console.log(`lint: ${results.length} files clean (${baselined} baselined violations left in ${BASELINE_PATH})`);
