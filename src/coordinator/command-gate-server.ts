import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { CommandGate } from './command-gate.js';

export const COMMAND_GATE_URL_ENV = 'BULLPEN_COMMAND_GATE_URL';

const LOOPBACK = '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const SECRET_BYTES = 32;
const HOOK_GRACE_SECONDS = 60;
const HookInput = z.object({ tool_input: z.object({ command: z.string() }) });

export interface CommandGateHook {
  command: string;
  timeoutSeconds: number;
}

export interface CommandGateServer {
  urlFor: (runId: string) => string;
  hook: CommandGateHook;
  close: () => Promise<void>;
}

async function commandOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('hook input is too large');
    chunks.push(chunk);
  }
  return HookInput.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).tool_input.command;
}

function matches(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function startCommandGateServer(gate: CommandGate, maxWaitMs: number): Promise<CommandGateServer> {
  const secret = randomBytes(SECRET_BYTES);
  const tokenOf = (runId: string): string => createHmac('sha256', secret).update(runId).digest('hex');
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const [, runId = '', token = ''] = (request.url ?? '').split('/');
    if (!matches(token, tokenOf(runId))) {
      response.writeHead(403).end();
      return;
    }
    const abandoned = new AbortController();
    response.on('close', () => abandoned.abort());
    await gate.acquire(runId, await commandOf(request), abandoned.signal);
    response.writeHead(204).end();
  };
  const server = createServer((request, response) => {
    answer(request, response).catch(() => {
      response.writeHead(400).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOOPBACK, resolve);
  });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the command gate has no port');
  const script = fileURLToPath(new URL('./command-gate-hook.js', import.meta.url));
  return {
    urlFor: (runId) => `http://${LOOPBACK}:${address.port}/${runId}/${tokenOf(runId)}`,
    hook: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`, timeoutSeconds: Math.ceil(maxWaitMs / 1000) + HOOK_GRACE_SECONDS },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
