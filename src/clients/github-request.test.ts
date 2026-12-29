import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstOf, getOne, githubRequester } from './github-request.js';

function answering(body: unknown, headers: Record<string, string> = {}, asked: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    asked.push(String(input));
    return Response.json(body, { headers });
  }) as typeof fetch;
}

test('BULLPEN-775: a one-answer GitHub read fails when the answer is a list or one page of a longer one', async () => {
  const read = (body: unknown, headers?: Record<string, string>): Promise<unknown> => getOne(githubRequester({ fetch: answering(body, headers), apiUrl: 'https://api.test' }, 'token'), '/repos/o/r/pulls?state=open');
  assert.deepEqual(await read({ number: 1 }), { number: 1 });
  await assert.rejects(read([{ number: 1 }]), /\/repos\/o\/r\/pulls with a list/);
  await assert.rejects(read({ total_count: 31, items: [] }, { link: '<https://api.test/x?page=2>; rel="next"' }), /one page of a longer list/);
});

test('BULLPEN-775: firstOf asks for one item, says so in the request and refuses an answer that is not a list', async () => {
  const asked: string[] = [];
  const request = (body: unknown): ReturnType<typeof githubRequester> => githubRequester({ fetch: answering(body, {}, asked), apiUrl: 'https://api.test' }, 'token');
  assert.deepEqual(await firstOf(request([{ state: 'success' }, { state: 'old' }]), '/repos/o/r/deployments/1/statuses'), { state: 'success' });
  assert.equal(await firstOf(request([]), '/repos/o/r/pulls?state=open'), undefined);
  assert.deepEqual(asked, ['https://api.test/repos/o/r/deployments/1/statuses?per_page=1', 'https://api.test/repos/o/r/pulls?state=open&per_page=1']);
  await assert.rejects(firstOf(request({ message: 'no' }), '/repos/o/r/pulls'), /is not a list/);
});
