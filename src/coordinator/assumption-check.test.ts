import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { assumptionNote, runAssumptionCheck } from './assumption-check.js';
import type { GitRunner } from './worktree.js';

const TICKET: WorkbenchTicket = { id: 'POUR-7', projectId: 'pour', title: 'Show a timer', description: '', acceptance: 'A running timer shows its minutes and seconds.', status: 'ready', priority: 2, labels: [], version: 1, createdBy: 'human' };

function mainNaming(id: string, count: number): GitRunner {
  return async (args) => {
    if (!args.includes('--fixed-strings')) return { code: 0, stdout: '', stderr: '' };
    const asked = Number(args[args.indexOf('-n') + 1]);
    return { code: 0, stdout: Array.from({ length: Math.min(count, asked) }, () => `abc1234\0${id}: step\n\0`).join(''), stderr: '' };
  };
}

test('BULLPEN-775: the note before a run says when more commits mention the ticket than the 20 it read, even when none of those is the ticket\'s own', async () => {
  const noteFor = async (id: string, count: number): Promise<string> =>
    assumptionNote(await runAssumptionCheck({ ticket: TICKET, prefixes: ['POUR'], workbench: { cited: [], openTickets: { value: [] } }, git: mainNaming(id, count), repoDir: '/repo' }));
  const more = /mention POUR-7: only the newest 20 were read, and more exist/;
  assert.match(await noteFor('POUR-7', 20), /already names POUR-7/);
  assert.doesNotMatch(await noteFor('POUR-7', 20), more);
  assert.match(await noteFor('POUR-7', 21), more);
  assert.equal(await noteFor('POUR-77', 20), '');
  assert.match(await noteFor('POUR-77', 21), more);
});
