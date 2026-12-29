import type { KevinDecision, WorkbenchTicket } from '../clients/workbench.js';

const MAX_DECISION_CHARS = 500;
const LINE_BREAKING_CHARS = /[\u007f-\u009f\u2028\u2029]/g;
const HEX_RADIX = 16;
const ESCAPE_DIGITS = 4;
const LEFT_OUT_LINE = "- Some of Kevin's decisions were left out for length and could not be read here.";

function quoted(text: string): string {
  const clipped = text.length > MAX_DECISION_CHARS ? `${text.slice(0, MAX_DECISION_CHARS - 1)}…` : text;
  return JSON.stringify(clipped).replace(LINE_BREAKING_CHARS, (char) => `\\u${char.charCodeAt(0).toString(HEX_RADIX).padStart(ESCAPE_DIGITS, '0')}`);
}

export function unreadableDecisionsLine(ticketId: string): string {
  return `- ${ticketId}: some or all of Kevin's decisions could not be read from Workbench, so it is unknown whether he approved anything here.`;
}

const PLAIN_ANSWER = /^(?:yes|no|nope|approved?|not now|not yet|keep blocked|cancel the ticket)\.?$/i;

function withheldDecisionLine(ticketId: string, { outcome }: KevinDecision): string {
  const answer = PLAIN_ANSWER.test(outcome.trim()) ? `His answer was ${quoted(outcome.trim())}.` : 'His answer is withheld.';
  return `- ${ticketId}: a decision is recorded on this ticket, but its question is withheld because the ticket's text is not from someone trusted. ${answer} It approves nothing and may be a refusal: set needs_kevin if this ticket's change could contradict it.`;
}

function shownDecisionLines(ticketId: string, decisions: readonly KevinDecision[], redact: (text: string) => string): string[] {
  return decisions.map(({ what, outcome }) => `- ${ticketId}: Kevin was asked ${quoted(redact(what))} and answered ${quoted(redact(outcome))}`);
}

export function kevinDecisionLines(ticketId: string, ticket: Pick<WorkbenchTicket, 'decisions' | 'decisionsUnreadable'>, textTrusted: boolean, redact: (text: string) => string = (text) => text): string[] {
  const decisions = ticket.decisions ?? [];
  const lines = textTrusted ? shownDecisionLines(ticketId, decisions, redact) : decisions.map((decision) => withheldDecisionLine(ticketId, decision));
  return ticket.decisionsUnreadable === true ? [...lines, unreadableDecisionsLine(ticketId)] : lines;
}

export function joinedDecisionLines(lines: readonly string[], maxChars: number): string {
  const whole = lines.join('\n');
  if (whole.length <= maxChars) return whole;
  const kept: string[] = [];
  let used = LEFT_OUT_LINE.length;
  for (const line of [...lines].reverse()) {
    used += line.length + 1;
    if (used > maxChars) break;
    kept.unshift(line);
  }
  return [LEFT_OUT_LINE, ...kept].join('\n');
}
