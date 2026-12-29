#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commentsInTree } from './file-comments.mjs';
import { BASELINE_PATH, REQUIRE_COMPARE_ENV, allowanceAtBase, allowedSites, risesAgainst } from './lint-allowance.mjs';
import { lintInBatches } from './lint-batches.mjs';
import { TOP_LEVEL, siteFinder } from './lint-sites.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const LINT_TARGETS = ['src', 'web', 'scripts', 'test', 'eslint.config.mjs'];
const NO_RULE = '(eslint: parse error or inline directive)';
const chosenFiles = process.argv.slice(2);

function sitesOfFile(result) {
  const ruled = result.messages.some((message) => message.ruleId !== null);
  const findSite = ruled ? siteFinder(result.filePath) : undefined;
  return result.messages.map((message) => {
    const site = message.ruleId === null || findSite === undefined ? TOP_LEVEL : findSite(message.line, message.column);
    return { message, site };
  });
}

function groupMessages(results) {
  const groups = new Map();
  for (const result of results) {
    const file = relative(root, result.filePath);
    for (const { message, site } of sitesOfFile(result)) {
      const key = [message.ruleId ?? NO_RULE, file, site].join('\t');
      const list = groups.get(key) ?? [];
      list.push(message);
      groups.set(key, list);
    }
  }
  return groups;
}

function describe(key, message) {
  const [rule, file, site] = key.split('\t');
  return `  ${file}:${message.line}:${message.column}  ${rule}  in ${site}: ${message.message}`;
}

function allowanceRises(head) {
  const base = allowanceAtBase(root);
  if (base.read) return risesAgainst(base.value, head).map((line) => `  ${line}`);
  console.error('lint: allowance not compared: no history');
  return process.env[REQUIRE_COMPARE_ENV] === '1' ? [`  ${REQUIRE_COMPARE_ENV}=1 and the allowance on origin/main could not be read`] : [];
}

const results = await lintInBatches(root, chosenFiles.length > 0 ? chosenFiles : LINT_TARGETS);
const groups = groupMessages(results);
const rawBaseline = JSON.parse(readFileSync(join(root, BASELINE_PATH), 'utf8'));
const baseline = allowedSites(rawBaseline);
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
  if (actual < count) shrinkable.push(`  ${key.replaceAll('\t', '  ')}: ${count} -> ${actual} (${ticket})`);
}
const rises = allowanceRises(rawBaseline);

if (newProblems.length > 0) {
  console.error('lint: new violations (each message says what to do instead):');
  for (const line of newProblems) console.error(line);
  console.error(`Fix them. Do not add them to ${BASELINE_PATH}: it lists old violations by function and may only shrink.`);
}
if (shrinkable.length > 0) {
  console.error(
    `lint: these functions have fewer violations than ${BASELINE_PATH} allows; lower (or remove) their entries:`,
  );
  for (const line of shrinkable) console.error(line);
}
if (rises.length > 0) {
  console.error(`lint: ${BASELINE_PATH} allows more than it does on origin/main; fix the code instead of raising it:`);
  for (const line of rises) console.error(line);
}
if (newProblems.length > 0 || shrinkable.length > 0 || rises.length > 0) process.exit(1);

const baselined = [...baseline.values()].reduce((sum, entry) => sum + entry.count, 0);
console.log(`lint: ${results.length} files clean (${baselined} baselined violations left in ${BASELINE_PATH})`);
