import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createAgentReceiverSend } from '../../clients/agent-receiver.js';
import { errorMessage } from '../../errors.js';
import { killProcessGroup, streamChild } from '../attempt.js';
import type { ChildProcessLike } from '../attempt.js';
import { Delivery } from './delivery.js';
import { Spool } from './spool.js';

const TOKEN_VARIABLE = 'BULLPEN_RUN_TOKEN';
const USAGE = 'usage: cli.js --url <receiver> --run-id <id> --spool <new file> -- <command> [args]';

interface ReporterArgs {
  url: string;
  runId: string;
  spoolPath: string;
  command: string;
  commandArgs: string[];
}

function readArgs(): ReporterArgs {
  const { values, positionals } = parseArgs({
    options: { url: { type: 'string' }, 'run-id': { type: 'string' }, spool: { type: 'string' } },
    allowPositionals: true,
  });
  const [command, ...commandArgs] = positionals;
  const { url, spool: spoolPath, 'run-id': runId } = values;
  if (!url || !runId || !spoolPath || !command) throw new Error(USAGE);
  return { url, runId, spoolPath, command, commandArgs };
}

function log(message: string): void {
  process.stderr.write(`reporter: ${message}\n`);
}

function childEnv(token: string | undefined): NodeJS.ProcessEnv {
  const entries = Object.entries(process.env).filter(
    ([name, value]) => name !== TOKEN_VARIABLE && !(token && value?.includes(token)),
  );
  return Object.fromEntries(entries);
}

async function record(child: ChildProcessLike, spool: Spool, delivery: Delivery): Promise<void> {
  let failure: unknown;
  const exit = await streamChild(
    child,
    (text) => {
      try {
        spool.append({ kind: 'line', text });
        delivery.notify();
      } catch (error) {
        failure ??= error;
        killProcessGroup(child, 'SIGKILL');
      }
    },
    (text) => text,
  );
  if (failure !== undefined) throw new Error(`could not save output: ${errorMessage(failure)}`, { cause: failure });
  spool.append({ kind: 'exit', ...exit });
  delivery.finish();
}

async function main(): Promise<void> {
  const args = readArgs();
  const spool = new Spool(args.spoolPath);
  const token = process.env[TOKEN_VARIABLE];
  const delivery = new Delivery({ spool, runId: args.runId, send: createAgentReceiverSend(args.url, fetch, token), log });
  const child = spawn(args.command, args.commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: childEnv(token) });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => killProcessGroup(child, signal));
  const refused = delivery.run().then(
    () => undefined,
    (error: unknown) => {
      killProcessGroup(child, 'SIGKILL');
      return new Error(`delivery stopped, output kept in ${args.spoolPath}: ${errorMessage(error)}`, { cause: error });
    },
  );
  await record(child, spool, delivery);
  const failure = await refused;
  spool.close();
  if (failure !== undefined) throw failure;
}

main().catch((error: unknown) => {
  log(errorMessage(error));
  process.exitCode = 1;
});
