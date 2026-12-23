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

const SECOND_LIST: Array<[string, string[]]> = [
  ['BULLPEN-292', ['visual']],
  ['BULLPEN-297', ['directive:25']],
  ['BULLPEN-329', ['supervisor', 'model-routing', 'cost']],
  ['BULLPEN-344', ['coordinator', 'reliability']],
  ['BULLPEN-346', ['coordinator', 'reliability']],
];

test('BULLPEN-326: each ticket on the second list (292, 297, 329, 344, 346) starts in the window only at its granted text, with no denial or open request', () => {
  for (const [id, labels] of SECOND_LIST) {
    const cases: Array<[string, WindowTicket, Date, boolean]> = [
      ['granted text', windowTicket(id, { labels }), OPEN, true],
      ['text changed since the grant', windowTicket(id, { labels, digest: 'changed' }), OPEN, false],
      ['recorded denial', windowTicket(id, { labels, denied: true }), OPEN, false],
      ['open request', windowTicket(id, { labels, openRequest: true }), OPEN, false],
      ['window closed', windowTicket(id, { labels }), SELF_START_WINDOW_ENDS, false],
    ];
    for (const [name, ticket, now, expected] of cases) {
      assert.equal(selfStartWindowAllows(SELF_START_GRANTS, ticket, now), expected, `${id}: ${name}`);
    }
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
  ['BULLPEN-292', "Declutter /web page and remove office animation", "Kevin says the Bullpen /web page is too packed to read, and asks to remove the office animation from that page.\n\nWhere things are (from a quick read, not verified in a browser):\n- web/index.html: page layout. Sections in order: topbar, #overview, #scoreboard (Scoreboard, last 4 weeks), main.layout containing #office (Office) and the chat/history panels.\n- web/styles.css: all page styling (166 lines). Spacing, grid and typography for .overview-area, .layout, .office.\n- web/app.ts: page controller. Wires OfficeView (line ~139), feeds it events (line ~282), and renders the scoreboard via web/panels/scoreboard.ts (renderScoreboard).\n- web/panels/scoreboard.ts: scoreboard markup (64 lines).\n- Office animation: web/office/office-view.ts (OfficeView, the text summary plus an opt-in 3D room), web/office/live-office.ts (LiveOffice, three.js 3D room, behind the \"Open the 3D office\" button), web/office/animator.ts (Animator class), web/office/scene.ts, web/office/layout.ts, web/office/palette.ts, web/office/labels.ts, web/office/detail-run.ts, web/office/summary.ts (text summary, may be kept or dropped depending on the decision below).\n- Also check src/office/* only if the server-side office snapshot feeds the page; likely not needed for this change.\n\nOpen questions for the implementer to settle, with a recommendation:\n- Keep the text summary of the office (summary.ts) or drop the whole #office section? Recommend keeping nothing of the animated room; decide whether the static text summary stays. Kevin's ask is only to remove the animation.\n- Readability: reduce information density on the page (fewer panels visible at once, larger type, more whitespace, collapse secondary sections behind a details toggle), without removing data.\n\nAcceptance:\n- The office animation (three.js room, Animator loop, \"Open the 3D office\" button) is no longer loaded or shown on /web, and the page does not start a render loop.\n- The page is readable at a laptop width (about 1280px) and a phone width (about 390px): sections have clear headings, consistent spacing, and no text overlap.\n- Scoreboard, overview and history still show the same data.\n- Existing web tests (web/*.test.ts) still pass; remove or update tests that only covered the removed animation.\n- No change to server (src/) behaviour.", "- The office animation (three.js room, Animator loop, \"Open the 3D office\" button) is no longer loaded or shown on /web, and the page starts no render loop.\n- The page is readable at about 1280px and about 390px wide: clear section headings, consistent spacing, no text overlap (screenshots at both widths in the result).\n- Scoreboard, overview and history show the same data as before.\n- web/*.test.ts pass; tests that only covered the removed animation are removed or updated.\n- No change to server (src/) behaviour."],
  ['BULLPEN-297', "World publisher stopped sending updates to kgeng.dev after Dec 16", "The Output city / World map on kgeng.dev is stuck at 813 changes since Dec 16. The site side was checked under SITE-90 and works: a local replay of the live tiles plus 300 new changes to the site's World update endpoint returned success and added them, and every project name is on the public allowlist. So Bullpen's World publisher is not sending new updates. Find out why from Bullpen's own logs and code (e.g. it stopped or backed off after the earlier 400/500 errors from the site), fix it, and have it send the full history once.", "- Root cause of the publisher not posting since Dec 16 identified and fixed, with a test.\n- After release, the publisher posts the full history once and the site accepts it.\n- kgeng.dev/world shows a change count above 813 and the boardroom by name.\n- A failed post is logged and retried later, not silently stopped for good."],
  ['BULLPEN-329', "Rerun the visual check on the pre-run base when the diff base is missing", "From the independent review of 3416033 (BULLPEN-307). If main moves after the fetch, the pre-run base sha may be missing from the worktree, so git diff fails. The check then counts the run as visual and reruns it on Opus, even with no visual change. This is the safe side, but it costs an Opus rerun. Fetch the base sha before the diff, and only treat it as visual if the fetch itself fails.", "A run whose base sha is missing from the worktree fetches it and checks its real changed files. A test shows a non-visual change is not rerun when the base needs fetching."],
  ['BULLPEN-344', "Cost writes after a failed attempt start can lose the original error", "Follow-up from BULLPEN-337 review, unverified. If the start write fails, the cost writes that follow run under the same database lock and can throw too, which would replace the original start error. Charge and outcome are unaffected as far as the review could tell. Check whether the original error survives, and keep it if not.", "A test forces the start write and a later cost write to fail, and shows the original start error is what the run reports. If it is not, fix it."],
  ['BULLPEN-346', "The stderr write after a failed pipe can still kill the child", "Follow-up from BULLPEN-336 review, unverified. When the stderr stream fails, Bullpen closes its end of the pipe and leaves the child to finish. A child that does not ignore SIGPIPE can then die on its next stderr write, which ends the attempt by exit code. That is the same as before this change, but it means a stderr error can still lose a run. Check with the real claude binary whether it ignores SIGPIPE. If it does not, decide whether Bullpen should keep draining stderr after a read error instead of leaving the pipe closed.", "A decision is recorded for the real claude binary. If it dies on the stderr write, a test shows a stderr error followed by more stderr output still finishes the run, or the decision to accept that is written down."],
];

test('BULLPEN-326: each listed ticket\'s live text matches its grant digest, so the window starts only the text Kevin approved', () => {
  for (const [id, title, description, acceptance] of LIVE_TEXT) {
    assert.equal(ticketFingerprint({ title, description, acceptance }), grantFor(id).digest, id);
  }
});
