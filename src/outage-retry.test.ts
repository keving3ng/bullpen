import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from './store/db.js';
import { KEVIN_ACTION } from './kevin-hold.js';
import { Redactor } from './store/redact.js';
import type { TicketState, WorkbenchClient } from './clients/workbench.js';
import { applyDecisionToWorkbench } from './coordinator/finalize.js';
import { placeHold } from './holds.js';
import { OUTAGE_RETRY_BACKOFF_MS, outageOf, outageReason, outageRetryRefusal, recordOutageFailure, retryOutageFailures } from './outage-retry.js';

const OUTAGE_NOW = new Date('2026-12-18T15:00:00Z');
const FAILED_AT = new Date(OUTAGE_NOW.getTime() - OUTAGE_RETRY_BACKOFF_MS);

test('BULLPEN-193: only a GitHub network or 5xx failure, or the vault being down, counts as an outage', () => {
  for (const [message, expected] of [
    ['secret github-token: vault_unavailable', 'vault'], ['unable to access https://github.com/x.git: Could not resolve host: github.com', 'GitHub'],
    ['unable to access https://github.com/x.git: The requested URL returned error: 503', 'GitHub'], ['secret github-token: vault_secret_missing', undefined],
    ['secret github-token: vault_auth_failed', undefined], ['Invalid username or token. Authentication failed for https://github.com/x.git', undefined],
    ['npm ci failed: ETIMEDOUT registry.npmjs.org', undefined],
  ] as const) assert.equal(outageOf(message), expected, message);
});

test('BULLPEN-193: a blocked ticket in a protected project is never moved back to Ready by the outage retry', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const states = new Map<string, TicketState>();
  const updates: [string, Record<string, unknown>][] = [];
  const ticket = 'BENCH-7';
  states.set(ticket, {
    ticket: { id: ticket, projectId: 'bench', status: 'blocked', labels: [], version: 3 } as unknown as TicketState['ticket'],
    blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator. ${outageReason('GitHub')}`, resolutionOwner: 'user' },
    rawBlocker: { resolution: { owner: 'user' } },
  });
  recordOutageFailure(db, redactor, { project: 'bench', ticket, runId: 'run-1', service: 'GitHub', failedAt: FAILED_AT });
  const deps = {
    db, redactor, now: () => OUTAGE_NOW, healthy: async () => true, isProtectedTicket: (ticket: TicketState['ticket']) => ticket.projectId === 'bench',
    workbench: {
      getTicketState: async (id: string) => states.get(id) ?? assert.fail(id),
      updateTicket: async (id: string, _version: number, patch: Record<string, unknown>) => {
        updates.push([id, patch]);
        return (states.get(id) ?? assert.fail(id)).ticket;
      },
    },
  };
  assert.deepEqual(await retryOutageFailures(deps), [], 'a protected project ticket stays blocked');
  assert.deepEqual(updates, [], 'no update is written');
});

test('BULLPEN-282: a held ticket (a Workbench hold label or a /hold) is never moved back to Ready by the outage retry', async () => {
  const cases: Array<[string, string[], boolean]> = [['hold label', [' On-Hold '], false], ['Kevin\'s /hold', [], true]];
  for (const [label, labels, heldInBullpen] of cases) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const updates: string[] = [];
    const ticket = 'POUR-7';
    const state: TicketState = {
      ticket: { id: ticket, projectId: 'pour', status: 'blocked', labels, version: 3 } as unknown as TicketState['ticket'],
      blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator. ${outageReason('GitHub')}`, resolutionOwner: 'user' },
      rawBlocker: { resolution: { owner: 'user' } },
    };
    recordOutageFailure(db, redactor, { project: 'overpour', ticket, runId: 'run-1', service: 'GitHub', failedAt: FAILED_AT });
    if (heldInBullpen) placeHold(db, redactor, { ticket, reason: 'not now', actor: 'kevin', until: undefined, now: FAILED_AT });
    const deps = {
      db, redactor, now: () => OUTAGE_NOW, healthy: async () => true, isProtectedTicket: () => false,
      workbench: {
        getTicketState: async () => state,
        updateTicket: async (id: string) => { updates.push(id); return state.ticket; },
      },
    };
    assert.deepEqual(await retryOutageFailures(deps), [], label);
    assert.deepEqual(updates, [], `${label}: no update is written`);
  }
});

test('BULLPEN-193: a run that failed only because GitHub was down is retried once the health check passes, with no question, at most twice; a security ticket never; BULLPEN-258: each retry waits out a doubling backoff', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const states = new Map<string, TicketState>();
  const updates: [string, Record<string, unknown>][] = [];
  let clock = OUTAGE_NOW;
  const fail = (ticket: string, runId: string, labels: string[] = []): void => {
    states.set(ticket, {
      ticket: { id: ticket, status: 'blocked', labels, version: 3 } as unknown as TicketState['ticket'],
      blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator: Could not resolve host: github.com. ${outageReason('GitHub')}`, resolutionOwner: 'user' },
      rawBlocker: { resolution: { owner: 'user' } },
    });
    recordOutageFailure(db, redactor, { project: 'bullpen', ticket, runId, service: 'GitHub', failedAt: clock });
  };
  let up = false;
  const deps = {
    db, redactor, now: () => clock, healthy: async () => up, isProtectedTicket: () => false,
    workbench: {
      getTicketState: async (id: string) => states.get(id) ?? assert.fail(id),
      updateTicket: async (id: string, _version: number, patch: Record<string, unknown>) => {
        updates.push([id, patch]);
        return (states.get(id) ?? assert.fail(id)).ticket;
      },
    },
  };
  fail('BULLPEN-1', 'run-1');
  fail('BULLPEN-2', 'run-9', ['security']);
  assert.match(outageRetryRefusal(db, 'bullpen-1', OUTAGE_NOW) ?? '', /^not sent: BULLPEN-1 failed only because GitHub was down/, 'no Retry? question');
  assert.deepEqual(await retryOutageFailures(deps), [], 'GitHub still down: nothing moves');
  up = true;
  const rounds: string[][] = [];
  for (const waitMs of [0, OUTAGE_RETRY_BACKOFF_MS, OUTAGE_RETRY_BACKOFF_MS, OUTAGE_RETRY_BACKOFF_MS, 4 * OUTAGE_RETRY_BACKOFF_MS]) {
    clock = new Date(clock.getTime() + waitMs);
    rounds.push(await retryOutageFailures(deps));
    if (rounds.at(-1)?.length === 1) fail('BULLPEN-1', `run-${rounds.length + 1}`);
  }
  assert.deepEqual(rounds, [[], ['BULLPEN-1'], [], ['BULLPEN-1'], []], 'each retry waits out its backoff (doubled for the second); after two, left blocked');
  const readied = ['BULLPEN-1', { status: 'ready', blocker: null, off_kevin_list: { withdrawn: 'The run failed only because GitHub was down, and it answers again.' } }];
  assert.deepEqual(updates, [readied, readied], 'the security ticket is never moved');
  assert.equal(outageRetryRefusal(db, 'BULLPEN-1', OUTAGE_NOW), undefined, 'after two retries Kevin may be asked');
});

test('BULLPEN-711: an outage retry that lifts a wait on Kevin says why, and one that names a step for him stays with him', async () => {
  const lifted = { withdrawn: 'The run failed only because GitHub was down, and it answers again.' };
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>[], { kevinHeld?: true }?]> = [
    ['his, no step named', { owner: 'user', user_action: '' }, [{ status: 'ready', blocker: null, off_kevin_list: lifted }]],
    ['his, with a step', { owner: 'user', user_action: '1. Renew the key' }, []],
    ['an agent\'s', { owner: 'agent' }, [{ status: 'ready', blocker: null }]],
    ['his, kept under the agent\'s name', { owner: 'agent', action: KEVIN_ACTION }, []],
    ['held by him', { owner: 'agent' }, [], { kevinHeld: true }],
  ];
  for (const [label, resolution, expected, held] of cases) {
    const db = openDatabase(':memory:');
    const redactor = new Redactor();
    const updates: Record<string, unknown>[] = [];
    const reason = `Bullpen could not start the coordinator. ${outageReason('GitHub')}`;
    const state: TicketState = {
      ticket: { id: 'POUR-7', projectId: 'pour', status: 'blocked', labels: [], version: 3, ...held } as unknown as TicketState['ticket'],
      blocker: { cause: 'access_environment', reason, resolutionOwner: String(resolution['owner']), resolutionAction: String(resolution['action'] ?? '') },
      rawBlocker: { cause: 'access_environment', reason, resolution },
    };
    recordOutageFailure(db, redactor, { project: 'overpour', ticket: 'POUR-7', runId: 'run-1', service: 'GitHub', failedAt: FAILED_AT });
    await retryOutageFailures({
      db, redactor, now: () => OUTAGE_NOW, healthy: async () => true, isProtectedTicket: () => false,
      workbench: { getTicketState: async () => state, updateTicket: async (_id, _version, patch) => { updates.push(patch); return state.ticket; } },
    });
    assert.deepEqual(updates, expected, label);
  }
});

test('BULLPEN-238: a health check that throws counts as down and never stops the other services\' retries', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const states = new Map<string, TicketState>();
  const updates: string[] = [];
  for (const [ticket, service] of [['BULLPEN-5', 'vault'], ['BULLPEN-6', 'GitHub']] as const) {
    states.set(ticket, {
      ticket: { id: ticket, projectId: 'bullpen', status: 'blocked', labels: [], version: 1 } as unknown as TicketState['ticket'],
      blocker: { cause: 'access_environment', reason: `Bullpen could not start the coordinator. ${outageReason(service === 'vault' ? 'vault' : 'GitHub')}`, resolutionOwner: 'user' },
      rawBlocker: { resolution: { owner: 'user' } },
    });
    recordOutageFailure(db, redactor, { project: 'bullpen', ticket, runId: `run-${ticket}`, service: service === 'vault' ? 'vault' : 'GitHub', failedAt: FAILED_AT });
  }
  const deps = {
    db, redactor, now: () => OUTAGE_NOW, isProtectedTicket: () => false,
    healthy: async (service: 'vault' | 'GitHub') => {
      if (service === 'vault') throw new TypeError('Invalid URL: baoAddr is unset');
      return true;
    },
    workbench: {
      getTicketState: async (id: string) => states.get(id) ?? assert.fail(id),
      updateTicket: async (id: string, _version: number, _patch: Record<string, unknown>) => {
        updates.push(id);
        return (states.get(id) ?? assert.fail(id)).ticket;
      },
    },
  };
  assert.deepEqual(await retryOutageFailures(deps), ['BULLPEN-6'], 'the GitHub ticket still moves back to Ready');
  assert.deepEqual(updates, ['BULLPEN-6'], 'the vault ticket stays blocked while its health check throws');
});

test('BULLPEN-239: a long setup error whose blocker reason Workbench caps or redacts still leaves the ticket retried', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register('ghp_secretvalue123');
  const message = `git clone with ghp_secretvalue123: Could not resolve host: github.com\n${'remote: progress line\n'.repeat(400)}`;
  const written: Record<string, unknown>[] = [];
  const wb = { getTicket: async () => ({ version: 2 }), updateTicket: async (_id: string, _v: number, patch: Record<string, unknown>) => written.push(patch) } as unknown as WorkbenchClient;
  await applyDecisionToWorkbench({ wb, ticketId: 'BULLPEN-8', claimToken: 'claim', redact: (text) => redactor.redact(text), retryDelayMs: 0 }, { kind: 'setup_failed', message: redactor.redact(message), outage: outageOf(message) });
  const blocker = written[0]?.['blocker'] as { cause: string; reason: string };
  assert.ok(blocker.reason.length > 4000 && !blocker.reason.includes('ghp_secretvalue123'), 'a long, redacted reason');
  for (const cap of [200, 1000, 4000]) {
    const state = { ticket: { id: 'BULLPEN-8', status: 'blocked', labels: [], version: 3 } as unknown as TicketState['ticket'], blocker: { ...blocker, reason: blocker.reason.slice(0, cap), resolutionOwner: 'user' }, rawBlocker: { resolution: { owner: 'user' } } };
    db.exec('DELETE FROM events');
    recordOutageFailure(db, redactor, { project: 'bullpen', ticket: 'BULLPEN-8', runId: `run-${cap}`, service: 'GitHub', failedAt: OUTAGE_NOW });
    const workbench = { getTicketState: async () => state, updateTicket: async () => state.ticket };
    assert.deepEqual(await retryOutageFailures({ db, redactor, now: () => new Date(OUTAGE_NOW.getTime() + OUTAGE_RETRY_BACKOFF_MS), healthy: async () => true, isProtectedTicket: () => false, workbench }), ['BULLPEN-8'], `reason cut to ${cap}`);
  }
});
