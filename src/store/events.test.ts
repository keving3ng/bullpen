import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './db.js';
import { appendEvent, listEvents } from './events.js';
import { Redactor } from './redact.js';

function withDb(run: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-events-'));
  try {
    run(join(dir, 'bullpen.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('appendEvent returns increasing ids and listEvents(after) pages', () => {
  withDb((dbPath) => {
    const db = openDatabase(dbPath);
    const redactor = new Redactor();
    const ids = [1, 2, 3].map((n) =>
      appendEvent(db, redactor, { actor: 'leon', kind: 'message', project: 'overpour', ticket: 'T-1', directive: 0, payload: { n } }),
    );
    assert.ok(ids[0] !== undefined && ids[1] !== undefined && ids[2] !== undefined);
    assert.ok(ids[0] < ids[1] && ids[1] < ids[2]);
    const firstPage = listEvents(db, 0, 2);
    assert.equal(firstPage.length, 2);
    assert.deepEqual(firstPage[0]?.payload, { n: 1 });
    assert.equal(firstPage[0]?.project, 'overpour');
    assert.equal(firstPage[0]?.directive, 0);
    assert.match(firstPage[0]?.ts ?? '', /^\d{4}-\d{2}-\d{2}T.*Z$/);
    const secondPage = listEvents(db, firstPage[1]?.id ?? 0, 10);
    assert.equal(secondPage.length, 1);
    assert.deepEqual(secondPage[0]?.payload, { n: 3 });
    assert.equal(secondPage[0]?.ticket, 'T-1');
    db.close();
  });
});

test('events without optional fields omit them', () => {
  withDb((dbPath) => {
    const db = openDatabase(dbPath);
    appendEvent(db, new Redactor(), { actor: 'x', kind: 'error', payload: {} });
    const [event] = listEvents(db, 0, 10);
    assert.equal(event?.project, undefined);
    assert.equal(event?.ticket, undefined);
    assert.equal(event?.directive, undefined);
    db.close();
  });
});

test('payload containing a registered secret is stored redacted', () => {
  withDb((dbPath) => {
    const db = openDatabase(dbPath);
    const redactor = new Redactor();
    redactor.register('s3cr3t-value-123');
    appendEvent(db, redactor, { actor: 'leon', kind: 'message', payload: { note: 'token s3cr3t-value-123' } });
    const row = db.prepare('SELECT payload FROM events').get();
    const raw = String(row?.['payload']);
    assert.ok(!raw.includes('s3cr3t'));
    assert.ok(raw.includes('[redacted]'));
    db.close();
  });
});

test('secret with quote, backslash and newline is absent from stored row in raw and escaped form', () => {
  withDb((dbPath) => {
    const db = openDatabase(dbPath);
    const redactor = new Redactor();
    const secret = 'pa"ss\\wor\nd-9999';
    redactor.register(secret);
    appendEvent(db, redactor, { actor: 'leon', kind: 'message', payload: { note: `x ${secret} y` } });
    const raw = String(db.prepare('SELECT payload FROM events').get()?.['payload']);
    assert.ok(!raw.includes(secret));
    assert.ok(!raw.includes(JSON.stringify(secret).slice(1, -1)));
    assert.ok(raw.includes('[redacted]'));
    db.close();
  });
});

test('secret in actor, project or ticket is redacted', () => {
  withDb((dbPath) => {
    const db = openDatabase(dbPath);
    const redactor = new Redactor();
    redactor.register('s3cr3t-value-123');
    appendEvent(db, redactor, {
      actor: 'a-s3cr3t-value-123', kind: 'error', project: 'p-s3cr3t-value-123', ticket: 't-s3cr3t-value-123', payload: {},
    });
    const row = db.prepare('SELECT actor, project, ticket FROM events').get();
    for (const column of ['actor', 'project', 'ticket']) {
      const value = String(row?.[column]);
      assert.ok(!value.includes('s3cr3t'), column);
      assert.ok(value.includes('[redacted]'), column);
    }
    db.close();
  });
});
