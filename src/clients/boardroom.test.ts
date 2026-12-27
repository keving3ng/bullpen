import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { readModelSettings } from './boardroom.js';

test('BULLPEN-639: a settings answer that unpacks past 64 KB is dropped, a small one is read', async (t) => {
  let body = gzipSync(JSON.stringify({ revision: 1, models: {} }));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(body);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.close(); });
  const reader = { fetch, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: async () => 'made-up-token' };
  const read = (): Promise<unknown> => readModelSettings(reader, new AbortController().signal);
  assert.deepEqual(await read(), { revision: 1, models: {} });
  body = gzipSync(Buffer.alloc(32 * 1024 * 1024, ' '));
  await assert.rejects(read(), /more than 64 KB/);
});
