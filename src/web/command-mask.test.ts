import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStreamLine } from '../coordinator/stream.js';
import type { StoredEvent } from '../store/events.js';
import { publicEvent } from './chat-privacy.js';

const HIDDEN = 'Zq7hunter';
const KEY_TAIL = `${HIDDEN}${'aB3x'.repeat(8)}`;
const LEAKY_COMMANDS = [
  `psql postgres://app:${HIDDEN}@db.test/app`,
  `redis-cli -u redis://:${HIDDEN}@cache.test`,
  `git clone https://app:a/b@${HIDDEN}@git.test/x`,
  `git clone https://${KEY_TAIL}@git.test/x`,
  `curl https://${KEY_TAIL}:@pay.test/v1`,
  `curl -u admin:${HIDDEN} https://a.test`,
  `curl -sSu admin:${HIDDEN} https://a.test`,
  `curl -uadmin:${HIDDEN} https://a.test`,
  `curl --user "admin:two words ${HIDDEN}" https://a.test`,
  `curl --user='admin:${HIDDEN}' https://a.test`,
  `curl --proxy-user admin:${HIDDEN} https://a.test`,
  `bash -c "curl -u \\"admin:two ${HIDDEN}\\" https://a.test"`,
  `node -e 'run("curl", ["-u", "admin:${HIDDEN}"])'`,
  `PGPASSWORD=${HIDDEN} psql`,
  `DB_PASS='two words ${HIDDEN}' npm start`,
  `export password="a\\"b ${HIDDEN}"`,
  `PASSWORD=ab"${HIDDEN}" npm start`,
  `passwordValue=${HIDDEN} signingKey=${HIDDEN} npm start`,
  `login --password ${HIDDEN}`,
  `login --db-password=${HIDDEN}`,
  `curl -d "user=a&password=${HIDDEN}" https://a.test`,
  `curl -d '{"password": "${HIDDEN}"}' https://a.test`,
  `curl -d "{\\"password\\":\\"${HIDDEN}\\"}" https://a.test`,
  `curl -H "Authorization: Basic ${HIDDEN}" https://a.test`,
  `curl -H 'x-api-key: ${HIDDEN}' https://a.test`,
  ...['sk-proj-', 'sk_live_', 'AIza', 'xoxb-', 'glpat-', 'npm_', 'hf_', 'gsk_', 'xai-', 'wbt_', 'dop_v1_'].map((prefix) => `echo ${prefix}${KEY_TAIL}`),
  `echo SG.${KEY_TAIL}.${KEY_TAIL}`,
  `echo eyJ${KEY_TAIL}.eyJ${KEY_TAIL}.${KEY_TAIL}`,
  `echo '-----BEGIN RSA PRIVATE KEY-----\n${KEY_TAIL}\n-----END RSA PRIVATE KEY-----'`,
];

function storedPayloads(command: string): Record<string, unknown>[] {
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } });
  return parseStreamLine(line, { testCommand: ['npm', 'test'], deployCommand: ['keg', 'deploy'] }).events.map((event) => event.payload);
}

function servedCommand(kind: StoredEvent['kind'], command: string): string {
  return String(publicEvent({ id: 1, ts: '', actor: 'coord-1', kind, payload: { command } })?.payload['command']);
}

test('BULLPEN-739: a secret typed in a command is masked when the command is stored, in every event it makes', () => {
  for (const leaky of LEAKY_COMMANDS) {
    const payloads = storedPayloads(`${leaky}\ngit commit && git push && npm test && keg deploy`);
    assert.equal(payloads.length, 5, leaky);
    for (const payload of payloads) assert.equal(String(payload['command']).includes(HIDDEN), false, leaky);
  }
});

test('BULLPEN-739: a command stored before the mask is masked for a viewer without a session', () => {
  for (const kind of ['tool_use', 'test', 'commit', 'push', 'deploy', 'resource_limit'] as const) {
    for (const leaky of LEAKY_COMMANDS) assert.equal(servedCommand(kind, leaky).includes(HIDDEN), false, `${kind}: ${leaky}`);
  }
});

test('BULLPEN-739: a secret cut by the length limit is masked too', () => {
  for (const [start, end] of [['curl https://app:', '@a.test'], ['curl -u "app:two ', '"'], ["PASSWORD='two ", "'"], ['echo sk-proj-', '']] as const) {
    const command = `${'x'.repeat(200 - start.length - HIDDEN.length - 1)} ${start}${KEY_TAIL}${end}`;
    assert.equal(storedPayloads(command)[0]?.['command']?.toString().includes(HIDDEN), false, `stored: ${start}`);
    if (end !== '') assert.equal(servedCommand('tool_use', command.slice(0, 200)).includes(HIDDEN), false, `served: ${start}`);
  }
});

test('BULLPEN-739: the rest of a command stays readable, and masking twice changes nothing', () => {
  const cases = [
    ['curl http://localhost:8080', 'curl http://localhost:8080'],
    ['git clone ssh://git@git.test/x && npm run build', 'git clone ssh://git@git.test/x && npm run build'],
    ['git commit --author="A B" -m "fix: the token page"', 'git commit --author="A B" -m "fix: the token page"'],
    ['docker exec -u root box ls', 'docker exec -u root box ls'],
    ['git push -u origin HEAD:main', 'git push -u origin HEAD:main'],
    ['PASSWORD=abc npm test', 'PASSWORD=[redacted] npm test'],
    ['curl -d "password=abc" https://a.test "x"', 'curl -d "password=[redacted]" https://a.test "x"'],
    ['curl -u a:b https://c:d@a.test/x', 'curl -u [redacted] https://[redacted]@a.test/x'],
  ] as const;
  for (const [command, expected] of cases) {
    assert.equal(servedCommand('tool_use', command), expected);
    assert.equal(servedCommand('tool_use', expected), expected);
  }
});

test('BULLPEN-739: a huge command is masked without a stall', () => {
  for (const piece of ['://a:', 'password', '-u', '\\"', 'a_']) {
    const startedAt = performance.now();
    storedPayloads(piece.repeat(200_000));
    assert.ok(performance.now() - startedAt < 2_000, piece);
  }
});
