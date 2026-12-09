import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { savePrototype } from '../store/prototypes.js';
import { listUnstaffedReady } from './unstaffed.js';

const NOW = new Date('2026-12-09T12:00:00Z');

test('BULLPEN-93: only Ready work in projects with no configured project or active prototype is listed; an unreadable project is skipped', async () => {
  const db = openDatabase(':memory:');
  savePrototype(db, { name: 'gut-check', workbenchProject: 'gutcheck', state: 'active' }, NOW);
  savePrototype(db, { name: 'old-one', workbenchProject: 'oldone', state: 'dropped' }, NOW);
  const ready: Record<string, number> = { pour: 2, gutcheck: 1, oldone: 3, infra: 13, empty: 0 };
  const workbench: Pick<WorkbenchClient, 'listProjects' | 'listReady'> = {
    listProjects: async () => ['pour', 'gutcheck', 'oldone', 'infra', 'empty', 'broken'].map((id) => ({ id, name: `${id}-name` })),
    listReady: async (projectId) => {
      const count = ready[projectId];
      if (count === undefined) throw new Error(`cannot read ${projectId}`);
      return Array.from({ length: count }, () => ({}) as WorkbenchTicket);
    },
  };
  const listed = await listUnstaffedReady(workbench, db, [{ workbenchProject: 'pour' }]);
  assert.deepEqual(listed, [{ name: 'oldone-name', count: 3 }, { name: 'infra-name', count: 13 }]);
});
