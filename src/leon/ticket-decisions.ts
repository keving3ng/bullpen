import { findPrototypeTicket } from '../store/prototypes.js';
import { letsRunsChangeCode, recordCodeLifecycle } from '../project-lifecycle.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { isHumanOnlyTicket, isProtectedProject, protectedProjectOfTicket, protectedUnblockRefusal } from '../dispatch-authority.js';
import { plainRefs } from '../messaging/plain-refs.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { Recommendation } from './recommended-option.js';
import { isTypedByKevin } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';

/**
 * BULLPEN-66: Kevin's Telegram answer to a Leon question about a blocked ticket unblocks it, in code.
 *
 * - ask_kevin may name a ticket. The `ask` event then carries the ticket id, the blocker reason it was asked
 *   about and which options resolve it, so an answer maps to a ticket from Bullpen's own record, never by a
 *   model's guess.
 * - Kevin's tap on such a question's button, or a typed reply that is exactly one of its options or a plain
 *   approval ("i approve this", "yes"), is recorded on the ticket. If it resolves the blocker, the ticket goes
 *   to Ready with no blocker and the decision folded into its acceptance, so the coordinator builds the right thing
 *   (a protected project's acceptance, Bullpen's own included, is never rewritten: the decision stays in the comment).
 * - BULLPEN-78: an option that plainly closes the ticket ("Accept doc on main, close it", "Mark done", "Cancel the
 *   ticket", "Won't do") ends it as done or cancelled instead of Ready, decided in code from the chosen option's words
 *   (closingStatus), under the same guards.
 * - Only Kevin's own Telegram turns count. Unblocking is refused for unmanaged projects, human-step/human-only
 *   tickets (BULLPEN-60), blockers whose resolution owner is neither agent nor user, Workbench and kegclaude tickets
 *   (protectedUnblockRefusal), and a blocker that changed since the question was asked.
 */

const KEVIN_ACTOR = 'kevin';
const BULLPEN_ACTOR = 'bullpen';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
/** Blocker resolution owners whose blocker Bullpen may clear (Workbench `blocker.resolution.owner`). */
export const UNBLOCKABLE_OWNERS: readonly string[] = ['agent', 'user'];
/** A ticket question older than this is no longer open (not matched to a typed reply, not in the brief). */
export const TICKET_ASK_OPEN_MS = 7 * 24 * 60 * 60 * 1000;
/** Priorities at or above this number (P2, P3) asked outside Kevin's conversation wait for the morning brief. */
export const DEFERRED_FROM_PRIORITY = 2;
/** Open ticket decisions repeated in one morning brief. */
export const MAX_BRIEF_DECISIONS = 8;
/**
 * Options that never resolve a blocker, decided in code whatever Leon passes: they decline, defer, ask for changes or
 * for more talk. Leon's keep_blocked can only add to this set, never take from it. Matched on the option's first word,
 * or anywhere for the multi-word forms.
 */
const HOLD_FIRST_WORDS: readonly string[] = [
  'no', 'nope', 'not', 'never', 'none', 'neither', 'nothing', 'wait', 'later', 'hold', 'pause', 'stop', 'cancel', 'skip',
  "don't", 'dont', "won't", 'wont', 'reject', 'decline', 'deny', 'veto', 'refuse', 'revise', 'rework', 'redo', 'rethink',
  'abort', 'drop', 'defer', 'postpone', 'delay', 'shelve', 'discuss', 'unsure', 'undecided', 'maybe',
];
const HOLD_PHRASE_PATTERN = /\b(?:later|not now|not yet|but not|hold off|let'?s talk|talk first|more info|need more|something else|keep blocked|keep (?:it|this|the ticket) (?:open|blocked)|keep open|leave it|leave blocked|let me think|i'?ll do it myself)\b/i;

function firstWord(label: string): string {
  return label.trim().toLowerCase().replace(/^[^a-z']+/, '').split(/[^a-z']+/)[0] ?? '';
}

export function isHoldOption(label: string): boolean {
  return HOLD_FIRST_WORDS.includes(firstWord(label)) || HOLD_PHRASE_PATTERN.test(label);
}

/** BULLPEN-78: how Kevin's answer may end a ticket instead of moving it to Ready. */
export type ClosingStatus = 'done' | 'cancelled';
/**
 * Each clause of an option (split at , ; . : and a leading "and"/"then") is matched whole, so only a clause that is
 * nothing but a close order counts: "Accept doc on main, close it" closes; "Close that gap, then ship" does not.
 */
const CLOSE_TARGET = String.raw`(?:it|this|this\s+ticket|the\s+ticket|TICKET_ID)`;
const CLOSE_CANCELLED_CLAUSE = new RegExp(String.raw`^(?:cancel\s+(?:it|the\s+ticket|this\s+ticket|TICKET_ID)|drop\s+(?:the|this)\s+ticket|won'?t\s*(?:do|fix)|wontfix|close\s+(?:${CLOSE_TARGET}\s+)?as\s+(?:cancell?ed|duplicate|obsolete|won'?t\s*do))$`, 'i');
const CLOSE_DONE_CLAUSE = new RegExp(String.raw`^(?:close(?:\s+${CLOSE_TARGET})?(?:\s+as\s+done)?|done|mark\s+(?:${CLOSE_TARGET}\s+)?(?:as\s+)?(?:done|complete|completed|finished))$`, 'i');
/** The only other clause a closing option may have: it accepts what is already there. */
const ACCEPTANCE_CLAUSE = /^accept(?:\s+(?:it|this|as\s+is|(?:the\s+)?(?:doc|design|result|change|work)(?:\s+on\s+main|\s+as\s+is)?))?$/i;
/**
 * BULLPEN-178: keeping what is there ("Keep the map as is", "Keep the homepage"): nothing is delivered, so with a bare
 * close it ends the ticket cancelled. Never a keep that holds the ticket ("Keep it open", "Keep the ticket blocked").
 */
const KEEP_CLAUSE = /^keep\s+(?:as\s+is|it|this|(?:the|this|our|my|current)\s+[a-z'-]+(?:\s+[a-z'-]+)?)(?:\s+as\s+(?:is|it\s+is))?$/i;
const KEEP_HOLD_WORDS = /\b(?:open|blocked|going|waiting|pending|hold|trying|ticket|later)\b/i;
/** BULLPEN-178: "Skip it", "Skip this post": drop the work, so cancelled. A skip of a part ("Skip this step") is no close. */
const SKIP_CLAUSE = /^skip\s+(?:it|this(?:\s+(?:one|ticket|post|article|item|task|page|change|idea|feature|story))?)$/i;
const BARE_CLOSE_CLAUSE = new RegExp(String.raw`^close(?:\s+${CLOSE_TARGET})?$`, 'i');
/** An option that speaks of closing at all: one that does not plainly close the asked ticket then resolves nothing. */
const MENTIONS_CLOSING = /\b(?:close|cancel|wontfix|won'?t\s*(?:do|fix))\b|\bmark\b.*\b(?:done|complete|completed|finished)\b/i;

function clauses(text: string): string[] {
  return text.split(/[,;.:]+/).map((part) => part.trim().replace(/^(?:and|then|and\s+then)\s+/i, '').trim()).filter((part) => part !== '');
}

/** One clause's part in a closing answer: an order (done/cancelled), a bare close, a keep-as-is, or undefined (anything else). */
type ClauseKind = ClosingStatus | 'close' | 'keep';

function clauseKind(clause: string, ticket: string): ClauseKind | undefined {
  const own = clause.replace(new RegExp(String.raw`\b${escapeRegExp(ticket)}\b`, 'gi'), 'TICKET_ID');
  if (KEEP_CLAUSE.test(own) && !KEEP_HOLD_WORDS.test(own)) return 'keep';
  if (SKIP_CLAUSE.test(own) || CLOSE_CANCELLED_CLAUSE.test(own)) return 'cancelled';
  if (BARE_CLOSE_CLAUSE.test(own)) return 'close';
  if (CLOSE_DONE_CLAUSE.test(own)) return 'done';
  return undefined;
}

/** A close word under a negation or deferral never closes ("don't close it", "close it later"). */
const NOT_CLOSING_FIRST_WORDS: readonly string[] = ['no', 'nope', 'not', 'never', "don't", 'dont', 'leave', 'hold', 'wait', 'maybe', 'unsure', 'undecided', 'reopen'];
const NEGATED_CLOSE_PATTERN = /\b(?:not|don'?t|never|do\s+not)\s+(?:close|cancel|drop|mark)\b/i;

/**
 * BULLPEN-78: 'done' or 'cancelled' when the option plainly says to close `ticket`, else undefined. Decided in code
 * from the words of the option; negated or deferred forms never close, nor does an option naming any other ticket.
 */
export function closingStatus(label: string, ticket: string): ClosingStatus | undefined {
  const text = label.trim().replace(/[\s.!]+$/, '');
  const named = text.match(TICKET_ID_PATTERN) ?? [];
  if (named.some((id) => id.toUpperCase() !== ticket.toUpperCase())) return undefined;
  const first = firstWord(text);
  // "won't do" leads with a negation but is itself the cancel answer.
  if (/^(?:won'?t\s*(?:do|fix)|wontfix)$/i.test(text)) return 'cancelled';
  if (NOT_CLOSING_FIRST_WORDS.includes(first) || NEGATED_CLOSE_PATTERN.test(text) || HOLD_PHRASE_PATTERN.test(text)) return undefined;
  const kinds = clauses(text).filter((clause) => !ACCEPTANCE_CLAUSE.test(clause)).map((clause) => clauseKind(clause, ticket));
  // Any other clause is work or a condition ("Deploy, then close it", "If tests pass, close it"): closing now would skip it.
  if (kinds.length === 0 || kinds.includes(undefined)) return undefined;
  const orders = new Set(kinds.filter((kind): kind is ClosingStatus => kind === 'done' || kind === 'cancelled'));
  // A clause saying done and another saying cancelled is no plain answer.
  if (orders.size > 1) return undefined;
  const [order] = [...orders];
  if (order !== undefined) return order;
  // BULLPEN-178: a bare close ends the ticket done, unless Kevin keeps what is there ("Keep the map as is, close it").
  if (!kinds.includes('close')) return undefined;
  return kinds.includes('keep') ? 'cancelled' : 'done';
}
/** The question text folded into a ticket's acceptance is cut to this many characters. */
const MAX_FOLDED_QUESTION = 200;
/** A typed reply that is a plain approval, after normalisation (lower case, no trailing punctuation, no ticket id). */
const APPROVAL_PATTERN = /^(?:i\s+)?(?:approve|approved)(?:\s+(?:this|it|that))?(?:\s+please)?$|^(?:yes|yep|yeah|ok|okay|go ahead|go for it|do it|lgtm|ship it|sounds good)(?:\s+please)?$/;
const PLAIN_NO_PATTERN = /^(?:no|nope)$/;
const TICKET_ID_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
/** A whole ticket id: the only ticket a question may be tied to, so code-written notes can name it as is. */
const WHOLE_TICKET_ID = /^[A-Z][A-Z0-9]*-\d+$/;

export type DecisionWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;

export interface TicketDecisionDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: DecisionWorkbench;
  now: () => Date;
}

/** A stored ask_kevin question tied to a ticket. */
export interface TicketAsk {
  eventId: number;
  ticket: string;
  question: string;
  options: string[];
  /** Indexes of options that resolve the blocker. */
  resolving: number[];
  /** The blocker reason when the question was asked; undefined when the ticket was not blocked then. */
  blockerReason: string | undefined;
  deferred: boolean;
  askedAt: string;
  /** BULLPEN-178: options Leon marked as closing (ask_kevin `closing`), by index, with the outcome they close as. */
  closing: Partial<Record<number, ClosingStatus>>;
  recommended: Recommendation | undefined;
}

/** BULLPEN-178: ask_kevin's mark that an option closes the ticket, and as what. */
export interface ClosingMark {
  option: string;
  outcome: ClosingStatus;
}

/** Kevin's answer: a tapped or typed option, or a typed approval of a question. */
export interface TicketAnswer {
  ask: TicketAsk;
  source: 'tap' | 'typed';
  /** What Kevin chose: the option label, or his own approval text. */
  answer: string;
  resolves: boolean;
  /** BULLPEN-78: set when the chosen option closes the ticket (as done or cancelled) instead of moving it to Ready. */
  closes?: ClosingStatus;
}

// ---- asks --------------------------------------------------------------------------------------------

/**
 * The option indexes that resolve the blocker: every option but hold-like ones and those Leon marked keep_blocked.
 * An option that closes the ticket (closingStatus) resolves even when it reads hold-like ("Cancel the ticket").
 */
export function resolvingOptions(options: readonly string[], ticket: string, keepBlocked: readonly string[] = []): number[] {
  const kept = new Set(keepBlocked.map((label) => label.trim().toLowerCase()));
  return options.flatMap((label, index) => {
    if (kept.has(label.trim().toLowerCase())) return [];
    if (closingStatus(label, ticket) !== undefined) return [index];
    // Speaks of closing but does not plainly close this ticket: never read as "go ahead" (Ready).
    return MENTIONS_CLOSING.test(label) || isHoldOption(label) ? [] : [index];
  });
}

/**
 * Kevin's choice of `option`: resolving as stored at ask time, and closing only when it also resolves and its button
 * showed Kevin the whole option (the notifier rewrites labels with plainRefs: a dropped "Details: close it" tail
 * must never close a ticket on a tap of text he did not see).
 */
function optionAnswer(ask: TicketAsk, source: TicketAnswer['source'], option: string, index: number | undefined, resolves: boolean): TicketAnswer {
  const shownWhole = plainRefs(option).trim() === option.trim();
  // BULLPEN-178: an option Leon marked closing closes as marked (planTicketAsk checked it is shown whole), whatever its words.
  // A hold-like label ('Not yet') never closes on Leon's mark alone; only one that plainly closes the ticket does.
  const rawMark = index === undefined ? undefined : ask.closing[index];
  const marked = rawMark !== undefined && (!isHoldOption(option) || closingStatus(option, ask.ticket) !== undefined) ? rawMark : undefined;
  const closes = !resolves ? undefined : marked ?? (shownWhole ? closingStatus(option, ask.ticket) : undefined);
  // A close-like option that cannot close (shown in part, or not plainly this ticket) keeps the ticket blocked.
  if (closes === undefined && MENTIONS_CLOSING.test(option)) return { ask, source, answer: option, resolves: false };
  return closes === undefined ? { ask, source, answer: option, resolves } : { ask, source, answer: option, resolves, closes };
}

function askFromRow(row: Record<string, unknown>): TicketAsk | undefined {
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  const { ticket, question, options, resolving } = record;
  if (typeof ticket !== 'string' || ticket === '' || typeof question !== 'string' || !Array.isArray(options)) return undefined;
  return {
    eventId: Number(row['id']),
    ticket,
    question,
    options: options.map(String),
    resolving: Array.isArray(resolving) ? resolving.filter((index): index is number => typeof index === 'number') : [],
    blockerReason: typeof record['blockerReason'] === 'string' ? record['blockerReason'] : undefined,
    deferred: record['deferred'] === true,
    askedAt: String(row['ts']),
    closing: storedClosing(record['closing'], options.length),
    recommended: storedRecommendation(record['recommended'], options),
  };
}

function storedRecommendation(value: unknown, options: readonly unknown[]): Recommendation | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { option, reason } = value as Record<string, unknown>;
  if (typeof option !== 'string' || typeof reason !== 'string' || option !== options[0]) return undefined;
  return { option, reason };
}

function storedClosing(value: unknown, optionCount: number): TicketAsk['closing'] {
  if (!Array.isArray(value)) return {};
  const closing: TicketAsk['closing'] = {};
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { index, outcome } = entry as Record<string, unknown>;
    if (typeof index === 'number' && index >= 0 && index < optionCount && (outcome === 'done' || outcome === 'cancelled')) closing[index] = outcome;
  }
  return closing;
}

/** The ticket ask stored as event `eventId`, or undefined when that event is no ask or names no ticket. */
export function storedTicketAsk(db: DatabaseSync, eventId: number): TicketAsk | undefined {
  const row = db.prepare("SELECT id, ts, payload FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  return row === undefined ? undefined : askFromRow(row);
}

export function isAnswered(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND json_extract(payload, '$.askEventId') = ?").get(eventId);
  return row !== undefined;
}

/** A later question about the same ticket supersedes this one. */
export function isSuperseded(db: DatabaseSync, ask: TicketAsk): boolean {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'ask' AND ticket = ?").get(ask.ticket);
  return Number(row?.['id'] ?? 0) !== ask.eventId;
}

function isOpen(db: DatabaseSync, ask: TicketAsk, now: Date): boolean {
  if (now.getTime() - Date.parse(ask.askedAt) > TICKET_ASK_OPEN_MS) return false;
  return !isAnswered(db, ask.eventId) && !isSuperseded(db, ask);
}

/** Unanswered ticket questions of the last TICKET_ASK_OPEN_MS, the latest one per ticket, oldest first. */
export function openTicketAsks(db: DatabaseSync, now: Date): TicketAsk[] {
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db.prepare("SELECT id, ts, payload FROM events WHERE kind = 'ask' AND ticket IS NOT NULL AND ts >= ? ORDER BY id ASC").all(since);
  return rows.flatMap((row) => {
    const ask = askFromRow(row);
    return ask !== undefined && isOpen(db, ask, now) ? [ask] : [];
  });
}

// ---- the unblock guard -------------------------------------------------------------------------------

/** Why Bullpen may not clear this ticket's blocker, or undefined when it may. */
export function unblockRefusal(state: TicketState, projects: readonly ProjectConfig[]): string | undefined {
  const { ticket, blocker } = state;
  if (!projects.some((project) => project.workbenchProject === ticket.projectId)) return 'the ticket is not in a managed project';
  if (isHumanOnlyTicket(ticket)) return 'the ticket is labelled human-step or human-only';
  if (ticket.status !== BLOCKED_STATUS) return 'the ticket is not blocked';
  const owner = blocker?.resolutionOwner?.trim().toLowerCase();
  if (owner === undefined || !UNBLOCKABLE_OWNERS.includes(owner)) return 'its blocker is not for the agent or Kevin to resolve';
  return undefined;
}

/** unblockRefusal plus the Workbench/kegclaude guard: why Kevin's answer may not move this ticket to Ready, or undefined. */
export function releaseRefusal(state: TicketState, projects: readonly ProjectConfig[]): string | undefined {
  return unblockRefusal(state, projects) ?? protectedUnblockRefusal(state.ticket, projects);
}

function clip(text: string): string {
  return text.length > MAX_FOLDED_QUESTION ? `${text.slice(0, MAX_FOLDED_QUESTION - 1)}…` : text;
}

/**
 * What goes into the acceptance: only Kevin's chosen answer (an option he tapped or typed, or his own words). Leon's
 * question, which may quote ticket or blocker text, stays in the comment, never in the spec.
 */
function foldedDecision(answer: string, now: Date): string {
  return `Kevin's decision (Telegram, ${now.toISOString().slice(0, 10)}): "${clip(answer)}".`;
}

function decisionLine(ask: TicketAsk, answer: string, now: Date): string {
  return `Kevin's decision (Telegram, ${now.toISOString().slice(0, 10)}): asked "${clip(ask.question)}"; answer "${clip(answer)}".`;
}

function foldedAcceptance(acceptance: string, line: string): string {
  return acceptance.trim() === '' ? line : `${acceptance.trimEnd()}\n\n${line}`;
}

// ---- applying an answer ------------------------------------------------------------------------------

type DecisionResult = 'ready' | ClosingStatus | 'recorded' | 'refused';

interface Applied {
  result: DecisionResult;
  reason?: string;
  /** For 'ready': whether the decision was folded into the acceptance (false for protected projects). */
  folded?: boolean;
  /** For a fold: the asked-ticket fingerprint of the ticket as Bullpen just wrote it, so a repeat ask can match it. */
  foldedFingerprint?: string;
}

function recordDecision(deps: TicketDecisionDeps, answer: TicketAnswer, applied: Applied): void {
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'ticket_decision',
    ticket: answer.ask.ticket,
    payload: {
      askEventId: answer.ask.eventId, ticket: answer.ask.ticket, source: answer.source, question: answer.ask.question,
      answer: answer.answer, result: applied.result, reason: applied.reason ?? null,
      foldedFingerprint: applied.foldedFingerprint ?? null,
    },
  });
}

/** The live blocker still is the one the question was about. The stored reason went through the redactor, so compare redacted. */
export function sameBlocker(state: TicketState, storedReason: string | undefined, redactor: Redactor): boolean {
  const live = state.blocker?.reason;
  return storedReason !== undefined && live !== undefined && redactor.redact(live) === storedReason;
}

/** Why this answer must not unblock the ticket (beyond the general guard), or undefined. */
function answerRefusal(state: TicketState, answer: TicketAnswer, deps: TicketDecisionDeps): string | undefined {
  const refused = releaseRefusal(state, deps.projects);
  if (refused !== undefined) return refused;
  if (!sameBlocker(state, answer.ask.blockerReason, deps.redactor)) {
    return 'its blocker changed since the question was asked';
  }
  return undefined;
}

async function writeAnswer(deps: TicketDecisionDeps, answer: TicketAnswer): Promise<Applied> {
  const state = await deps.workbench.getTicketState(answer.ask.ticket);
  // Never write to a ticket outside the managed projects, not even a comment.
  if (!deps.projects.some((project) => project.workbenchProject === state.ticket.projectId)) {
    return { result: 'refused', reason: 'the ticket is not in a managed project' };
  }
  const line = decisionLine(answer.ask, answer.answer, deps.now());
  if (!answer.resolves) {
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; this answer does not resolve the blocker, so the ticket stays as it is.`);
    return { result: 'recorded' };
  }
  const refusal = answerRefusal(state, answer, deps);
  if (refusal !== undefined) {
    const not = answer.closes === undefined ? 'not moved to Ready' : `not closed as ${answer.closes}`;
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; ${not}: ${refusal}.`);
    return { result: 'refused', reason: refusal };
  }
  if (answer.closes !== undefined) return closeTicket(deps, state, answer.closes, line);
  // The answer text may be an option label Leon wrote: never fold it into a protected ticket's spec (Bullpen's own tickets
  // included), whose creator the dispatch gate trusts. There the decision is recorded in the comment only.
  // A first-version prototype ticket is also left as filed: its text is what Kevin's tap approved.
  const isPrototypeFiled = findPrototypeTicket(deps.db, state.ticket.id) !== undefined;
  const fold = !isPrototypeFiled && mayFoldIntoSpec(state, deps.projects);
  const foldedText = fold ? foldedAcceptance(state.ticket.acceptance, foldedDecision(answer.answer, deps.now())) : undefined;
  const patch = foldedText !== undefined
    ? { status: READY_STATUS, blocker: null, acceptance: foldedText }
    : { status: READY_STATUS, blocker: null };
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, patch);
  // BULLPEN-199: "Let runs there change code" on an unprotected docs project switches it to the code lifecycle.
  // BULLPEN-368: only once the ticket update succeeded, so a failed or conflicting update leaves the project as it was
  // and a retried answer still switches it and names the switch in its comment.
  const project = deps.projects.find((each) => each.workbenchProject === state.ticket.projectId);
  const switched = project !== undefined && letsRunsChangeCode(answer.answer)
    && recordCodeLifecycle(deps.db, deps.projects, isProtectedProject, project.name, state.ticket.id, answer.answer, deps.now());
  // The ticket is Ready now: a failed comment must not report the answer as unapplied.
  try {
    const where = fold ? '' : (isPrototypeFiled ? ' Its acceptance was left as the approved brief wrote it.' : ' The ticket is in a protected project, so its acceptance was left as written.');
    const lifecycle = switched ? ` ${project.name} runs now follow the normal code lifecycle and may change code and tests.` : '';
    await deps.workbench.comment(state.ticket.id, `${line} Bullpen cleared the blocker and moved the ticket to Ready on Kevin's answer.${where}${lifecycle}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', ticket: state.ticket.id, payload: { stage: 'ticket_answer_comment', message } });
  }
  const foldedFingerprint = foldedText === undefined
    ? undefined
    : askedTicketText({ title: state.ticket.title, description: state.ticket.description, acceptance: foldedText });
  return { result: 'ready', folded: fold, foldedFingerprint };
}

/**
 * BULLPEN-78: Kevin's answer ends the ticket as done or cancelled (no blocker, never dispatched again). The answer goes
 * into the comment only, never the spec; a done carries a code-written result naming Kevin's answer as its evidence.
 */
async function closeTicket(deps: TicketDecisionDeps, state: TicketState, status: ClosingStatus, line: string): Promise<Applied> {
  const day = deps.now().toISOString().slice(0, 10);
  const patch: Record<string, unknown> = { status, blocker: null };
  // Workbench's cancel carries a cancellation, as triage's own "Cancel it" tap sends it.
  if (status === 'cancelled') patch['cancellation'] = { resolution: 'cancelled', reason: `Kevin cancelled the ticket by his Telegram answer (${day})` };
  if (status === 'done') {
    patch['result'] = `Closed as done by Bullpen on Kevin's answer (Telegram, ${day}); no coordinator run or release.`;
    // A blocked ticket holds no claim: Workbench completes it only by its retroactive route (as a parked self-deploy's done).
    patch['retroactive_reason'] = `Kevin closed the ticket as done by his Telegram answer (${day})`;
  }
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, patch);
  try {
    await deps.workbench.comment(state.ticket.id, `${line} Bullpen cleared the blocker and closed the ticket as ${status} on Kevin's answer.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', ticket: state.ticket.id, payload: { stage: 'ticket_answer_comment', message } });
  }
  return { result: status };
}

/** False for a protected project's ticket (Bullpen, Workbench, kegclaude): code never writes model-chosen text into its spec. */
export function mayFoldIntoSpec(state: TicketState, projects: readonly ProjectConfig[]): boolean {
  return protectedProjectOfTicket(state.ticket, projects) === undefined;
}

function noteFor(answer: TicketAnswer, applied: Applied): string {
  const ticket = answer.ask.ticket;
  if (applied.result === 'ready') {
    return applied.folded === false
      ? `${ticket} moved to Ready; the decision is recorded in a comment (a protected project's acceptance is never rewritten).`
      : `${ticket} moved to Ready with the decision folded into its acceptance.`;
  }
  if (applied.result === 'done' || applied.result === 'cancelled') return `${ticket} closed as ${applied.result} on Kevin's answer; it will not be dispatched again.`;
  if (applied.result === 'recorded') return `${ticket}: the answer was recorded on the ticket; it does not resolve the blocker, so the ticket stays blocked.`;
  const not = answer.closes === undefined ? 'moved to Ready' : `closed as ${answer.closes}`;
  return `${ticket}: the answer was recorded but the ticket was not ${not} (${applied.reason ?? 'refused'}).`;
}

/**
 * Applies Kevin's answer: records it on the ticket and, when it resolves the blocker and every guard passes,
 * moves the ticket to Ready. Returns a code-written note for Leon, or undefined when nothing was done
 * (the turn is not Kevin's own, or the question was already answered).
 */
export async function applyTicketAnswer(deps: TicketDecisionDeps, origin: TurnOrigin, answer: TicketAnswer): Promise<string | undefined> {
  if (!isTypedByKevin(origin)) return undefined;
  if (isAnswered(deps.db, answer.ask.eventId)) return undefined;
  let applied: Applied;
  try {
    applied = await writeAnswer(deps, answer);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return `${answer.ask.ticket}: Bullpen could not apply Kevin's answer (Workbench ${error.status}); nothing more was changed.`;
  }
  recordDecision(deps, answer, applied);
  return noteFor(answer, applied);
}

// ---- mapping a reply to a question -------------------------------------------------------------------

/** Kevin's tap on option `index` of ask event `eventId`, when that ask names a ticket. */
export function answerFromTap(db: DatabaseSync, eventId: number, index: number, now: Date): TicketAnswer | undefined {
  const ask = storedTicketAsk(db, eventId);
  const option = ask?.options[index];
  // A tap on an old button (answered, superseded by a later question, or expired) is never applied.
  if (ask === undefined || option === undefined || !isOpen(db, ask, now)) return undefined;
  return optionAnswer(ask, 'tap', option, index, ask.resolving.includes(index));
}

/** A question the queue clear withdrew takes no typed answer either, as its buttons take none. */
function isWithdrawn(db: DatabaseSync, ask: TicketAsk): boolean {
  return isWithdrawnButton(db, `${askNoticeRef(ask.eventId)}:0`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withoutTicket(text: string, ticket: string): string {
  return text.replace(new RegExp(`\\b${escapeRegExp(ticket)}\\b`, 'gi'), ' ');
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/^[\s:,\-–—]+|[\s.!?,:\-–—]+$/g, '').trim();
}

/** The notice ref the morning brief sends a ticket question under, so its delivery is on record. */
export function askNoticeRef(eventId: number): string {
  return `ask:${eventId}`;
}

/** When the brief last delivered this question, or undefined when it never did. */
function briefDeliveredAt(db: DatabaseSync, ask: TicketAsk): string | undefined {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM notices WHERE ref = ? AND sent = 1").get(askNoticeRef(ask.eventId));
  return row?.['ts'] === null || row?.['ts'] === undefined ? undefined : String(row['ts']);
}

const LATER_TURN_OR_ASK = "((kind = 'message' AND actor IN ('kevin', 'system')) OR (kind = 'ask' AND actor = 'leon'))";

/**
 * True while the question is still the last thing Leon said to Kevin: no later Leon turn (each turn logs its incoming
 * Kevin or system message first) and no later question. Leon's reply in the same turn as the question is allowed.
 * A question deferred to the brief counts from its latest delivery there; one never delivered never counts.
 */
function isLastLeonWord(db: DatabaseSync, ask: TicketAsk): boolean {
  if (ask.deferred) {
    const delivered = briefDeliveredAt(db, ask);
    if (delivered === undefined) return false;
    return db.prepare(`SELECT 1 AS hit FROM events WHERE ts > ? AND ${LATER_TURN_OR_ASK} LIMIT 1`).get(delivered) === undefined;
  }
  return db.prepare(`SELECT 1 AS hit FROM events WHERE id > ? AND ${LATER_TURN_OR_ASK} LIMIT 1`).get(ask.eventId) === undefined;
}

/** The questions Leon asked since Kevin last spoke, newest first. */
export function latestAskIds(db: DatabaseSync): number[] {
  const rows = db.prepare("SELECT id FROM events WHERE kind = 'ask' AND actor = 'leon' AND json_extract(payload, '$.deferred') IS NOT 1 AND id > COALESCE((SELECT MAX(id) FROM events WHERE kind = 'message' AND actor IN ('kevin', 'system')), 0) ORDER BY id DESC").all();
  return rows.map((row) => Number(row['id'])).filter((eventId) => !isWithdrawnButton(db, `${askNoticeRef(eventId)}:0`));
}

/** Open ticket questions that are still the last thing Leon said. */
export function asksSinceKevinSpoke(db: DatabaseSync, now: Date): TicketAsk[] {
  return openTicketAsks(db, now).filter((ask) => !isWithdrawn(db, ask) && isLastLeonWord(db, ask));
}

/**
 * The open ask a typed reply is about, and whether the reply named its ticket: the one whose ticket it names;
 * else the only open one, and only while it is still the last thing Leon said (so "ok" to a later reply never counts).
 */
function askForTyped(db: DatabaseSync, asks: TicketAsk[], text: string): { ask: TicketAsk; named: boolean } | undefined {
  const named = new Set((text.match(TICKET_ID_PATTERN) ?? []).map((id) => id.toUpperCase()));
  const matching = asks.filter((ask) => named.has(ask.ticket.toUpperCase()));
  if (named.size > 0) return matching.length === 1 && named.size === 1 && matching[0] !== undefined ? { ask: matching[0], named: true } : undefined;
  const only = asks.length === 1 ? asks[0] : undefined;
  return only !== undefined && isLastLeonWord(db, only) ? { ask: only, named: false } : undefined;
}

/**
 * Kevin's typed reply as an answer to an open ticket question, or undefined when it is not plainly one: it must be
 * exactly one of the options, or a plain approval naming the ticket ("approve BULLPEN-62"). A generic reply (yes, ok,
 * no) always needs the ticket id; a specific option without it counts only while the question is the last thing Leon
 * said to Kevin.
 */
export function answerFromTyped(db: DatabaseSync, text: string, now: Date): TicketAnswer | undefined {
  const found = askForTyped(db, openTicketAsks(db, now).filter((ask) => !isWithdrawn(db, ask)), text);
  if (found === undefined) return undefined;
  const { ask } = found;
  const reply = normalize(withoutTicket(text, ask.ticket));
  if (reply === '') return undefined;
  // A generic reply ("yes", "ok", "i approve this", or an option that is one) could answer anything Leon or Bullpen said
  // last, so it counts only when it names the ticket. A specific option ("Dedicated Unix user") needs no id.
  const generic = APPROVAL_PATTERN.test(reply) || PLAIN_NO_PATTERN.test(reply);
  if (generic && !found.named) return undefined;
  const index = matchingOption(ask.options, withoutTicket(text, ask.ticket));
  // A typed yes never acts against the recommendation, even when an option is itself "Yes".
  if (APPROVAL_PATTERN.test(reply) && !yesAgrees(ask, index)) return undefined;
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? reply, index, ask.resolving.includes(index));
  if (PLAIN_NO_PATTERN.test(reply)) return { ask, source: 'typed', answer: text.trim(), resolves: false };
  if (!generic || text.includes('?')) return undefined;
  if (ask.options.length === 0) return { ask, source: 'typed', answer: text.trim(), resolves: true };
  const only = ask.resolving.length === 1 ? ask.resolving[0] : undefined;
  const option = only === undefined ? undefined : ask.options[only];
  if (option === undefined) return undefined;
  const mapped = optionAnswer(ask, 'typed', option, only, true);
  // BULLPEN-78: a generic "yes" never closes a ticket: Kevin must tap or type the close option itself.
  return mapped.closes === undefined ? mapped : undefined;
}

/** One of Kevin's messages as the router sees it: his text, and the ask button he tapped, if any. */
export interface KevinReply {
  text: string;
  askTap?: { eventId: number; optionIndex: number };
  /** BULLPEN-122: Kevin replied (Telegram reply) to this question in a group topic: his words answer exactly it. */
  askReply?: { eventId: number };
}

/**
 * Whether a bare yes agrees with the recommendation: it must go ahead, and be what the yes picks (the option it
 * matched, or the only one that resolves). No recommendation: a yes is read as before.
 */
function yesAgrees(ask: TicketAsk, matched: number): boolean {
  if (ask.recommended === undefined) return true;
  const { option } = ask.recommended;
  const index = ask.options.indexOf(option);
  if (!ask.resolving.includes(index) || ask.closing[index] !== undefined || closingStatus(option, ask.ticket) !== undefined) return false;
  return matched >= 0 ? matched === index : ask.resolving.length === 1;
}

/**
 * BULLPEN-122: Kevin's own words in reply to question `eventId` (in a group topic). They answer it like an option would:
 * a reply that is exactly one of the options is that option; any other reply resolves the blocker only when it is a
 * plain approval, and never closes the ticket unless it is plainly a close option.
 */
export function answerFromReply(db: DatabaseSync, eventId: number, text: string, now: Date): TicketAnswer | undefined {
  const ask = storedTicketAsk(db, eventId);
  const words = text.trim();
  if (ask === undefined || words === '' || !isOpen(db, ask, now) || isWithdrawn(db, ask)) return undefined;
  const index = matchingOption(ask.options, words);
  // A yes that does not agree with the recommendation is saved, not acted on.
  const against = APPROVAL_PATTERN.test(normalize(withoutTicket(words, ask.ticket))) && !yesAgrees(ask, index);
  if (against) return optionAnswer(ask, 'typed', words, undefined, false);
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? words, index, ask.resolving.includes(index));
  // BULLPEN-178: a plain close in Kevin's own words ("Skip it, close it") closes even though it reads hold-like.
  const clearYes = !words.includes('?') && APPROVAL_PATTERN.test(normalize(withoutTicket(words, ask.ticket)));
  // BULLPEN (Kevin, 24 Dec 2026): a question never closes the ticket, so "Close it?" is saved, not acted on.
  const closes = !words.includes('?') && (closingStatus(words, ask.ticket) !== undefined || clearYes);
  return optionAnswer(ask, 'typed', words, undefined, closes);
}

/**
 * BULLPEN (Kevin, 24 Dec 2026): a question is not an answer. A reply with a question mark matches an option only when
 * the option itself is written with one ("Dedicated Unix user?"), so "yes?" or "Close it?" matches nothing.
 */
function matchingOption(options: readonly string[], text: string): number {
  const reply = normalize(text);
  const asked = text.includes('?');
  return options.findIndex((option) => normalize(option) === reply && (!asked || option.includes('?')));
}

/** Closes an ask Kevin never saw, so it cannot take his later typed answers (isAnswered reads this event). */
export function withdrawUnsentAsk(db: DatabaseSync, redactor: Redactor, askEventId: number, ticket: string, result: string): void {
  appendEvent(db, redactor, { actor: BULLPEN_ACTOR, kind: 'ticket_decision', ticket, payload: { askEventId, ticket, source: BULLPEN_ACTOR, result, reason: 'the question did not reach Kevin' } });
}

function latestDecisionResult(db: DatabaseSync, askEventId: number): unknown {
  const decision = db.prepare("SELECT json_extract(payload, '$.result') AS result FROM events WHERE kind = 'ticket_decision' AND json_extract(payload, '$.askEventId') = ? ORDER BY id DESC LIMIT 1").get(askEventId);
  return decision?.['result'];
}

/**
 * BULLPEN-421: Kevin's text is a plain yes ("yes", "ok", "go ahead", "yes POUR-9") once every ticket id is taken out.
 * A question is never one (Kevin, 24 Dec 2026): "yes?" is not.
 */
export function isPlainYes(text: string): boolean {
  return !text.includes('?') && APPROVAL_PATTERN.test(normalize(text.replace(TICKET_ID_PATTERN, ' ')));
}

/** BULLPEN-361: true when Kevin's reply to question `askEventId` was a plain no, saved as a comment, so the question is closed. */
export function wasPlainNo(db: DatabaseSync, askEventId: number, text: string): boolean {
  const ask = storedTicketAsk(db, askEventId);
  return ask !== undefined && latestDecisionResult(db, askEventId) === 'recorded' && PLAIN_NO_PATTERN.test(normalize(withoutTicket(text, ask.ticket)));
}

export interface CommentReask {
  eventId: number;
  ticket: string;
  options: string[];
  approving: number[];
}

/**
 * BULLPEN-361: when Kevin's reply to question `askEventId` was saved only as a comment, asks it again with the same
 * stored question (a new ask event, so its buttons are open) and returns the options that approve without closing.
 * Undefined for any other outcome, when no option approves, or when the question was superseded or is too old to answer.
 */
export function reaskAfterComment(db: DatabaseSync, redactor: Redactor, askEventId: number, now: Date): CommentReask | undefined {
  if (latestDecisionResult(db, askEventId) !== 'recorded') return undefined;
  const stored = db.prepare("SELECT id, ts, project, payload FROM events WHERE id = ? AND kind = 'ask'").get(askEventId);
  const ask = stored === undefined ? undefined : askFromRow(stored);
  if (stored === undefined || ask === undefined) return undefined;
  if (isSuperseded(db, ask) || now.getTime() - Date.parse(ask.askedAt) > TICKET_ASK_OPEN_MS) return undefined;
  const approving = ask.resolving.filter((index) => {
    const option = ask.options[index];
    return option !== undefined && ask.closing[index] === undefined && closingStatus(option, ask.ticket) === undefined;
  });
  if (approving.length === 0) return undefined;
  const project = typeof stored['project'] === 'string' ? stored['project'] : undefined;
  const payload = JSON.parse(String(stored['payload'])) as Record<string, unknown>;
  const eventId = appendEvent(db, redactor, { actor: BULLPEN_ACTOR, kind: 'ask', ticket: ask.ticket, project, payload });
  return { eventId, ticket: ask.ticket, options: ask.options, approving };
}

/**
 * The router's hook: maps Kevin's reply to an open ticket question and applies it. Returns a code-written
 * note for Leon's turn, or undefined. Never throws: a failure is logged and the turn goes on.
 */
export function createTicketAnswerHandler(deps: TicketDecisionDeps): (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined> {
  return async (reply, origin) => {
    if (origin.kind !== 'kevin_telegram') return undefined;
    try {
      const answer = reply.askReply !== undefined
        ? answerFromReply(deps.db, reply.askReply.eventId, reply.text, deps.now())
        : reply.askTap === undefined
          ? answerFromTyped(deps.db, reply.text, deps.now())
          : answerFromTap(deps.db, reply.askTap.eventId, reply.askTap.optionIndex, deps.now());
      if (answer === undefined) return undefined;
      const note = await applyTicketAnswer(deps, origin, answer);
      // Code-written; the only stored datum in it is the ticket id, checked to be a whole id when the question was asked.
      return note === undefined ? undefined : `Bullpen (code, on Kevin's answer): ${note}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', payload: { stage: 'ticket_answer', message } });
      return undefined;
    }
  };
}

// ---- asking --------------------------------------------------------------------------------------------

export interface TicketAskPlan {
  /** The question as sent: it always starts with the ticket id. */
  question: string;
  ticket: string;
  project: string;
  /** Extra fields for the `ask` event payload. */
  payload: Record<string, unknown>;
  /** True when the question waits for the morning brief instead of being sent now. */
  deferred: boolean;
  /** The options as sent, in order (BULLPEN-178 stores the closing marks against them). */
  options: readonly string[];
  fingerprint: string;
  blockerReason: string;
}

export type TicketAskOutcome = { ok: true; plan: TicketAskPlan } | { ok: false; reason: string };

function askedTicketText(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

/**
 * Plans an ask_kevin question about `ticketId`. Refused for a ticket outside the managed projects, and outside
 * Kevin's conversation while an open question about that ticket is still waiting. Outside Kevin's conversation a
 * P2/P3 question is deferred to the morning brief; P0/P1 (the urgent path) and questions in his conversation go now.
 * `replacing` (BULLPEN-193): the open ask this one updates in place on Kevin's screen.
 */
export async function planTicketAsk(
  deps: Pick<TicketDecisionDeps, 'db' | 'projects' | 'now'> & { workbench: Pick<WorkbenchClient, 'getTicketState'> },
  ticketId: string, question: string, options: readonly string[], keepBlocked: readonly string[] | undefined, origin: TurnOrigin,
  closingMarks: readonly ClosingMark[] = [],
  replacing?: number,
): Promise<TicketAskOutcome> {
  let state: TicketState;
  try {
    state = await deps.workbench.getTicketState(ticketId);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return { ok: false, reason: `not sent: could not read ticket ${ticketId.slice(0, 64)} from Workbench (${error.status})` };
  }
  const ticket = (state.ticket.id || ticketId).toUpperCase();
  if (!WHOLE_TICKET_ID.test(ticket)) return { ok: false, reason: 'not sent: the ticket must be a Workbench ticket id such as BULLPEN-62' };
  const project = deps.projects.find((candidate) => candidate.workbenchProject === state.ticket.projectId);
  if (project === undefined) return { ok: false, reason: `not sent: ticket ${ticket} is not in a managed project` };
  // A ticket question is about a blocker: Kevin's answer is bound to it. Other questions go without the ticket field.
  if (state.ticket.status !== BLOCKED_STATUS || state.blocker === undefined) {
    return { ok: false, reason: `not sent: ${ticket} is not blocked; ask without the ticket field` };
  }
  const inConversation = origin.kind === 'kevin_telegram';
  const waiting = openTicketAsks(deps.db, deps.now()).find((ask) => ask.ticket === ticket);
  // BULLPEN-193: asking the same ticket and topic again updates that open question in place: neither refused nor deferred.
  if (!inConversation && waiting !== undefined && waiting.eventId !== replacing) {
    return { ok: false, reason: `not sent: Kevin already has an open question about ${ticket} (ask ${waiting.eventId}); his answer unblocks it in code, and the morning brief repeats it` };
  }
  const deferred = !inConversation && replacing === undefined && state.ticket.priority >= DEFERRED_FROM_PRIORITY;
  // First, always: an id further on can be dropped by plainRefs or stand behind another ticket's.
  const named = new RegExp(`^${escapeRegExp(ticket)}[\\s:]`, 'i').test(question) ? question : `${ticket}: ${question}`;
  const closing = markedClosing(options, closingMarks, keepBlocked ?? [], ticket);
  if (typeof closing === 'string') return { ok: false, reason: `not sent: ${closing}` };
  // BULLPEN-236 (release reviewer on BULLPEN-178): Kevin sees, in code's words, how each marked option closes the ticket.
  const outcomes = closing.map((mark) => `"${options[mark.index] ?? ''}" closes ${ticket} as ${mark.outcome}.`);
  const asked = outcomes.length === 0 ? named : `${named}\n${outcomes.join(' ')}`;
  const fingerprint = askedTicketText(state.ticket);
  const payload: Record<string, unknown> = {
    ticket,
    blockerReason: state.blocker.reason,
    fingerprint,
    resolving: [...new Set([...resolvingOptions(options, ticket, keepBlocked), ...closing.map((mark) => mark.index)])].sort((a, b) => a - b),
    priority: state.ticket.priority,
  };
  if (deferred) payload['deferred'] = true;
  if (closing.length > 0) payload['closing'] = closing;
  return { ok: true, plan: { question: asked, ticket, project: project.name, payload, deferred, options, fingerprint, blockerReason: state.blocker.reason } };
}

const sameLabel = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * BULLPEN-178: Leon's closing marks as option indexes, or why they are refused: each must name one of the options,
 * shown whole on its button (a tap must never close on text Kevin did not see), and not one Leon also kept blocked.
 */
function markedClosing(options: readonly string[], marks: readonly ClosingMark[], keepBlocked: readonly string[], ticket: string): Array<{ index: number; outcome: ClosingStatus }> | string {
  const found: Array<{ index: number; outcome: ClosingStatus }> = [];
  for (const mark of marks) {
    const index = options.findIndex((option) => sameLabel(option, mark.option));
    const option = options[index];
    if (option === undefined) return `closing names "${mark.option.slice(0, 40)}", which is not one of the options`;
    if (keepBlocked.some((kept) => sameLabel(kept, option))) return `"${option}" is both closing and keep_blocked`;
    if (plainRefs(option).trim() !== option.trim()) return `the closing option "${option}" would not be shown whole on its button; reword it`;
    // BULLPEN-236 (release reviewer on BULLPEN-178): a mark never overrides what the option's own words plainly say.
    const said = closingStatus(option, ticket);
    if (said !== undefined && said !== mark.outcome) return `"${option}" says to close as ${said}, not ${mark.outcome}`;
    if (isHoldOption(option) && said === undefined) return `"${option}" reads as a hold, so it cannot close the ticket`;
    found.push({ index, outcome: mark.outcome });
  }
  return found;
}
