import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isRecord } from '../errors.js';
import { realFsOps } from '../fs-ops.js';

const PACKAGE_FILE = 'package.json';
const SKIPPED_DIRECTORIES: readonly string[] = ['node_modules', '.git'];
const MAX_ENTRIES = 20_000;
const MAX_PACKAGE_FILE_BYTES = 1_000_000;
const PACKAGE_TOOL = /^(?:\S*\/)?(?:npm|pnpm|yarn|bun)$/;
const RUN_WORDS: readonly string[] = ['run', 'run-script'];
const TOOL_SUBCOMMANDS: readonly string[] = ['ci', 'install', 'i', 'add', 'remove', 'uninstall', 'update', 'ls', 'list', 'view', 'audit', 'outdated', 'why', 'pack', 'init', 'version', 'config', 'cache', 'prune', 'exec', 'dlx'];
const DIRECTORY_CHANGE = /(?:\b(?:cd|pushd)|\s--(?:prefix|dir|cwd)|\s-C)(?:\s+|=)(?:"([^"]*)"|'([^']*)'|([^\s"';&|)]+))/g;
const UNKNOWN_DIRECTORY = /^~|[$`]/;

export type PackageScripts = (name: string, directories: readonly string[]) => readonly string[] | undefined;

export function directoriesNamedIn(command: string): string[] {
  return [...command.matchAll(DIRECTORY_CHANGE)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

export function packageScriptOf(simpleCommand: string): string | undefined {
  const words = simpleCommand.split(/\s+/).map((word) => word.replace(/["']/g, ''));
  const tool = words.findIndex((word) => PACKAGE_TOOL.test(word));
  if (tool === -1) return undefined;
  const rest = words.slice(tool + 1);
  const run = rest.findIndex((word) => RUN_WORDS.includes(word));
  const name = rest.slice(run + 1).find((word) => !word.startsWith('-'));
  return run === -1 && name !== undefined && TOOL_SUBCOMMANDS.includes(name) ? undefined : name;
}

function packageFilesIn(workDir: string): string[] {
  const files: string[] = [];
  const pending = [workDir];
  let seen = 0;
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    const entries = readdirSync(directory, { withFileTypes: true });
    seen += entries.length;
    if (seen > MAX_ENTRIES) throw new Error(`more than ${MAX_ENTRIES} files to look through`);
    const here = directory;
    files.push(...entries.filter((entry) => entry.name === PACKAGE_FILE).map((entry) => join(here, entry.name)));
    pending.push(...entries.filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORIES.includes(entry.name)).map((entry) => join(here, entry.name)));
  }
  return files;
}

function scriptsOf(file: string): Array<[string, string]> {
  const text = realFsOps.readFile(file, MAX_PACKAGE_FILE_BYTES);
  if (Buffer.byteLength(text) >= MAX_PACKAGE_FILE_BYTES) throw new Error(`${PACKAGE_FILE} is too large to check`);
  const manifest: unknown = JSON.parse(text);
  if (!isRecord(manifest)) throw new Error(`${PACKAGE_FILE} is not an object`);
  const scripts = manifest['scripts'] ?? {};
  if (!isRecord(scripts)) throw new Error(`${PACKAGE_FILE} has unreadable scripts`);
  return Object.entries(scripts).map(([name, command]) => {
    if (typeof command !== 'string') throw new Error(`${PACKAGE_FILE} has a script that is not text`);
    return [name, command];
  });
}

function isInside(workDir: string, directory: string): boolean {
  if (UNKNOWN_DIRECTORY.test(directory)) return false;
  const path = relative(workDir, resolve(workDir, directory));
  return !path.startsWith('..') && !isAbsolute(path);
}

export function packageScriptsIn(workDir: string, onUnreadable: (error: unknown) => void): PackageScripts {
  return (name, directories) => {
    if (!directories.every((directory) => isInside(workDir, directory))) return undefined;
    try {
      const scripts = packageFilesIn(workDir).flatMap(scriptsOf);
      if (!scripts.some(([script]) => script === name)) return undefined;
      const alsoRun = [name, `pre${name}`, `post${name}`];
      return scripts.filter(([script]) => alsoRun.includes(script)).map(([, command]) => command);
    } catch (error) {
      onUnreadable(error);
      return undefined;
    }
  };
}
