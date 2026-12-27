import { execFile, spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWorkbenchClient } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { install, remove, type InstallPaths } from './install.js';
import { readMeter } from './meter.js';
import { nextClaim } from './queue.js';
import { decide } from './rule.js';
import { tick } from './tick.js';
import { work } from './work.js';

const run = promisify(execFile);
const AGENT = 'claude-mac-leftover';
const PROJECT_CHECKOUTS: Readonly<Record<string, string>> = { bullpen: 'code/bullpen' };
const AWAKE_SECONDS = 3900;

function log(event: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

function keepAwake(args: string[]): void {
  spawn('caffeinate', ['-i', ...args], { stdio: 'ignore', detached: true }).unref();
}

async function remoteFor(projectId: string): Promise<string> {
  const checkout = PROJECT_CHECKOUTS[projectId];
  if (checkout === undefined) throw new Error(`project ${projectId} is not on the allow list`);
  const { stdout } = await run('git', ['-C', join(homedir(), checkout), 'remote', 'get-url', 'origin']);
  return stdout.trim();
}

async function branchExists(projectId: string, branch: string): Promise<boolean> {
  const { stdout } = await run('git', ['ls-remote', '--heads', await remoteFor(projectId), branch]);
  return stdout.trim() !== '';
}

async function runTick(codex: string, root: string): Promise<void> {
  const token = (await readFile(join(homedir(), '.config/workbench/tokens/claude-mac-workers'), 'utf8')).trim();
  const baseUrl = process.env['WORKBENCH_URL'] ?? 'https://workbench.keglab.dev';
  const workbench = createWorkbenchClient({ baseUrl, agent: AGENT, token, fetch });
  const queue = { workbench, projects: Object.keys(PROJECT_CHECKOUTS), now: () => new Date(), branchExists };
  const codexRelease = dirname(dirname(await realpath(codex)));
  const box = { codex: join(codexRelease, 'bin', 'codex'), codexRelease, node: process.execPath, realHome: homedir() };
  keepAwake(['-w', String(process.pid)]);
  const { wanted } = await tick({
    now: queue.now,
    meter: () => readMeter(codex),
    nextClaim: (done) => nextClaim(queue, done),
    work: (job, stop) => work({ root, box, remoteFor }, job, stop),
    log,
  });
  if (wanted) keepAwake(['-t', String(AWAKE_SECONDS)]);
}

async function main(command: string): Promise<void> {
  const codex = join(homedir(), '.codex/packages/standalone/current/bin/codex');
  const root = join(homedir(), 'Library/Application Support/chatgpt-leftover');
  const paths: InstallPaths = {
    checkout: fileURLToPath(new URL('../..', import.meta.url)),
    root,
    userHome: homedir(),
    node: process.execPath,
    workbenchUrl: process.env['WORKBENCH_URL'] ?? 'https://workbench.keglab.dev',
  };
  const uid = process.getuid?.() ?? 0;
  if (command === 'install') return install(paths, uid);
  if (command === 'remove') return remove(paths, uid);
  if (command === 'status') {
    const reading = await readMeter(codex);
    return log({ event: 'status', ...reading, ...decide(reading, new Date()) });
  }
  if (command === 'tick') return runTick(codex, root);
  throw new Error('usage: cli.js tick | status | install | remove');
}

main(process.argv[2] ?? '').catch((error: unknown) => {
  log({ event: 'error', why: cutCredentialShapes(errorMessage(error)) });
  process.exitCode = 1;
});
