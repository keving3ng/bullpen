import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TurnOrigin } from './leon/turn-context.js';
import { createOwnerMessageRouter } from './owner-router.js';
import type { OwnerMessageRouterDeps } from './owner-router.js';
import { createTelegram } from './telegram.js';
import type { OwnerMessage, OwnerVoice } from './telegram.js';
import { mayOverrideUsage } from './usage/override.js';
import { createVoiceHandler, VOICE_EMPTY_REPLY, VOICE_FAILED_REPLY } from './voice.js';

const OWNER = 42;

test('BULLPEN-88: only Kevin\'s voice message is passed on, and a forwarded one is marked as not his', async () => {
  const seen: OwnerVoice[] = [];
  const update = (id: number, from: number) => ({ update_id: id, message: { message_id: id, from: { id: from }, chat: { type: 'private' }, voice: { file_id: `f${id}` } } });
  const telegram = createTelegram({
    token: 't',
    ownerId: OWNER,
    fetch: async () => new Response(JSON.stringify({ ok: true, result: [update(1, 7), update(2, OWNER), { update_id: 3, message: { ...update(3, OWNER).message, forward_origin: {} } }] })),
    onMessage: async () => {},
    onVoice: async (voice) => void seen.push(voice),
    log: () => {},
  });
  await telegram.pollOnce();
  // BULLPEN-95: a forwarded voice note is captured, flagged as someone else speaking.
  assert.deepEqual(seen, [{ fileId: 'f2', messageId: 2 }, { fileId: 'f3', messageId: 3, forwarded: true }]);
});

test('BULLPEN-88: a transcript is echoed and marked voice; failure and silence get a short reply', async () => {
  const cases: [string, Response, string[], boolean][] = [
    ['words', new Response(JSON.stringify({ text: ' approve it ' })), ['Heard: approve it'], true],
    ['silence', new Response(JSON.stringify({ text: '' })), [VOICE_EMPTY_REPLY], false],
    ['service down', new Response('{}', { status: 503 }), [VOICE_FAILED_REPLY], false],
  ];
  for (const [label, response, replies, routed] of cases) {
    const told: string[] = [];
    const messages: OwnerMessage[] = [];
    await createVoiceHandler({
      download: async () => new Uint8Array([1]),
      sttUrl: 'http://stt',
      fetch: async () => response,
      notify: async (notice) => {
        told.push(notice.text);
        return 'sent';
      },
      route: async (message) => void messages.push(message),
      logFailure: () => {},
    })({ fileId: 'f', messageId: 5 });
    assert.deepEqual(told, replies, label);
    assert.deepEqual(messages.map((message) => message.voice), routed ? [true] : [], label);
  }
});

test('BULLPEN-88: a voice message is never a command, a ticket answer or a usage override; typed text is', async () => {
  for (const voice of [true, false]) {
    const origins: TurnOrigin[] = [];
    let answered = 0;
    const route = createOwnerMessageRouter({
      db: undefined as never,
      redactor: undefined as never,
      leon: { handle: async (_text: string, origin: TurnOrigin) => (origins.push(origin), 'ok') },
      notifier: { notify: async () => 'sent' },
      holds: undefined as never,
      ticketAnswers: async () => (answered++, undefined),
    } as OwnerMessageRouterDeps);
    await route({ text: 'start BENCH-95 regardless of usage', messageId: 1, voice });
    if (voice) await route({ text: '/approve 1', messageId: 2, voice }); // a spoken command reaches Leon, never the command handler
    assert.equal(answered, voice ? 0 : 1);
    if (voice) assert.equal(origins.length, 2);
    assert.equal(mayOverrideUsage(origins[0] as TurnOrigin, 'BENCH-95'), !voice);
  }
});
