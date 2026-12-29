import { WorkbenchError } from '../clients/workbench.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClaudeRunner } from '../selfdeploy/reviewer.js';
import { returnedReview } from './returned-review.js';
import type { ReturnedReviewInput } from './returned-review.js';

const TICKET = { id: 'BULLPEN-1', title: 'Add a thing', acceptance: 'The thing works.' } as NonNullable<ReturnedReviewInput['ticket']>;
const BLOCKER = { severity: 'critical', kind: 'security', title: 'leaks a token', file: 'a.ts', line: 1, reproduce: '', expected: '', status: 'unverified', blocking: false };

function answering(body: object, prompts: string[] = []): () => Promise<ClaudeRunner> {
  return async () => async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify({ result: JSON.stringify(body) });
  };
}

test('BULLPEN-688: only a clean pass lets a returned change through', async () => {
  const cases: Array<[string, Partial<ReturnedReviewInput>, RegExp | undefined]> = [
    ['pass', { runner: answering({ findings: [] }) }, undefined],
    ['block', { runner: answering({ findings: [BLOCKER] }) }, /leaks a token/],
    ['needs Kevin', { runner: answering({ findings: [], needs_kevin: 'it removes a safeguard' }) }, /removes a safeguard/],
    ['loosens a rule', { runner: answering({ findings: [], loosens: 'Anyone may now ship.' }) }, /Anyone may now ship/],
    ['unreadable loosening', { runner: answering({ findings: [], loosens: true }) }, /could not be read/],
    ['unreadable answer', { runner: async () => async () => 'nonsense' }, /did not run/],
    ['reviewer fails', { runner: async () => async () => Promise.reject(new Error('down')) }, /did not run/],
    ['no credential', { runner: async () => Promise.reject(new Error('no token')) }, /could not start/],
    ['no ticket', { ticket: undefined }, /no ticket/],
  ];
  for (const [name, overrides, refusal] of cases) {
    const review = returnedReview({ project: 'workbench', ticketId: 'BULLPEN-1', ticket: TICKET, recordedTicket: async () => TICKET, runner: answering({ findings: [] }), noted: () => undefined, ...overrides });
    const said = await review({ diff: 'diff --git a/a.ts b/a.ts\n+x\n', commits: 'abc BULLPEN-1: x' });
    if (refusal === undefined) assert.equal(said, undefined, name);
    else assert.match(said ?? '', refusal, name);
  }
});

test('BULLPEN-688: the reviewer is told where the change came from and what it was asked to do', async () => {
  const prompts: string[] = [];
  const review = returnedReview({ project: 'workbench', ticketId: 'BULLPEN-1', ticket: TICKET, recordedTicket: async () => TICKET, runner: answering({ findings: [] }, prompts), noted: () => undefined });
  await review({ diff: 'diff --git a/a.ts b/a.ts\n+x\n', commits: '' });
  assert.match(prompts[0] ?? '', /workbench repository[\s\S]*trusted less[\s\S]*The thing works\./);
});

test('BULLPEN-652: a returned change is reviewed against Kevin\'s recorded decisions, and untrusted ticket text is marked', async () => {
  const prompts: string[] = [];
  const byAgent = { ...TICKET, createdBy: 'tess', createdByAuthenticated: true, textEditedBy: 'tess', textEditedByAuthenticated: true } as NonNullable<ReturnedReviewInput['ticket']>;
  const cases: Array<[string, ReturnedReviewInput['recordedTicket'], RegExp]> = [
    ['recorded', async () => ({ ...byAgent, decisions: [{ what: 'Drop it?', outcome: 'yes' }] }), /<kevin-decisions>\n- BULLPEN-1: a decision is recorded on this ticket, but its question is withheld[^\n]*approves nothing and may be a refusal[^\n]*\n<\/kevin-decisions>/],
    ['trusted text', async () => ({ ...TICKET, createdBy: 'human', createdByAuthenticated: true, textEditedBy: 'human', textEditedByAuthenticated: true, decisions: [{ what: 'Drop it?', outcome: 'yes' }] }) as NonNullable<ReturnedReviewInput['ticket']>, /<kevin-decisions>\n- BULLPEN-1: Kevin was asked "Drop it\?" and answered "yes"\n<\/kevin-decisions>/],
    ['unreadable', async () => Promise.reject(new WorkbenchError('down', 503)), /<kevin-decisions>\n- BULLPEN-1: some or all of Kevin's decisions could not be read/],
  ];
  for (const [name, recordedTicket, shown] of cases) {
    const review = returnedReview({ project: 'workbench', ticketId: 'BULLPEN-1', ticket: byAgent, recordedTicket, runner: answering({ findings: [] }, prompts), noted: () => undefined });
    await review({ diff: 'diff --git a/a.ts b/a.ts\n+x\n', commits: '' });
    assert.match(prompts.at(-1) ?? '', shown, name);
    assert.match(prompts.at(-1) ?? '', /last edited by someone not trusted/, name);
  }
});
