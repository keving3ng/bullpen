import { execFile, type SpawnOptions } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CoordUser } from '../config.js';
import { createCoordExec, KILL_ALL_COORD_PROCESSES } from '../coordinator/coord-exec.js';

const run = promisify(execFile);
const STEP_LIMIT_MS = 900_000;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const PRIVATE_FILE_MODE = 0o600;
const NO_PROCESSES_LEFT = 137;

const CONFIG = `model = "gpt-6.3-astra"
model_reasoning_effort = "medium"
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

export async function runAs(user: CoordUser, command: readonly [string, ...string[]], cwd: string, env: Record<string, string>): Promise<string> {
  const [file, ...args] = command;
  const { stdout } = await run(file, args, { cwd, env, uid: user.uid, gid: user.gid, timeout: STEP_LIMIT_MS, maxBuffer: OUTPUT_LIMIT });
  return stdout;
}

export async function stopCodexProcesses(box: Box): Promise<void> {
  const result = await createCoordExec(box.codexUser)([...KILL_ALL_COORD_PROCESSES], '/');
  if (result.spawnError !== undefined && result.code !== NO_PROCESSES_LEFT) throw new Error(`could not stop Codex processes: ${result.spawnError}`);
}

export async function resetCodexHome(box: Box): Promise<void> {
  const keep = 'auth.json';
  await runAs(box.codexUser, ['find', box.home, '-mindepth', '1', '-maxdepth', '1', '!', '-name', keep, '-exec', 'rm', '-rf', '--', '{}', '+'], '/', codexEnv(box));
  const config = join(box.home, 'config.toml');
  await rm(config, { force: true });
  await writeFile(config, CONFIG, { flag: 'wx', mode: PRIVATE_FILE_MODE });
  await run('chown', ['-h', `${box.codexUser.uid}:${box.codexUser.gid}`, config]);
}
