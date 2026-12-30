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

async function candidateOf(name: string, workbenchProject: string, fields: Partial<WorkbenchTicket> = {}, decidedBy?: string): Promise<{ status: string; verdict: string | undefined; reason: string | undefined }> {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const ticket: WorkbenchTicket = {
    id: 'T-1', projectId: workbenchProject, title: 'rewritten title', description: 'rewritten by someone else', acceptance: 'a',
    status: 'ready', version: 3, labels: [], priority: 2, createdBy: 'human', createdByAuthenticated: true,
    textEditedBy: 'some-other-agent', textEditedByAuthenticated: false, ...fields,
  };
  const start: TicketStart = { id: 'start-1', ticket: ticket.id, fingerprint: ticketFingerprint(ticket), state: 'approved', ...(decidedBy === undefined ? {} : { decidedBy }) };
  const projects: ProjectConfig[] = [{ name, kind: 'docs', workbenchProject, repo: 'r', testCommand: [], deploy: { kind: 'none' } }];
  const workbench = {
    listReady: async () => [ticket], listTasks: async () => [], listProjects: async () => [], getTicket: async () => ticket,
  } as unknown as WorkbenchClient;
  const gate = createTicketStartGate({
    notify: async () => 'sent', db, redactor, workbench, now: () => NOW,
    keg: { request: async () => start, get: async () => start, list: async () => ({ items: [] }) },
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

const UNTOUCHED = { textEditedBy: 'human', textEditedByAuthenticated: true };

const CASES = [
  { name: 'agentconfig rewritten by another agent does not start', project: ['kegclaude', 'agentconfig'], fields: {}, decidedBy: undefined, starts: false },
  { name: 'agentconfig rewritten and approved by the Keg rule does not start', project: ['kegclaude', 'agentconfig'], fields: {}, decidedBy: 'auto', starts: false },
  { name: 'bullpen rewritten by another agent does not start', project: ['bullpen', 'bullpen'], fields: {}, decidedBy: undefined, starts: false },
  { name: 'infra rewritten by another agent does not start', project: ['infra', 'infra'], fields: {}, decidedBy: undefined, starts: false },
  { name: 'agentconfig rewritten and tapped by Kevin starts', project: ['kegclaude', 'agentconfig'], fields: {}, decidedBy: 'kevin:keg-stamper', starts: true },
  { name: 'agentconfig nobody rewrote starts', project: ['kegclaude', 'agentconfig'], fields: UNTOUCHED, decidedBy: undefined, starts: true },
  { name: 'agentconfig the Keg rule can never approve starts', project: ['kegclaude', 'agentconfig'], fields: { createdBy: 'bullpen-triage' }, decidedBy: undefined, starts: true, startStatusOnly: true },
] as const;

for (const { name, project, fields, decidedBy, starts, ...rest } of CASES) {
  test(`BULLPEN-797: ${name}`, async () => {
    const seen = await candidateOf(project[0], project[1], fields, decidedBy);
    assert.equal('startStatusOnly' in rest ? seen.status === 'approved' : seen.verdict === 'admissible', starts, `start status ${seen.status}, verdict ${String(seen.verdict)}, ${String(seen.reason)}`);
  });
}
