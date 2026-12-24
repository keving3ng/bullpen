import type { WorkbenchTicket } from '../clients/workbench.js';
import { creatorNameBelievable } from '../creator-auth.js';
import type { AuthCutover } from '../creator-auth.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import type { TriageDecision } from './decision.js';
import { ADD_TO_QUEUE_OPTION } from '../outside-answers.js';

/**
 * Provenance rule for triage. A Ready ticket is dispatchable under directive #0, so a ticket whose content
 * came from outside Kevin never becomes Ready through triage, whatever the model decided: it is blocked
 * with a question for Kevin instead. A duplicate decision may still cancel it, except a Telegram capture (BULLPEN-95). Dispatch applies the same test to
 * tickets that were created in Ready (approval.ts).
 *
 * A ticket has external provenance when its Workbench `source` has `external: true`, or when its
 * `created_by` is not one of Kevin's own identities below, or (after Workbench's auth cutover, BENCH-85) is one but
 * Workbench did not authenticate it and the ticket does not predate the cutover. Identities observed in the live Workbench
 * (2026-12-03): claude-mac, mcp-<host>-<pid>, codex-*, keg-config, knowledge-import, project-discovery,
 * and coordinator-antigravity-1 (not trusted: not one of Kevin's listed identities). Bullpen's own coordinators
 * (`bullpen-coord-*`) are not trusted either: they choose their own X-Agent and could be prompt-injected.
 * BULLPEN-256: the release job (`bullpen-release`) is trusted here by Kevin's decision (19 Dec), although its findings are
 * written by a model that reads diff and commit text and so could be steered. This trust only lets a finding skip the
 * outside-ticket question; it is not a self-ticket creator (SELF_TRUSTED_CREATORS, dispatch-authority.ts), so a finding in
 * the Bullpen project is still refused at dispatch until Kevin files or approves it.
 */
export const TRUSTED_CREATOR_PATTERNS: readonly RegExp[] = [
  /^human$/,
  /^claude-mac$/,
  /^mcp-/,
  /^codex-/,
  /^keg-/,
  /^bullpen-leon$/,
  /^bullpen-audit$/,
  // BULLPEN-256 (Kevin, 19 Dec): the release reviewer's findings go through triage. Like every name here, trusted after
  // the cutover only when Workbench authenticated it (isTrustedCreator). Never a self-ticket creator (see above).
  /^bullpen-release$/,
  // Workbench's own importers: repository knowledge import and project discovery/onboarding.
  /^knowledge-import$/,
  /^project-discovery$/,
];

/** BULLPEN-198: the old approval label, still on buttons sent before the change; a tap on it adds the ticket to the queue. */
export const WORK_IT_OPTION = 'Work it';
export const CANCEL_IT_OPTION = 'Cancel it';
/** BULLPEN-198: queue it, start it now, leave it, or cancel it (src/outside-answers.ts). */
export const PROVENANCE_OPTIONS: readonly string[] = [...OUTSIDE_START_OPTIONS, CANCEL_IT_OPTION];
/** The creator is Workbench data: shown on one line and capped. */
const MAX_CREATOR_CHARS = 60;
const ELLIPSIS = '…';

/** The creator name alone is on the trust list (says nothing about whether Workbench authenticated it). */
export function isTrustedCreatorName(createdBy: string): boolean {
  return TRUSTED_CREATOR_PATTERNS.some((pattern) => pattern.test(createdBy));
}

/**
 * BENCH-85: the ticket's creator is trusted only when its name is on the trust list and, after Workbench's auth
 * cutover, Workbench authenticated it or the ticket predates the cutover (src/creator-auth.ts).
 */
export function isTrustedCreator(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'createdAt'>, cutover: AuthCutover): boolean {
  return isTrustedCreatorName(ticket.createdBy) && creatorNameBelievable(ticket, cutover);
}

export function hasExternalProvenance(ticket: WorkbenchTicket, cutover: AuthCutover): boolean {
  return ticket.externalSource === true || !isTrustedCreator(ticket, cutover);
}

function creatorLabel(createdBy: string): string {
  const flat = flattenDirectiveText(createdBy === '' ? 'unknown' : createdBy);
  if (flat.length <= MAX_CREATOR_CHARS) return flat;
  return `${flat.slice(0, MAX_CREATOR_CHARS - ELLIPSIS.length)}${ELLIPSIS}`;
}

function originText(ticket: WorkbenchTicket, cutover: AuthCutover): string {
  const parts: string[] = [];
  if (!isTrustedCreatorName(ticket.createdBy)) parts.push(`creator ${creatorLabel(ticket.createdBy)}`);
  else if (!creatorNameBelievable(ticket, cutover)) parts.push(`creator ${creatorLabel(ticket.createdBy)} not authenticated by Workbench`);
  if (ticket.externalSource === true) parts.push('external source');
  return parts.join(' / ');
}

export function provenanceQuestion(ticket: WorkbenchTicket, cutover: AuthCutover): string {
  return `This ticket came from outside (${originText(ticket, cutover)}). Add it to the queue, or start it now?`;
}

/**
 * The decision triage may apply: unchanged for a trusted ticket or a duplicate; otherwise blocked with
 * the provenance question, and none of the model's field changes (they were steered by outside text).
 */
function isCapture(ticket: WorkbenchTicket): boolean {
  return ticket.labels.some((label) => label.trim().toLowerCase() === 'capture');
}

export function enforceProvenance(ticket: WorkbenchTicket, decision: TriageDecision, cutover: AuthCutover): TriageDecision {
  if (!hasExternalProvenance(ticket, cutover)) return decision;
  // BULLPEN-95: a capture's outside text must not be able to get it cancelled behind Kevin's back.
  if (decision.action === 'duplicate' && !isCapture(ticket)) return decision;
  return {
    action: 'blocked',
    fields: { acceptance: undefined, workType: undefined, addDependsOn: [] },
    question: provenanceQuestion(ticket, cutover),
    options: [...PROVENANCE_OPTIONS],
    provenance: true,
    recommended: { option: ADD_TO_QUEUE_OPTION, reason: 'It waits in the queue until you start it, so nothing runs unseen.' },
  };
}
