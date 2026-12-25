import type { WorkbenchTicket } from '../clients/workbench.js';
import { creatorNameBelievable } from '../creator-auth.js';
import type { AuthCutover } from '../creator-auth.js';
import { flattenDirectiveText } from '../directive-notice.js';
import { OUTSIDE_START_OPTIONS } from '../outside-answers.js';
import type { TriageDecision } from './decision.js';
import { NOT_NOW_OPTION } from '../outside-answers.js';

export const TRUSTED_CREATOR_PATTERNS: readonly RegExp[] = [
  /^human$/,
  /^claude-mac$/,
  /^mcp-/,
  /^codex-/,
  /^keg-/,
  /^bullpen-leon$/,
  /^bullpen-audit$/,
  /^bullpen-release$/,
  /^knowledge-import$/,
  /^project-discovery$/,
];

export const WORK_IT_OPTION = 'Work it';
export const CANCEL_IT_OPTION = 'Cancel it';
export const PROVENANCE_OPTIONS: readonly string[] = [...OUTSIDE_START_OPTIONS, CANCEL_IT_OPTION];
const MAX_CREATOR_CHARS = 60;
const ELLIPSIS = '…';

export function isTrustedCreatorName(createdBy: string): boolean {
  return TRUSTED_CREATOR_PATTERNS.some((pattern) => pattern.test(createdBy));
}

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

function isCapture(ticket: WorkbenchTicket): boolean {
  return ticket.labels.some((label) => label.trim().toLowerCase() === 'capture');
}

export function enforceProvenance(ticket: WorkbenchTicket, decision: TriageDecision, cutover: AuthCutover): TriageDecision {
  if (!hasExternalProvenance(ticket, cutover)) return decision;
  if (decision.action === 'duplicate' && !isCapture(ticket)) return decision;
  return {
    action: 'blocked',
    fields: { acceptance: undefined, workType: undefined, addDependsOn: [] },
    question: provenanceQuestion(ticket, cutover),
    options: [...PROVENANCE_OPTIONS],
    provenance: true,
    recommended: { option: NOT_NOW_OPTION, reason: 'Changes nothing: the ticket stays as it is until you choose.' },
  };
}
