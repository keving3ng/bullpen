import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeGithubToken } from './github-credential.js';

test('BULLPEN-153: a probe answer maps to accepted, rejected or inconclusive and sends the token only as a bearer header', async () => {
  const cases: [number | 'throw', string][] = [[200, 'accepted'], [401, 'rejected'], [403, 'inconclusive'], [500, 'inconclusive'], ['throw', 'inconclusive']];
  for (const [status, expected] of cases) {
    let header = '';
    let url = '';
    const fakeFetch: typeof fetch = async (target, init) => {
      url = String(target);
      header = String((init?.headers as Record<string, string>)['authorization']);
      if (status === 'throw') throw new Error('network down');
      return new Response('{}', { status });
    };
    assert.equal(await probeGithubToken(fakeFetch, 'TOKEN_VALUE'), expected, String(status));
    assert.equal(header, 'Bearer TOKEN_VALUE');
    assert.equal(url, 'https://api.github.com/user');
  }
});
