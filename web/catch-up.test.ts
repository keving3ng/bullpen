import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeElement, installFakeDocument } from './testing/fake-dom.js';

const EVENT = { id: 1, ts: '2026-12-10T15:00:00Z', actor: 'bullpen', kind: 'done', project: 'alpha', ticket: 'A-1', payload: {} };

type Listener = (message: { data: string }) => void;

class FakeSocket {
  static readonly opened: FakeSocket[] = [];
  private readonly listeners = new Map<string, Listener>();

  constructor() {
    FakeSocket.opened.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  send(event: object): void {
    this.listeners.get('message')?.({ data: JSON.stringify({ type: 'event', event }) });
  }

  sayHello(): void {
    this.listeners.get('message')?.({ data: JSON.stringify({ type: 'hello', lastId: 1 }) });
  }
}

function installPage(retries: (() => void)[]): Map<string, FakeElement> {
  installFakeDocument();
  const elements = new Map<string, FakeElement>();
  const getElementById = (id: string): FakeElement => {
    const element = elements.get(id) ?? new FakeElement('DIV');
    elements.set(id, element);
    return element;
  };
  Object.assign(document, { getElementById, body: { classList: { remove: () => undefined } } });
  const globals = { window: { setTimeout: (retry: () => void) => retries.push(retry), setInterval: () => 0 }, location: { protocol: 'http:', host: 'bullpen.test' }, WebSocket: FakeSocket };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return elements;
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('BULLPEN-666: the catch-up error goes away once a later catch-up succeeds, and a history error stays until history loads', async (t) => {
  const retries: (() => void)[] = [];
  const elements = installPage(retries);
  let online = false;
  const catchUps: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path.includes('after=')) {
      if (!online) throw new Error('offline');
      catchUps.push(path);
      return new Response(JSON.stringify({ events: [], lastId: 1 }));
    }
    if (!online && path.includes('/api/events')) throw new Error('offline');
    return new Response(JSON.stringify({ events: [EVENT] }));
  });
  await import('./app.js');
  await settle();
  const banner = elements.get('banner');
  FakeSocket.opened[0]?.sayHello();
  await settle();
  assert.match(banner?.textContent ?? '', /Could not load history/, 'a hello does not clear a failed history load');

  online = true;
  retries.shift()?.();
  await settle();
  assert.equal(banner?.hidden, true, 'the history retry clears its error');

  online = false;
  FakeSocket.opened[0]?.sayHello();
  await settle();
  assert.equal(banner?.hidden, false);
  assert.match(banner?.textContent ?? '', /Could not catch up/);

  FakeSocket.opened[0]?.send({ ...EVENT, id: 3 });
  online = true;
  FakeSocket.opened[0]?.sayHello();
  await settle();
  assert.deepEqual(catchUps, ['/api/events?limit=500&after=1'], 'the later catch-up reads from where the failed one started');
  assert.equal(banner?.hidden, true, 'the error is gone after the later catch-up');
});
