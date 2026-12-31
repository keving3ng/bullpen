#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HEAP_LIMIT_MIB = 1536;
const OUTPUT_SUFFIX = /(?:\.d\.ts|\.js)(?:\.map)?$/u;
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

const APP = {
  config: 'tsconfig.json',
  buildInfo: 'dist/.tsbuildinfo',
  emits: { sourceDir: 'src', outDir: 'dist', otherOutDirs: ['dist/web/assets', 'dist/web-test'] },
};
const WEB_TYPES = { config: 'web/tsconfig.json', buildInfo: 'dist/.tsbuildinfo-web' };
const WEB_TESTS = {
  config: 'web/tsconfig.test.json',
  buildInfo: 'dist/.tsbuildinfo-web-test',
  emits: { sourceDir: 'web', outDir: 'dist/web-test', otherOutDirs: [] },
};

function filesUnder(dir, skipped) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (!entry.isDirectory()) return [path];
    return skipped.includes(path) ? [] : filesUnder(path, skipped);
  });
}

function outputsOf(root, { outDir, otherOutDirs }) {
  const skipped = otherOutDirs.map((dir) => join(root, dir));
  return filesUnder(join(root, outDir), skipped).filter((path) => OUTPUT_SUFFIX.test(path));
}

function removeOrphanedOutputs(root, emits) {
  for (const output of outputsOf(root, emits)) {
    const source = relative(join(root, emits.outDir), output).replace(OUTPUT_SUFFIX, '.ts');
    if (!existsSync(join(root, emits.sourceDir, source))) rmSync(output);
  }
}

function lacksAnOutput(root, { sourceDir, outDir }) {
  const sources = filesUnder(join(root, sourceDir), []).filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts'));
  return sources.some((source) => {
    const output = relative(join(root, sourceDir), source).replace(/\.ts$/u, '.js');
    return !existsSync(join(root, outDir, output));
  });
}

function wasEmittedSince(root, emits, time) {
  return outputsOf(root, emits).some((output) => statSync(output).mtimeMs > time);
}

function forgetStaleBuildInfo(root, { buildInfo, emits }) {
  const path = join(root, buildInfo);
  if (emits === undefined || !existsSync(path)) return;
  if (lacksAnOutput(root, emits) || wasEmittedSince(root, emits, statSync(path).mtimeMs)) rmSync(path);
}

export function typeCheck(root, project, incremental, spawn = spawnSync) {
  if (project.emits !== undefined) removeOrphanedOutputs(root, project.emits);
  if (incremental) forgetStaleBuildInfo(root, project);
  const cache = incremental ? ['--incremental', '--tsBuildInfoFile', project.buildInfo] : [];
  const args = [`--max-old-space-size=${HEAP_LIMIT_MIB}`, tsc, '-p', project.config, ...cache];
  return spawn(process.execPath, args, { cwd: root, stdio: 'inherit' }).status;
}

function buildWeb() {
  return spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-web.mjs')], { cwd: ROOT, stdio: 'inherit' }).status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const incremental = process.platform === 'darwin';
  const steps = [
    () => typeCheck(ROOT, APP, incremental),
    () => typeCheck(ROOT, WEB_TYPES, incremental),
    buildWeb,
    () => typeCheck(ROOT, WEB_TESTS, incremental),
  ];
  const passed = steps.every((step) => step() === 0);
  process.exitCode = passed ? 0 : 1;
}
