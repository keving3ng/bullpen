import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnContext } from './turn-context.js';

test('outside a turn the origin is system; inside it is what begin set', () => {
  const turn = new TurnContext();
  assert.deepEqual(turn.current(), { kind: 'system' });
  turn.begin({ kind: 'kevin_telegram', messageId: 5, text: 'hi' });
  assert.deepEqual(turn.current(), { kind: 'kevin_telegram', messageId: 5, text: 'hi' });
  turn.end();
  assert.deepEqual(turn.current(), { kind: 'system' });
});

test('begin refuses to overlap an open turn', () => {
  const turn = new TurnContext();
  turn.begin({ kind: 'system' });
  assert.throws(() => turn.begin({ kind: 'kevin_telegram', messageId: 1, text: 'x' }));
});
