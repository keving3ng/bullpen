import { request } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { COMMAND_GATE_URL_ENV } from './command-gate-server.js';

async function waitForTurn(url: string): Promise<void> {
  const sending = request(url, { method: 'POST' });
  const answered = new Promise<void>((resolve, reject) => {
    sending.on('response', (response) => {
      response.resume();
      response.on('end', resolve);
    });
    sending.on('error', reject);
  });
  await Promise.all([pipeline(process.stdin, sending), answered]);
}

const url = process.env[COMMAND_GATE_URL_ENV];
if (url !== undefined) {
  waitForTurn(url).catch((error: unknown) => {
    process.stderr.write(`[bullpen] the command queue did not answer, running now: ${error instanceof Error ? error.message : String(error)}\n`);
  });
}
