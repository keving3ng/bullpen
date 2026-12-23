import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { recordTicketStart } from '../store/ticket-starts.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { ticketFingerprint } from '../triage/approval.js';
import { SELF_START_GRANTS, SELF_START_WINDOW_ENDS, selfStartWindowAllows, windowAllowsClaim, type SelfStartGrant, type WindowTicket } from './self-start-window.js';

function grantFor(ticket: string): SelfStartGrant {
  const grant = SELF_START_GRANTS.find((entry) => entry.ticket === ticket);
  if (grant === undefined) throw new Error(`${ticket} is not on the window list`);
  return grant;
}

const OPEN = new Date('2026-12-23T12:00:00Z');

function windowTicket(id: string, overrides: Partial<WindowTicket> = {}): WindowTicket {
  const grant = grantFor(id);
  return { id, digest: grant.digest, status: 'unasked', denied: false, openRequest: false, labels: [], labelsUnreadable: undefined, ...overrides };
}

test('BULLPEN-326: a listed ticket with its real labels starts in the window', () => {
  const real: Array<[string, string[]]> = [
    ['BULLPEN-239', ['release-reviewer']],
    ['BULLPEN-252', ['release-finding']],
    ['BULLPEN-267', []],
    ['BULLPEN-271', ['modular-orchestration']],
  ];
  for (const [id, labels] of real) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, windowTicket(id, { labels }), OPEN), true, id);
  }
});

test('BULLPEN-326: the window refuses any ticket not on the list, whatever else holds', () => {
  assert.equal(selfStartWindowAllows(SELF_START_GRANTS, { id: 'BULLPEN-340', digest: grantFor('BULLPEN-239').digest, status: 'unasked', denied: false, openRequest: false, labels: [] }, OPEN), false);
});

test('BULLPEN-326: the window refuses a shipped ticket (263) even with its own digest', () => {
  assert.equal(SELF_START_GRANTS.some((grant) => grant.ticket === 'BULLPEN-263'), false);
});

test('BULLPEN-326: the window refuses on the window end, a denial, an open request, a text change, a sensitive label, a human-held label and unreadable labels', () => {
  const cases: Array<[string, WindowTicket, Date, boolean]> = [
    ['window closed', windowTicket('BULLPEN-239'), SELF_START_WINDOW_ENDS, false],
    ['recorded denial', windowTicket('BULLPEN-239', { denied: true }), OPEN, false],
    ['open request, may hide a denial not yet read', windowTicket('BULLPEN-239', { status: 'waiting' }), OPEN, false],
    ['open request for an earlier text, reverted to the granted text', windowTicket('BULLPEN-239', { openRequest: true }), OPEN, false],
    ['text changed since the grant', windowTicket('BULLPEN-239', { digest: 'changed' }), OPEN, false],
    ['sensitive label added after the grant', windowTicket('BULLPEN-239', { labels: ['secrets'] }), OPEN, false],
    ['human-held label added after the grant', windowTicket('BULLPEN-239', { labels: ['human-only'] }), OPEN, false],
    ['labels unreadable', windowTicket('BULLPEN-239', { labelsUnreadable: true }), OPEN, false],
  ];
  for (const [name, ticket, now, expected] of cases) {
    assert.equal(selfStartWindowAllows(SELF_START_GRANTS, ticket, now), expected, name);
  }
});

test('BULLPEN-326: a claimed window start is refused once the window closes, a denial is recorded, the text changed, or a sensitive or human-held label appears', () => {
  const claim = (fields: { labels?: string[]; labelsUnreadable?: true; digest?: string; openEarlierText?: true }, now: Date, record?: 'denied'): boolean => {
    const db = openDatabase(':memory:');
    if (fields.openEarlierText === true) recordTicketStart(db, { id: 'r-old', ticket: 'BULLPEN-239', fingerprint: 'earlier-text' }, now);
    if (record !== undefined) appendEvent(db, new Redactor(), { actor: 'test', kind: 'ticket_start', ticket: 'BULLPEN-239', payload: { request: 'r1', state: record } });
    return windowAllowsClaim(db, { id: 'BULLPEN-239', digest: fields.digest ?? grantFor('BULLPEN-239').digest, labels: fields.labels ?? [], labelsUnreadable: fields.labelsUnreadable }, now);
  };
  const cases: Array<[string, boolean, boolean]> = [
    ['in the window, granted text, no denial, no label change', true, claim({}, OPEN)],
    ['window closed at claim', false, claim({}, SELF_START_WINDOW_ENDS)],
    ['text changed since the grant', false, claim({ digest: 'changed' }, OPEN)],
    ['sensitive label added after the grant', false, claim({ labels: ['secrets'] }, OPEN)],
    ['human-held label added after the grant', false, claim({ labels: ['human-only'] }, OPEN)],
    ['labels unreadable at claim', false, claim({ labelsUnreadable: true }, OPEN)],
    ['denial recorded', false, claim({}, OPEN, 'denied')],
    ['open request for an earlier text', false, claim({ openEarlierText: true }, OPEN)],
  ];
  for (const [name, expected, actual] of cases) assert.equal(actual, expected, name);
});

const LIVE_TEXT: Array<[string, string, string, string]> = [
  ['BULLPEN-239', "Outage retry: reason match may miss the outage suffix if the blocker reason is capped or redacted", "src/outage-retry.ts retryOne retries only when the Workbench blocker reason contains outageReason(service) verbatim. That text is appended after the full setup error, so if the reason is length-capped or redacted on write, the suffix is lost and the ticket is settled as 'the ticket moved on' and never retried. UNVERIFIED: depends on blockedPatch and Workbench caps.", "Check blockedPatch and Workbench reason limits. Put the outage marker where it survives truncation (or match a stable prefix), and add a test with a long setup error."],
  ['BULLPEN-252', "Release reviewer note on BULLPEN-214: src/prototypes/project.ts: the switch to scripts/manta comes from a no-ticket commit, but\u2026", "Linked to BULLPEN-214: the release reviewer found this in its change when main shipped at f8c0a31982b233a69a3b38dc5c000340bfabad40.\nA minor finding is for agents: fix it, or close this with the reason it does not apply. It is never shown to Kevin.\n\nFinding: src/prototypes/project.ts: the switch to scripts/manta comes from a no-ticket commit, but its comment attributes Kevin's confirmation to BULLPEN-214, which is about Workbench claim timeouts, so the trail is misleading.", "- The finding is fixed in the code, or this ticket is closed with the reason it does not apply.\n- Related: BULLPEN-214."],
  ['BULLPEN-253', "Release reviewer note on BULLPEN-219: src/coordinator/stream.ts: resultTokens lists every key of modelUsage as a model even whe\u2026", "Linked to BULLPEN-219: the release reviewer found this in its change when main shipped at f8c0a31982b233a69a3b38dc5c000340bfabad40.\nA minor finding is for agents: fix it, or close this with the reason it does not apply. It is never shown to Kevin.\n\nFinding: src/coordinator/stream.ts: resultTokens lists every key of modelUsage as a model even when its value is not an object and its tokens were skipped, so the model list can name a model that contributed no counts.", "- The finding is fixed in the code, or this ticket is closed with the reason it does not apply.\n- Related: BULLPEN-219."],
  ['BULLPEN-267', "Show Leon where work waits between implementation and healthy release", "Approved process review #8 (Dec 19). Reuse the BULLPEN-96 scoreboard history in briefings. Separate queued, active, implemented and verified, waiting for release, live and external waits.", "Show stage counts and median implementation and release waits with time windows. Verify five ticket timelines including a retry and a failed release. Count each ticket once per stage, mark missing times unknown and never label a merge live."],
  ['BULLPEN-271', "Map supervisor responsibilities and capture the pre-refactor baseline", "I-M4 \u00b7 Kevin approved incremental modularization. Read the current supervisor, its callers, tests, DOC-D697106CFBDC and active overlapping work. Inventory existing module boundaries and side effects before editing runtime code.", "Save a Workbench document with the baseline commit, a reproducible 100-commit sample, supervisor touch share and cross-module edits. Include conflicts, incident links, elapsed time and token use where measured. Mark gaps unknown. Map each phase to existing behavior tests, trust boundaries, expected interface and rollback. Identify concurrent edits and coordinate before proceeding. No runtime change."],
];

test('BULLPEN-326: each listed ticket\'s live text matches its grant digest, so the window starts only the text Kevin approved', () => {
  for (const [id, title, description, acceptance] of LIVE_TEXT) {
    assert.equal(ticketFingerprint({ title, description, acceptance }), grantFor(id).digest, id);
  }
});
