import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from './db.js';
import { noteOwnVersion, ownVersion, recordingOwnVersions } from './ticket-versions.js';

const NOW = new Date();

function ticketAt(version: number): WorkbenchTicket {
  return { id: 'POUR-1', projectId: 'pour', title: 't', description: '', acceptance: '', status: 'ready', version, labels: [], priority: 2, createdBy: 'human' };
}

/** A Workbench where every write bumps the version by one; `failReads` makes getTicket throw. */
function fakeWorkbench(): { client: WorkbenchClient; bump: () => void; failReads: boolean } {
  let version = 1;
  const state = { failReads: false, bump: () => { version += 1; }, client: undefined as unknown as WorkbenchClient };
  const unused = async (): Promise<never> => { throw new Error('not used'); };
  state.client = {
    listReady: unused, listProjects: unused, listTasks: unused, getTicketState: unused, listComments: unused, createDocument: unused, submitDocument: unused,
    getTicket: async () => { if (state.failReads) throw new Error('unreachable'); return ticketAt(version); },
    createTicket: async () => ticketAt(version),
    updateTicket: async () => { version += 1; return ticketAt(version); },
    claim: async () => { version += 1; return { claimToken: 'c', ticket: ticketAt(version) }; },
    heartbeat: async () => { version += 1; },
    release: async () => { version += 1; },
    comment: async () => { version += 1; },
  };
  return state;
}

test('noteOwnVersion keeps the highest version, whatever the id case', () => {
  const db = openDatabase(':memory:');
  assert.equal(ownVersion(db, 'POUR-1'), undefined);
  noteOwnVersion(db, 'pour-1', 7, NOW);
  noteOwnVersion(db, 'POUR-1', 5, NOW);
  assert.equal(ownVersion(db, 'POUR-1'), 7);
});

test('claims, updates, releases and comments note the version they leave; reads and heartbeats do not', async () => {
  const db = openDatabase(':memory:');
  const fake = fakeWorkbench();
  const wb = recordingOwnVersions(fake.client, db, () => NOW);
  await wb.getTicket('POUR-1');
  assert.equal(ownVersion(db, 'POUR-1'), undefined);
  await wb.claim('POUR-1', 60);
  assert.equal(ownVersion(db, 'POUR-1'), 2);
  await wb.heartbeat('POUR-1', 'c');
  assert.equal(ownVersion(db, 'POUR-1'), 2);
  await wb.updateTicket('POUR-1', 3, { status: 'blocked' }, 'c');
  assert.equal(ownVersion(db, 'POUR-1'), 4);
  await wb.release('POUR-1', 'c', 'why');
  assert.equal(ownVersion(db, 'POUR-1'), 5);
  await wb.comment('POUR-1', 'note');
  assert.equal(ownVersion(db, 'POUR-1'), 6);
  // Someone else edits: the version moves past Bullpen's own.
  fake.bump();
  assert.equal(ownVersion(db, 'POUR-1'), 6);
});

test('a failed read after a release notes nothing and never fails the release', async () => {
  const db = openDatabase(':memory:');
  const fake = fakeWorkbench();
  const wb = recordingOwnVersions(fake.client, db, () => NOW);
  fake.failReads = true;
  await wb.release('POUR-1', 'c', 'why');
  assert.equal(ownVersion(db, 'POUR-1'), undefined);
});
