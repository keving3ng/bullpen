import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../../async.js';
import { acceptRecords, batchSchema, CONTRACT_VERSION } from './contract.js';
import type { AgentRecord } from './contract.js';

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url));

interface Receiver {
  records: AgentRecord[];
  url: string;
  requests: number;
  logins: Array<string | undefined>;
  dropReplies: number;
  status: number;
  stop(): Promise<void>;
  start(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function startReceiver(t: TestContext): Promise<Receiver> {
  let server: Server | undefined;
  let port = 0;
  let through = 0;
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const batch = batchSchema.parse(JSON.parse(await readBody(request)));
    receiver.requests += 1;
    receiver.logins.push(request.headers.authorization);
    assert.equal(batch.contractVersion, CONTRACT_VERSION);
    if (receiver.status !== 200) return void response.writeHead(receiver.status).end();
    const result = acceptRecords(through, batch.records);
    receiver.records.push(...result.accepted);
    through = result.ackedThrough;
    if (receiver.dropReplies > 0) {
      receiver.dropReplies -= 1;
      return void request.socket.destroy();
    }
    response.end(JSON.stringify({ contractVersion: CONTRACT_VERSION, ackedThrough: through }));
  }
  const receiver: Receiver = {
    records: [],
    url: '',
    requests: 0,
    logins: [],
    dropReplies: 0,
    status: 200,
    async start() {
      server = createServer((request, response) => void handle(request, response));
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      port = address.port;
      receiver.url = `http://127.0.0.1:${port}/records`;
    },
    async stop() {
      if (!server?.listening) return;
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
  await receiver.start();
  t.after(() => receiver.stop());
  return receiver;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'reporter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startReporter(t: TestContext, url: string, spool: string, script: string): Promise<number | null> {
  const child = spawn(process.execPath, [CLI, '--url', url, '--run-id', 'run-1', '--spool', spool, '--', process.execPath, '-e', script], { stdio: 'ignore' });
  t.after(() => void child.kill('SIGKILL'));
  return new Promise((resolve) => child.on('close', resolve));
}

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await sleep(20);
}

function summary(records: readonly AgentRecord[]): string[] {
  return records.map((r) => (r.kind === 'line' ? `${r.seq} ${r.text}` : `${r.seq} exit ${r.code} ${r.stderrTail}`));
}

test('BULLPEN-524: output and exit produced while the receiver is down arrive exactly once, in order', async (t) => {
  const receiver = await startReceiver(t);
  const dir = tempDir(t);
  const gate = join(dir, 'gate');
  const spool = join(dir, 'spool');
  const script = `const fs = require('node:fs');
    console.log('before');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(gate)})) return;
      clearInterval(timer);
      console.log('during one');
      console.log('during two');
      process.stderr.write('boom');
      process.exitCode = 3;
    }, 10);`;
  const exited = startReporter(t, receiver.url, spool, script);
  await until(() => receiver.records.length === 1);
  await receiver.stop();
  writeFileSync(gate, '');
  await until(() => readFileSync(spool, 'utf8').includes('"kind":"exit"'));
  await receiver.start();

  assert.equal(await exited, 0);
  assert.deepEqual(summary(receiver.records), ['1 before', '2 during one', '3 during two', '4 exit 3 boom']);
  assert.deepEqual([...new Set(receiver.logins)], [undefined]);
});

test('BULLPEN-524: a lost acknowledgement does not duplicate records, and a used spool never reruns the command', async (t) => {
  const receiver = await startReceiver(t);
  receiver.dropReplies = 2;
  const dir = tempDir(t);
  const spool = join(dir, 'spool');
  const long = 'x'.repeat(600 * 1024);

  assert.equal(await startReporter(t, receiver.url, spool, `console.log('x'.repeat(${long.length})); console.log('after')`), 0);
  assert.deepEqual(summary(receiver.records), [`1 ${long}`, '2 after', '3 exit 0 ']);

  const marker = join(dir, 'ran');
  assert.equal(await startReporter(t, receiver.url, spool, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`), 1);
  assert.equal(existsSync(marker), false);
});

test('BULLPEN-524: a receiver that refuses the contract or the login stops the command instead of being retried', async (t) => {
  const receiver = await startReceiver(t);
  for (const status of [426, 401]) {
    receiver.status = status;
    receiver.requests = 0;

    assert.equal(await startReporter(t, receiver.url, join(tempDir(t), 'spool'), `console.log('one'); setInterval(() => {}, 1000)`), 1, String(status));
    assert.equal(receiver.requests, 1, String(status));
  }
});
