import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from '../store/redact.js';
import { checkDraft, parsePrivateTerms, publicText } from './check.js';

const SECRET = 'registered-secret-value-123';

function redactor(): Redactor {
  const r = new Redactor();
  r.register(SECRET);
  return r;
}

function reasonsFor(text: string, terms: readonly string[] = []): string[] {
  const result = checkDraft(text, redactor(), terms);
  return result.ok ? [] : result.reasons;
}

test('checkDraft rejects 192.168.0.126, keglab.dev, a registered secret', () => {
  assert.deepEqual(reasonsFor('Bullpen runs on 192.168.0.126 at night.'), ['ipv4 address']);
  assert.deepEqual(reasonsFor('Secrets live at bao.keglab.dev.'), ['private host keglab.dev']);
  assert.deepEqual(reasonsFor(`The token was ${SECRET}.`), ['registered secret']);
});

test('checkDraft passes an ordinary post', () => {
  const post = '# What a flaky test taught Bullpen\n\nCoordinators retried twice, then asked Kevin. Version 1.2.3 shipped.\n\n```cpp\nstd::vector<int> v;\n```\n';
  assert.deepEqual(checkDraft(post, redactor(), ['acme']), { ok: true });
});

test('checkDraft rejects IPv6 addresses but not C++ scope or clock times', () => {
  for (const address of ['fe80::1', '2001:db8::8a2e:370:7334', '::1', '[2001:db8::1]:8080', 'at fe80::1.', '::ffff:10.0.0.1']) {
    assert.ok(reasonsFor(`Reach it on ${address}`).includes('ipv6 address'), address);
  }
  assert.deepEqual(reasonsFor('std::vector and Foo::bar at 12:30:45 and http://x'), []);
});

test('checkDraft rejects private hosts and jonas as a word, case-insensitively', () => {
  assert.deepEqual(reasonsFor('ssh to nas.local'), ['private host suffix .local']);
  assert.deepEqual(reasonsFor('router.LAN is slow'), ['private host suffix .lan']);
  assert.deepEqual(reasonsFor('Deployed to JONAS today'), ['private name jonas']);
  assert.deepEqual(reasonsFor('Jonas, the server'), ['private name jonas']);
  assert.deepEqual(reasonsFor('a locale and a language, jonasson'), []);
});

test('underscores (markdown italics, identifiers) do not hide a match', () => {
  assert.deepEqual(reasonsFor('Thanks, _Jonas_!'), ['private name jonas']);
  assert.deepEqual(reasonsFor('ran on jonas_box'), ['private name jonas']);
  assert.deepEqual(reasonsFor('reached _10.0.0.5_ first'), ['ipv4 address']);
  assert.deepEqual(reasonsFor('host_192.168.0.126'), ['ipv4 address']);
  assert.deepEqual(reasonsFor('see nas.local_ and r.lan_'), ['private host suffix .local', 'private host suffix .lan']);
});

test('checkDraft rejects credential prefixes and email addresses', () => {
  assert.deepEqual(reasonsFor('key sk-ant-xyz'), ['token prefix sk-ant-']);
  assert.deepEqual(reasonsFor('ghp_abc'), ['token prefix ghp_']);
  assert.deepEqual(reasonsFor('github_pat_abc'), ['token prefix github_pat_']);
  assert.deepEqual(reasonsFor('hvs.CAES'), ['token prefix hvs.']);
  assert.deepEqual(reasonsFor('mail kevin@example.com'), ['email address']);
});

test('checkDraft rejects private terms case-insensitively and never echoes the match', () => {
  const result = checkDraft('Work for Acme Corp went well', redactor(), parsePrivateTerms(' acme corp , ,'));
  assert.deepEqual(result, { ok: false, reasons: ['private term'] });
});

test('checkDraft reports every failed rule at once', () => {
  assert.deepEqual(reasonsFor(`jonas 10.0.0.2 ${SECRET} a@b.io`), ['registered secret', 'ipv4 address', 'private name jonas', 'email address']);
});

test('publicText covers the title and slug as well as the body', () => {
  const text = publicText({ title: 'Notes from Jonas', slug: 'notes', markdown: 'clean body' });
  assert.deepEqual(reasonsFor(text), ['private name jonas']);
  assert.deepEqual(reasonsFor(publicText({ title: 'ok', slug: 'jonas-notes', markdown: 'clean' })), ['private name jonas']);
});

test('parsePrivateTerms trims and drops empty entries', () => {
  assert.deepEqual(parsePrivateTerms(undefined), []);
  assert.deepEqual(parsePrivateTerms(''), []);
  assert.deepEqual(parsePrivateTerms('a, b ,,c '), ['a', 'b', 'c']);
});

test('checkDraft sees through full-width digits, zero-width characters and soft hyphens', () => {
  assert.deepEqual(reasonsFor('Bullpen runs on １９２．１６８．０．１２６ at night.'), ['ipv4 address']);
  assert.deepEqual(reasonsFor('Bullpen runs on 192.168\u200b.0.126 at night.'), ['ipv4 address']);
  assert.deepEqual(reasonsFor('Secrets live at bao.keg\u00adlab.dev today'), ['private host keglab.dev']);
  assert.deepEqual(reasonsFor('Deployed to J\u200donas today'), ['private name jonas']);
  assert.deepEqual(reasonsFor(`The token was registered-\u200bsecret-value-123.`), ['registered secret']);
  assert.deepEqual(reasonsFor('Key sk\u2060-ant-abc'), ['token prefix sk-ant-']);
  assert.deepEqual(reasonsFor('Café ﬁx shipped — v1.2.3'), []);
});
