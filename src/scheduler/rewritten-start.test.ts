import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TicketStart } from '../clients/keg-ticket-starts.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { seedDirectiveZero } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createTicketStartGate } from '../ticket-starts.js';
import { ticketFingerprint } from '../triage/approval.js';
import { readyCandidates } from './auto-dispatch.js';

const NOW = new Date('2026-12-28T17:00:00Z');

async function candidateOfRewritten(name: string, workbenchProject: string): Promise<{ status: string; verdict: string | undefined; reason: string | undefined }> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const ticket: WorkbenchTicket = {
    id: 'T-1', projectId: workbenchProject, title: 'rewritten title', description: 'rewritten by someone else', acceptance: 'a',
    status: 'ready', version: 3, labels: [], priority: 2, createdBy: 'human', createdByAuthenticated: true,
    textEditedBy: 'some-other-agent', textEditedByAuthenticated: false,
  };
  const start: TicketStart = { id: 'start-1', ticket: ticket.id, fingerprint: ticketFingerprint(ticket), state: 'approved' };
  const projects: ProjectConfig[] = [{ name, kind: 'docs', workbenchProject, repo: 'r', testCommand: [], deploy: { kind: 'none' } }];
  const workbench = {
    listReady: async () => [ticket], listTasks: async () => [], listProjects: async () => [], getTicket: async () => ticket,
  } as unknown as WorkbenchClient;
  const gate = createTicketStartGate({
    notify: async () => 'sent', db, redactor, workbench, now: () => NOW,
    keg: { request: async () => start, get: async () => start, list: async () => [] },
  });
  await gate.ask(ticket.id, start.fingerprint);
  const status = await gate.status(ticket);
  const [candidate] = await readyCandidates({
    db, redactor, projects, workbench, now: () => NOW, ticketStarts: gate,
    supervisor: { activeRuns: () => [], apiCreditReady: async () => false },
    pacer: { admit: async () => ({ allow: true, band: 'daytime' }) },
    hasKegToken: async () => true, selfTrustedCreators: [], runLimits: { daytime: 1, sprint: 1 }, authCutover: async () => ({}),
    selfStartCheck: async () => 'ordinary',
  });
  return { status, verdict: candidate?.verdict, reason: candidate?.reason };
}

test('BULLPEN-797: an agentconfig ticket rewritten by an untrusted agent does not start as if Kevin tapped', async () => {
  const seen = await candidateOfRewritten('kegclaude', 'agentconfig');
  assert.notEqual(seen.verdict, 'admissible', `rewritten agentconfig ticket is startable: start status ${seen.status}, verdict ${String(seen.verdict)}`);
});

test('BULLPEN-797: the same rewritten ticket in project bullpen does not start', async () => {
  const seen = await candidateOfRewritten('bullpen', 'bullpen');
  assert.notEqual(seen.verdict, 'admissible');
});
