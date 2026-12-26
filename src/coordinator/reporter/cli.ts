import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createAgentReceiverSend } from '../../clients/agent-receiver.js';
import { errorMessage } from '../../errors.js';
import { report } from './report.js';
import { Spool } from './spool.js';
import { takeRunToken } from './run-token.js';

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

async function main(): Promise<void> {
  const args = readArgs();
  const token = takeRunToken();
  const spool = new Spool(args.spoolPath);
  const send = createAgentReceiverSend(args.url, fetch, token);
  const child = spawn(args.command, args.commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  await report({ child, spool, spoolPath: args.spoolPath, runId: args.runId, send, log, redact: (text) => text });
}

main().catch((error: unknown) => {
  log(errorMessage(error));
  process.exitCode = 1;
});
