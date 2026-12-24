import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isRecord } from '../errors.js';
import { realFsOps } from '../fs-ops.js';

const PACKAGE_FILE = 'package.json';
const SKIPPED_DIRECTORIES: readonly string[] = ['node_modules', '.git'];
const MAX_ENTRIES = 20_000;
const MAX_PACKAGE_FILES = 200;
const MAX_TOTAL_BYTES = 1_000_000;
const PACKAGE_TOOL = /^(?:\S*\/)?(?:npm|pnpm|yarn|bun)$/;
const RUN_WORDS: readonly string[] = ['run', 'run-script'];
const TOOL_SUBCOMMANDS: readonly string[] = ['ci', 'install', 'i', 'add', 'remove', 'uninstall', 'update', 'ls', 'list', 'view', 'audit', 'outdated', 'why', 'pack', 'init', 'version', 'config', 'cache', 'prune', 'exec', 'dlx'];
const DIRECTORY_CHANGE = /(?:\b(?:cd|pushd)|\s--(?:prefix|dir|cwd)|\s-C)(?:\s+|=)(?:"([^"]*)"|'([^']*)'|([^\s"';&|)]+))/g;
const UNKNOWN_DIRECTORY = /^~|[$`]/;

interface NamedScript {
  name: string;
  command: string;
}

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
    if (files.length > MAX_PACKAGE_FILES) throw new Error(`more than ${MAX_PACKAGE_FILES} ${PACKAGE_FILE} files`);
    pending.push(...entries.filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORIES.includes(entry.name)).map((entry) => join(here, entry.name)));
  }
  return files;
}

function scriptsOf(manifest: unknown): NamedScript[] {
  if (!isRecord(manifest)) throw new Error(`${PACKAGE_FILE} is not an object`);
  const scripts = manifest['scripts'] ?? {};
  if (!isRecord(scripts)) throw new Error(`${PACKAGE_FILE} has unreadable scripts`);
  return Object.entries(scripts).map(([name, command]) => {
    if (typeof command !== 'string') throw new Error(`${PACKAGE_FILE} has a script that is not text`);
    return { name, command };
  });
}

function allScriptsIn(workDir: string): NamedScript[] {
  let bytesLeft = MAX_TOTAL_BYTES;
  return packageFilesIn(workDir).flatMap((file) => {
    const text = realFsOps.readFile(file, bytesLeft);
    bytesLeft -= Buffer.byteLength(text);
    if (bytesLeft <= 0) throw new Error(`more than ${MAX_TOTAL_BYTES} bytes of ${PACKAGE_FILE} files`);
    return scriptsOf(JSON.parse(text));
  });
}

function isInside(workDir: string, directory: string): boolean {
  if (UNKNOWN_DIRECTORY.test(directory)) return false;
  const path = relative(workDir, resolve(workDir, directory));
  return !path.startsWith('..') && !isAbsolute(path);
}

export function packageScriptsIn(workDir: string, onUnreadable: (error: unknown) => void): PackageScripts {
  let found: { scripts: NamedScript[] | undefined } | undefined;
  const readOnce = (): NamedScript[] | undefined => {
    if (found !== undefined) return found.scripts;
    try {
      found = { scripts: allScriptsIn(workDir) };
    } catch (error) {
      found = { scripts: undefined };
      onUnreadable(error);
    }
    return found.scripts;
  };
  return (name, directories) => {
    if (!directories.every((directory) => isInside(workDir, directory))) return undefined;
    const scripts = readOnce();
    if (scripts?.some((script) => script.name === name) !== true) return undefined;
    const alsoRun = [name, `pre${name}`, `post${name}`];
    return scripts.filter((script) => alsoRun.includes(script.name)).map((script) => script.command);
  };
}
