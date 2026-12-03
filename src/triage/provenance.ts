import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import { flattenDirectiveText } from '../directive-notice.js';
import type { TriageDecision } from './decision.js';

/**
 * Provenance rule for triage. A Ready ticket is dispatchable under directive #0, so a ticket whose content
 * came from outside Kevin never becomes Ready through triage, whatever the model decided: it is blocked
 * with a question for Kevin instead. A duplicate decision may still cancel it.
 *
 * A ticket has external provenance when its Workbench `source` has `external: true`, or when its
 * `created_by` is not one of Kevin's own identities below. Identities observed in the live Workbench
 * (2026-12-03): claude-mac, mcp-<host>-<pid>, codex-*, keg-config, knowledge-import, project-discovery,
 * and coordinator-antigravity-1 (not trusted: not one of Kevin's listed identities). Bullpen's own coordinators
 * (`bullpen-coord-*`) are not trusted either: they choose their own X-Agent and could be prompt-injected.
 */
export const TRUSTED_CREATOR_PATTERNS: readonly RegExp[] = [
  /^human$/,
  /^claude-mac$/,
  /^mcp-/,
  /^codex-/,
  /^keg-/,
  /^bullpen-leon$/,
  /^bullpen-audit$/,
  // Workbench's own importers: repository knowledge import and project discovery/onboarding.
  /^knowledge-import$/,
  /^project-discovery$/,
];

export const WORK_IT_OPTION = 'Work it';
export const CANCEL_IT_OPTION = 'Cancel it';
/** The creator is Workbench data: shown on one line and capped. */
const MAX_CREATOR_CHARS = 60;
const ELLIPSIS = '…';

export function isTrustedCreator(createdBy: string): boolean {
  return TRUSTED_CREATOR_PATTERNS.some((pattern) => pattern.test(createdBy));
}

export function hasExternalProvenance(ticket: WorkbenchTaskDetail): boolean {
  return ticket.externalSource || !isTrustedCreator(ticket.createdBy);
}

function creatorLabel(createdBy: string): string {
  const flat = flattenDirectiveText(createdBy === '' ? 'unknown' : createdBy);
  if (flat.length <= MAX_CREATOR_CHARS) return flat;
  return `${flat.slice(0, MAX_CREATOR_CHARS - ELLIPSIS.length)}${ELLIPSIS}`;
}

function originText(ticket: WorkbenchTaskDetail): string {
  const parts: string[] = [];
  if (!isTrustedCreator(ticket.createdBy)) parts.push(`creator ${creatorLabel(ticket.createdBy)}`);
  if (ticket.externalSource) parts.push('external source');
  return parts.join(' / ');
}

export function provenanceQuestion(ticket: WorkbenchTaskDetail): string {
  return `This ticket came from outside (${originText(ticket)}). Work it?`;
}

/**
 * The decision triage may apply: unchanged for a trusted ticket or a duplicate; otherwise blocked with
 * the provenance question, and none of the model's field changes (they were steered by outside text).
 */
export function enforceProvenance(ticket: WorkbenchTaskDetail, decision: TriageDecision): TriageDecision {
  if (decision.action === 'duplicate' || !hasExternalProvenance(ticket)) return decision;
  return {
    action: 'blocked',
    fields: { acceptance: undefined, workType: undefined, addDependsOn: [] },
    question: provenanceQuestion(ticket),
    options: [WORK_IT_OPTION, CANCEL_IT_OPTION],
    provenance: true,
  };
}
