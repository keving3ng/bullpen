import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { KegClient } from '../clients/keg.js';
import type { CreateTicketInput, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import type { GuardResult } from '../directives.js';
import { createDirective, getTicketDirective, linkTicket, seedDirectiveZero } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import type { StoredEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { leonAllowedTools } from './agent.js';
import { buildLeonTools } from './tools.js';
import type { LeonToolDeps } from './tools.js';
import { CREATE_TICKET_SHAPE, ticketIdempotencyKey } from './tools-tickets.js';

const PROJECTS: ProjectConfig[] = [
  {
    name: 'overpour', workbenchProject: 'pour', repo: 'https://example.invalid/overpour.git', kegService: 'overpour-svc',
    testCommand: ['npm', 'test'], deployCommand: ['npm', 'run', 'deploy'], healthUrl: 'https://example.invalid/',
  },
  {
    name: 'vivisualizer', workbenchProject: 'vivi', repo: 'https://example.invalid/vivi.git', kegService: 'vivisualizer',
    testCommand: ['npm', 'test'], deployCommand: ['npm', 'run', 'deploy'], healthUrl: 'https://example.invalid/',
  },
];
const SECRET = 'super-secret-token-value';
const RUN_SUMMARY: RunSummary = {
  runId: 'run-9', project: 'overpour', ticket: 'POUR-7', directiveId: 0, status: 'running', startedAt: '2026-12-01T00:00:00Z',
};

type DispatchInput = Parameters<LeonToolDeps['supervisor']['dispatch']>[0];

interface Harness {
  deps: LeonToolDeps;
  db: DatabaseSync;
  tools: SdkMcpToolDefinition[];
  created: CreateTicketInput[];
  dispatched: DispatchInput[];
  sent: string[];
  setGuard(result: GuardResult & { runId?: string }): void;
  setTicketStatus(status: string): void;
}

function ticket(overrides: Partial<WorkbenchTicket>): WorkbenchTicket {
  return {
    id: 'T-1', projectId: 'pour', title: 't', description: '', acceptance: '', status: 'ready', version: 1, labels: [], ...overrides,
  };
}

function notUsed(): never {
  throw new Error('not used in this test');
}

function harness(): Harness {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  redactor.register(SECRET);
  const created: CreateTicketInput[] = [];
  const dispatched: DispatchInput[] = [];
  const sent: string[] = [];
  let guard: GuardResult & { runId?: string } = { ok: true, directiveId: 0, runId: 'run-1' };
  let ticketStatus = 'ready';
  const workbench: WorkbenchClient = {
    listReady: async (projectId) => [ticket({ id: 'R-1', projectId, labels: ['directive:0'] })],
    getTicket: async (id) => ticket({ id, status: ticketStatus }),
    createTicket: async (input) => {
      created.push(input);
      return ticket({ id: 'NEW-1', projectId: input.projectId, title: input.title, labels: input.labels, status: input.status });
    },
    updateTicket: async () => {
      throw new Error(`ticket is claimed (${SECRET})`);
    },
    claim: notUsed,
    heartbeat: notUsed,
    release: notUsed,
    comment: notUsed,
  };
  const keg: KegClient = { serviceStatus: async (service) => ({ service, healthy: true, detail: {} }) };
  const deps: LeonToolDeps = {
    db,
    redactor,
    projects: PROJECTS,
    workbench,
    keg,
    supervisor: {
      dispatch: async (input) => {
        dispatched.push(input);
        return guard;
      },
      stop: async () => undefined,
      message: async () => undefined,
      activeRuns: () => [RUN_SUMMARY],
    },
    sendTelegram: async (text) => {
      sent.push(text);
    },
  };
  return {
    deps, db, tools: buildLeonTools(deps), created, dispatched, sent,
    setGuard: (result) => {
      guard = result;
    },
    setTicketStatus: (status) => {
      ticketStatus = status;
    },
  };
}

function findTool(tools: SdkMcpToolDefinition[], name: string): SdkMcpToolDefinition {
  const found = tools.find((definition) => definition.name === name);
  if (found === undefined) throw new Error(`tool ${name} missing`);
  return found;
}

async function call(h: Harness, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await findTool(h.tools, name).handler(args, {});
  const first = result.content[0];
  const text = first !== undefined && first.type === 'text' ? first.text : '';
  return { text, isError: result.isError === true };
}

function events(db: DatabaseSync): StoredEvent[] {
  return listEvents(db, 0, 100);
}

test('tool list names match exactly', () => {
  const names = harness().tools.map((definition) => definition.name);
  assert.deepEqual(names, [
    'create_ticket', 'update_ticket', 'list_queue',
    'dispatch', 'message_coordinator', 'stop_coordinator', 'list_runs',
    'create_directive', 'list_directives',
    'service_status', 'ask_kevin',
  ]);
});

test('create_ticket without directive_id rejected by schema', async () => {
  const input = { project: 'overpour', title: 'Add CSV export', description: 'd', acceptance: 'a' };
  assert.equal(z.object(CREATE_TICKET_SHAPE).safeParse(input).success, false);
  assert.equal(z.object(CREATE_TICKET_SHAPE).safeParse({ ...input, directive_id: 0 }).success, true);
  const h = harness();
  const result = await call(h, 'create_ticket', input);
  assert.equal(result.isError, true);
  assert.equal(h.created.length, 0);
});

test('create_ticket labels the directive, maps the project, links the ticket', async () => {
  const h = harness();
  const directive = createDirective(h.db, 'direct', 'Add CSV export to overpour');
  const args = { project: 'overpour', title: 'CSV export', description: 'd', acceptance: 'a', directive_id: directive.id };
  const result = await call(h, 'create_ticket', args);
  assert.equal(result.isError, false, result.text);
  const input = h.created[0];
  assert.ok(input);
  assert.equal(input.projectId, 'pour');
  assert.deepEqual(input.labels, [`directive:${directive.id}`]);
  assert.equal(input.status, 'ready');
  assert.equal(input.idempotencyKey, ticketIdempotencyKey('overpour', 'CSV export', directive.id));
  assert.match(input.idempotencyKey, /^leon-[0-9a-f]{64}$/);
  assert.equal(getTicketDirective(h.db, 'NEW-1'), directive.id);
});

test('create_ticket refuses an unknown or inactive directive and an unknown project', async () => {
  const h = harness();
  const base = { title: 'x', description: 'd', acceptance: 'a' };
  const missing = await call(h, 'create_ticket', { ...base, project: 'overpour', directive_id: 99 });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /directive 99 does not exist/);
  const inactive = createDirective(h.db, 'direct', 'old');
  h.db.prepare('UPDATE directives SET active = 0 WHERE id = ?').run(inactive.id);
  const stale = await call(h, 'create_ticket', { ...base, project: 'overpour', directive_id: inactive.id });
  assert.match(stale.text, /not active/);
  const unknown = await call(h, 'create_ticket', { ...base, project: 'kwant', directive_id: 0 });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /known projects: overpour, vivisualizer/);
  assert.equal(h.created.length, 0);
});

test('dispatch tool calls supervisor and returns guard reason on refusal', async () => {
  const h = harness();
  const ok = await call(h, 'dispatch', { project: 'overpour', ticket: 'T-1', directive_id: 0 });
  assert.match(ok.text, /run-1/);
  assert.deepEqual(h.dispatched[0], { project: 'overpour', ticket: 'T-1', directiveId: 0 });
  h.setGuard({ ok: false, reason: 'repo_busy' });
  const refused = await call(h, 'dispatch', { project: 'overpour', ticket: 'T-2', directive_id: 0 });
  assert.equal(refused.isError, false);
  assert.equal(refused.text, 'refused: repo_busy');
});

test('dispatch resolves the directive from the link, else #0 for Ready, else none', async () => {
  const h = harness();
  const directive = createDirective(h.db, 'direct', 'linked');
  linkTicket(h.db, 'L-1', directive.id);
  await call(h, 'dispatch', { project: 'vivisualizer', ticket: 'L-1' });
  await call(h, 'dispatch', { project: 'vivisualizer', ticket: 'R-1' });
  h.setTicketStatus('backlog');
  await call(h, 'dispatch', { project: 'vivisualizer', ticket: 'B-1' });
  assert.deepEqual(h.dispatched.map((input) => input.directiveId), [directive.id, 0, undefined]);
  assert.equal(h.dispatched[0]?.project, 'vivisualizer');
});

test('tool errors are returned redacted, never thrown, and logged', async () => {
  const h = harness();
  const result = await call(h, 'update_ticket', { id: 'T-1', version: 3, status: 'cancelled' });
  assert.equal(result.isError, true);
  assert.ok(result.text.startsWith('error: '));
  assert.ok(!result.text.includes(SECRET));
  const logged = events(h.db);
  assert.deepEqual(logged.map((event) => event.kind), ['tool_use', 'error']);
  assert.deepEqual(logged[0]?.payload, { name: 'update_ticket' });
  assert.equal(logged[1]?.actor, 'leon');
  assert.ok(!JSON.stringify(logged).includes(SECRET));
});

test('list_queue and service_status map project names to Workbench and Keg ids', async () => {
  const h = harness();
  const queue = await call(h, 'list_queue', { project: 'overpour' });
  assert.deepEqual(JSON.parse(queue.text), [{ id: 'R-1', title: 't', version: 1, labels: ['directive:0'] }]);
  const status = await call(h, 'service_status', { project: 'overpour' });
  assert.equal(JSON.parse(status.text).service, 'overpour-svc');
});

test('ask_kevin sends via Telegram and records an ask event', async () => {
  const h = harness();
  const result = await call(h, 'ask_kevin', { question: 'Page load or price sync?' });
  assert.equal(result.text, 'asked');
  assert.deepEqual(h.sent, ['Page load or price sync?']);
  const ask = events(h.db).find((event) => event.kind === 'ask');
  assert.deepEqual(ask?.payload, { question: 'Page load or price sync?' });
});

test('directive tools create and list directives', async () => {
  const h = harness();
  const created = await call(h, 'create_directive', { kind: 'standing', text: 'Keep deps patched' });
  assert.equal(JSON.parse(created.text).kind, 'standing');
  const listed = await call(h, 'list_directives', {});
  assert.deepEqual(JSON.parse(listed.text).map((d: { id: number }) => d.id), [0, 1]);
});

test('list_runs returns the active runs compactly', async () => {
  const h = harness();
  const result = await call(h, 'list_runs', {});
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(JSON.parse(result.text), [RUN_SUMMARY]);
  assert.deepEqual(events(h.db)[0]?.payload, { name: 'list_runs' });
  assert.ok(leonAllowedTools(h.tools).includes('mcp__bullpen__list_runs'));
});
