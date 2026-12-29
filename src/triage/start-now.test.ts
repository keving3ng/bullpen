import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { openDatabase } from '../store/db.js';
import { seedDirectiveZero } from '../directives.js';
import { Redactor } from '../store/redact.js';
import { startApprovedTicket, startNowCandidates } from './start-now.js';

const PROJECT: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } };
const TICKET: WorkbenchTicket = { id: 'POUR-1', projectId: 'pour', title: 't', description: '', acceptance: '', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human' };
const RUNNING: RunSummary = { runId: 'r1', project: 'overpour', ticket: 'POUR-9', directiveId: 0, status: 'running', server: 'jonas', startedAt: '2026-12-27T00:00:00.000Z' };

async function startNowWithOneRun(ceiling: number): Promise<string> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const workbench = { listReady: async () => [TICKET], listProjects: async () => [], listTasks: async () => [] } as unknown as WorkbenchClient;
  const candidates = startNowCandidates({
    db,
    redactor: new Redactor(),
    projects: [PROJECT],
    workbench,
    supervisor: { activeRuns: () => [RUNNING], apiCreditReady: async () => false },
    pacer: { admit: async () => ({ allow: true, band: 'overnight' }) },
    hasKegToken: async () => true,
    now: () => new Date(),
    selfTrustedCreators: [],
    runLimits: { daytime: ceiling, sprint: ceiling },
    authCutover: async () => ({}),
    ticketStarts: { status: async () => 'approved', ask: async () => undefined, applyAnswers: async () => undefined, deniedOrWaitingAtKeg: async () => false, askForTypedStarts: async () => undefined },
  });
  return startApprovedTicket({ projects: [PROJECT], candidates, supervisor: { dispatch: async () => ({ ok: true, runId: 'r2' }) } as never }, TICKET);
}

test('BULLPEN-379: Start now holds to the configured run ceiling', async () => {
  const cases: Array<[number, RegExp]> = [[1, /^POUR-1 was not started now: overpour is busy/], [2, /^POUR-1 started \(run r2\)\.$/]];
  for (const [ceiling, reply] of cases) assert.match(await startNowWithOneRun(ceiling), reply, `ceiling ${ceiling}`);
});
