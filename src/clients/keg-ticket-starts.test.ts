import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKegTicketStartsClient } from './keg-ticket-starts.js';

test('BULLPEN-775: a list of start requests as long as the newest 50 Keg serves says it was cut there', async () => {
  for (const [served, cutAt] of [[49, undefined], [50, 50]] as const) {
    const items = Array.from({ length: served }, (_, index) => ({ id: `start-${index}`, task_id: `POUR-${index}`, fingerprint: 'f', state: 'approved' }));
    const client = createKegTicketStartsClient({ baseUrl: 'http://keg.test', agent: 'bullpen', fetch: async () => Response.json({ items }), getToken: async () => 'token' });
    const listed = await client.list();
    assert.deepEqual([listed.items.length, listed.cutAt], [served, cutAt]);
  }
});
