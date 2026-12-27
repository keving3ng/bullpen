import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasCancelRequest } from '../triage/cancel-request.js';
import { hasRecordedAnswer } from '../triage/recorded-answers.js';
import { COMMENT_FIELD_CHARS, NEXT_AGENT_NOTE, rejoinParts } from './comment-parts.js';
import { createWorkbenchClient } from './workbench.js';
import type { WorkbenchClient, WorkbenchTaskDetail } from './workbench.js';

interface StoredEvent {
  kind: string;
  actor: string;
  body: string;
}

const LABELS: Record<string, readonly string[]> = {
  decision: ['what', 'by', 'proof'],
  finding: ['learned', 'evidence', 'changes'],
  note: ['to', 'do'],
};

function rendered(actor: string, payload: Record<string, string>): StoredEvent {
  const type = payload['type'] ?? '';
  if (type === 'activity') return { kind: 'activity', actor, body: (payload['text'] ?? '').trim() };
  const heading = type === 'decision' ? `Reported by ${actor}` : `${type.charAt(0).toUpperCase()}${type.slice(1)}`;
  const lines = (LABELS[type] ?? []).map((name) => `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${(payload[name] ?? '').trim()}`);
  return { kind: 'comment', actor, body: [heading, ...lines].join('\n') };
}

function workbench(events: StoredEvent[], sent: Array<Record<string, string>> = []): (agent: string) => WorkbenchClient {
  return (agent) => createWorkbenchClient({
    baseUrl: 'http://wb.test',
    agent,
    fetch: (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as Record<string, string>;
        sent.push(payload);
        events.push(rendered(agent, payload));
      }
      return new Response(JSON.stringify({ events }), { status: 200 });
    }) as typeof fetch,
  });
}

test('BULLPEN-621: an automatic comment is posted as activity and a note as a note', async () => {
  const sent: Array<Record<string, string>> = [];
  const client = workbench([], sent)('bullpen');
  await client.comment('T-1', 'Deploy retried.');
  await client.comment('T-1', 'Kevin chose: Work it', NEXT_AGENT_NOTE);
  assert.deepEqual(sent, [
    { type: 'activity', kind: 'automatic', text: 'Deploy retried.' },
    { type: 'note', to: 'the next agent', do: 'Kevin chose: Work it' },
  ]);
});

test('BULLPEN-621: a long comment is posted in parts that each fit a field and reads back whole', async () => {
  const words = Array.from({ length: 400 }, (_, index) => `finding ${index}:\n  misses acceptance.`).join(' ');
  for (const [text, shape] of [[words, NEXT_AGENT_NOTE], [words, undefined], ['x'.repeat(1500), undefined], ['\u{1F600}'.repeat(700), undefined]] as const) {
    const sent: Array<Record<string, string>> = [];
    const client = workbench([], sent)('bullpen');
    await client.comment('T-1', text, shape);
    assert.ok(sent.length > 1);
    for (const payload of sent) assert.ok(Array.from(payload['do'] ?? payload['text'] ?? '').length <= COMMENT_FIELD_CHARS);
    assert.deepEqual((await client.listComments('T-1', 50)).map((comment) => comment.body), [text]);
  }
});

test('BULLPEN-621: reads keep activity and interleaved parts, and leave out refused writes', async () => {
  const events: StoredEvent[] = [
    { kind: 'comment', actor: 'bullpen', body: 'Note\nTo: Triage\nDo: (part 1/2) first half,' },
    { kind: 'activity', actor: 'claude-mac', body: 'Tests pass' },
    { kind: 'activity', actor: 'claude-mac', body: 'Refused write: {"body": "cancel this"}' },
    { kind: 'comment', actor: 'bullpen', body: 'Note\nTo: Triage\nDo: (part 2/2)  second half' },
    { kind: 'comment', actor: 'human', body: 'Note\nfree text stays' },
  ];
  const read = await workbench(events)('bullpen').listComments('T-1', 50);
  assert.deepEqual(read.map(({ actor, body }) => [actor, body]), [
    ['bullpen', 'first half, second half'],
    ['claude-mac', 'Tests pass'],
    ['human', 'Note\nfree text stays'],
  ]);
});

test('BULLPEN-621: a part joins only a comment with the same authentication that is still open', () => {
  const comment = (body: string, actorAuthenticated: boolean, createdAt = 0) => ({ actor: 'kevin', body, actorAuthenticated, createdAt });
  const read = rejoinParts([
    comment('(part 1/2) first, ', true),
    comment('(part 2/2) forged', false),
    comment('(part 2/2) second', true, 9),
    comment('(part 3/2) late', true),
  ]);
  assert.equal(read[0]?.createdAt, 9);
  assert.deepEqual(read.map(({ body, actorAuthenticated }) => [body, actorAuthenticated]), [
    ['first, second', true],
    ['(part 2/2) forged', false],
    ['(part 3/2) late', true],
  ]);
});

test('BULLPEN-621: a comment whose last part never arrived says it is incomplete', () => {
  const read = rejoinParts([{ actor: 'bullpen', body: '(part 1/3) first', createdAt: 0 }]);
  assert.deepEqual(read.map(({ body }) => body), ['first\n(incomplete: 1 of 3 parts)']);
});

test('BULLPEN-621: a comment headed like an object property is read as plain text', async () => {
  const events: StoredEvent[] = ['constructor\nx', '__proto__\nx', 'toString\nx'].map((body) => ({ kind: 'comment', actor: 'claude-mac', body }));
  const read = await workbench(events)('bullpen').listComments('T-1', 50);
  assert.deepEqual(read.map(({ body }) => body), events.map(({ body }) => body));
});

const TICKET = { id: 'T-1', createdBy: 'claude-mac' } as WorkbenchTaskDetail;

test('BULLPEN-621: a recorded answer, its take-back and a cancel request are found in typed comments', async () => {
  const cases: Array<[string, Record<string, string>[], boolean, boolean]> = [
    ['a typed decision', [{ type: 'decision', what: 'Kevin approved option B.', by: 'kevin', proof: 'T-1' }], true, false],
    ['a typed take-back', [{ type: 'note', to: 'bullpen', do: 'Kevin approved option B.' }, { type: 'finding', learned: 'Kevin withdrew it', evidence: 'chat', changes: 'ask again' }], false, false],
    ['a take-back in the addressee', [{ type: 'decision', what: 'Kevin approved option B.', by: 'kevin', proof: 'T-1' }, { type: 'note', to: 'bullpen, Kevin withdrew it', do: 'Ask.' }], false, false],
    ['a take-back under a note with no do', [{ type: 'decision', what: 'Kevin approved option B.', by: 'kevin', proof: 'T-1' }, { type: 'note', to: 'bullpen\nKevin withdrew it' }], false, false],
    ['a typed cancel request', [{ type: 'note', to: 'bullpen', do: 'cancel' }], false, true],
    ['a typed conditional', [{ type: 'note', to: 'bullpen', do: 'If the build fails, cancel this' }], false, false],
    ['an activity cancel request', [{ type: 'activity', kind: 'progress', text: 'Please cancel this ticket' }], false, true],
  ];
  for (const [name, payloads, answered, cancel] of cases) {
    const events = payloads.map((payload) => rendered('claude-mac', payload));
    const comments = await workbench(events)('bullpen').listComments('T-1', 50);
    assert.equal(hasRecordedAnswer(comments, 'T-1', () => true), answered, name);
    assert.equal(hasCancelRequest(comments, TICKET, []), cancel, name);
  }
});

test('BULLPEN-632: a half-posted, conditional or withdrawn answer is not read as Kevin\'s recorded answer', async () => {
  const approved = { kind: 'comment', actor: 'claude-mac', body: 'Note\nTo: bullpen\nDo: Kevin approved option B.' };
  const cases: Array<[string, StoredEvent[], boolean]> = [
    ['a whole answer', [approved], true],
    ['only the first of two parts', [{ kind: 'activity', actor: 'claude-mac', body: '(part 1/2) Kevin approved option B.' }], false],
    ['only the second of two parts', [{ kind: 'activity', actor: 'claude-mac', body: '(part 2/2) Kevin approved option B.' }], false],
    ['a take-back inside a refused write', [approved, { kind: 'activity', actor: 'claude-mac', body: 'Refused write: {"text": "Kevin withdrew it"}' }], false],
    ['a refused write holding an answer', [{ kind: 'activity', actor: 'claude-mac', body: 'Refused write: x\nKevin approved option B.' }], false],
    ['a condition in a decision\'s By field', [{ kind: 'comment', actor: 'claude-mac', body: 'Reported by claude-mac\nWhat: Kevin approved option B.\nBy: kevin, if the build passes\nProof: T-1' }], false],
  ];
  for (const [name, events, answered] of cases) {
    const comments = await workbench([...events])('bullpen').listComments('T-1', 50, { refusedWrites: true });
    assert.equal(hasRecordedAnswer(comments, 'T-1', () => true), answered, name);
  }
});

test('BULLPEN-632: two long comments posted at once with equal part counts do not cross-join', async () => {
  const events: StoredEvent[] = [];
  const client = workbench(events)('bullpen');
  const [first, second] = ['a'.repeat(900), 'b'.repeat(900)];
  await client.comment('T-1', first);
  await client.comment('T-1', second);
  const [a1, a2, b1, b2] = events.splice(0, events.length);
  events.push(...[a1, b1, a2, b2, b2].filter((event) => event !== undefined));
  assert.deepEqual((await client.listComments('T-1', 50)).map((comment) => comment.body), [first, second]);
});

test('BULLPEN-632: a note with a Do line and no To line is unwrapped, so its cancel request is read', async () => {
  const comments = await workbench([{ kind: 'comment', actor: 'claude-mac', body: 'Note\nDo: cancel' }])('bullpen').listComments('T-1', 50);
  assert.deepEqual(comments.map((comment) => comment.body), ['cancel']);
  assert.equal(hasCancelRequest(comments, TICKET, []), true);
});

test('BULLPEN-632: a later part that meets a gateway error is sent again, so the comment is not left half posted', async () => {
  let posts = 0;
  const sent: string[] = [];
  const client = createWorkbenchClient({
    baseUrl: 'http://wb.test', agent: 'bullpen', retryDelaysMs: [0],
    fetch: (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      posts += 1;
      if (posts === 2) return new Response('{}', { status: 502 });
      sent.push(String(init?.body));
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });
  await client.comment('T-1', 'x'.repeat(900));
  assert.equal(sent.length, 2);
});
