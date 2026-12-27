import type { WorkbenchComment } from '../clients/workbench.js';
import { REFUSAL_COMMENT_PREFIX } from '../release/refusal-report.js';

const OWN_AGENT_PREFIX = 'bullpen';
const ID = String.raw`[A-Z][A-Z0-9]*-\d+`;
const EDGE = String.raw`${ID} waits for ${ID}: both name \S+`;

const FIXED_WORDING: readonly RegExp[] = [
  new RegExp(String.raw`^Bullpen: inferred ordering, not a real prerequisite: ${EDGE}\. It is removed when ${ID} is (?:no longer being worked on|done or cancelled)\.$`),
  new RegExp(String.raw`^Bullpen: ${ID} is (?:done|cancelled|not being worked on|P0), so the inferred ordering \(${EDGE}\) was removed\.$`),
  new RegExp(String.raw`^Bullpen: the blocker task ${ID} was cancelled, so this ticket went back to triage\. Triage: decide whether it can go ahead without ${ID}, needs changing, or is no longer wanted; ask Kevin only if you cannot tell\.$`),
  new RegExp(String.raw`(?<=closed the ticket as done(?: on Kevin's answer)?\.) To undo, tell Bullpen "reopen ${ID}"\.$`),
];

export function withoutMachineWording({ actor, body }: WorkbenchComment): string {
  if (!actor.startsWith(OWN_AGENT_PREFIX)) return body;
  if (body.startsWith(REFUSAL_COMMENT_PREFIX)) return '';
  return FIXED_WORDING.reduce((rest, wording) => rest.replace(wording, ''), body);
}
