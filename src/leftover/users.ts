import { execFile, type SpawnOptions } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sleepUnlessAborted } from '../async.js';
import type { CoordUser } from '../config.js';
import { createCoordExec, KILL_ALL_COORD_PROCESSES } from '../coordinator/coord-exec.js';
import { roleModel } from '../model-roles.js';

const run = promisify(execFile);
const STEP_LIMIT_MS = 900_000;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const PID_NAME = /^\d+$/;

function codexConfig(): string {
  const { model, effort } = roleModel('chatgpt_implementer');
  return `model = "${model}"
model_reasoning_effort = "${effort}"
approval_policy = "never"
web_search = "disabled"
cli_auth_credentials_store = "file"

[features]
apps = false
plugins = false
remote_plugin = false
plugin_sharing = false
browser_use = false
computer_use = false
image_generation = false
hooks = false
goals = false
multi_agent = false
`;
}

export interface Box {
  codex: string;
  home: string;
  folder: string;
  codexUser: CoordUser;
  gitUser: CoordUser;
}

export function codexEnv(box: Box): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: box.home,
    CODEX_HOME: box.home,
    TMPDIR: join(box.folder, 'job', 'tmp'),
    LANG: 'C.UTF-8',
  };
}

export function asCodex(box: Box): SpawnOptions {
  return { uid: box.codexUser.uid, gid: box.codexUser.gid, env: codexEnv(box), cwd: box.home };
}

export async function runAs(user: CoordUser, command: readonly [string, ...string[]], cwd: string, env: Record<string, string>, timeout = STEP_LIMIT_MS): Promise<string> {
  const [file, ...args] = command;
  const { stdout } = await run(file, args, { cwd, env, uid: user.uid, gid: user.gid, timeout, killSignal: 'SIGKILL', maxBuffer: OUTPUT_LIMIT });
  return stdout;
}

const KILL_ROUNDS = 50;
const CLEAN_SCANS = 3;
const RESTORE_LIMIT_MS = 10_000;
const KILL_PAUSE_MS = 100;

export async function processesOf(uid: number, procDir: string): Promise<number[]> {
  const pids = (await readdir(procDir)).filter((name) => PID_NAME.test(name));
  const owned = await Promise.all(pids.map(async (pid) => {
    const status = await readOrGone(join(procDir, pid, 'status'));
    const ids = /^Uid:(.*)$/m.exec(status)?.[1]?.trim().split(/\s+/) ?? [];
    return ids.includes(String(uid)) && !/^State:\s+Z/m.test(status) ? Number(pid) : undefined;
  }));
  return owned.filter((pid) => pid !== undefined);
}

async function readOrGone(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isGone(error)) return '';
    throw error;
  }
}

function isGone(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH');
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!isGone(error)) throw error;
  }
}

export async function stopCodexProcesses(box: Box): Promise<void> {
  const sweep = createCoordExec(box.codexUser);
  let clean = 0;
  for (let round = 0; round < KILL_ROUNDS; round += 1) {
    const pids = await processesOf(box.codexUser.uid, '/proc');
    clean = pids.length === 0 ? clean + 1 : 0;
    if (clean === CLEAN_SCANS) return;
    pids.forEach(kill);
    if (pids.length > 0) void sweep([...KILL_ALL_COORD_PROCESSES], '/');
    await sleepUnlessAborted(KILL_PAUSE_MS, new AbortController().signal);
  }
  throw new Error('Codex processes survived being killed');
}

export async function restoreCodexConfig(box: Box): Promise<void> {
  const script = 'umask 077; rm -f -- "$0" "$2"; printf "%s" "$1" > "$0"';
  await runAs(box.codexUser, ['/bin/sh', '-c', script, join(box.home, 'config.toml'), codexConfig(), join(box.home, '.env')], '/', codexEnv(box), RESTORE_LIMIT_MS);
}

export async function resetCodexHome(box: Box): Promise<void> {
  const env = codexEnv(box);
  await runAs(box.codexUser, ['find', box.home, '-mindepth', '1', '-maxdepth', '1', '!', '-name', 'auth.json', '-exec', 'rm', '-rf', '--', '{}', '+'], '/', env);
  await restoreCodexConfig(box);
}
