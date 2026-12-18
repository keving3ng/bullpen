import { findPrototypeTicket } from '../store/prototypes.js';
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState, WorkbenchClient } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { namedPaths } from '../coordinator/docs-guard.js';
import { isHumanOnlyTicket, isProtectedProject, protectedProjectOfTicket, protectedUnblockRefusal } from '../dispatch-authority.js';
import { isHandoffTicket } from '../handoff-label.js';
import { plainRefs } from '../messaging/plain-refs.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { isTypedByKevin } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';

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
 * - BULLPEN-176: a question with 1 to 3 options gets HANDOFF_OPTION, added in code. Kevin choosing it hands the
 *   ticket off to his foreground agent (src/handoffs.ts, injected as `handOff`): labelled, briefed, never dispatched.
 * - BULLPEN-175: a question about a protected docs project's ticket (kegclaude) may offer CODE_RUN_OPTION, added in
 *   code (offerCodeRun). Kevin choosing it records a single-use code-run grant for that ticket and the paths it names
 *   (src/store/code-run-grants.ts) and moves the ticket to Ready, the one exception to protectedUnblockRefusal.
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

function isHoldOption(label: string): boolean {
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
/** BULLPEN-175: Kevin's buttons on one question, the code-run option included. */
const MAX_OPTIONS_WITH_CODE_RUN = 4;
/** The question text folded into a ticket's acceptance is cut to this many characters. */
const MAX_FOLDED_QUESTION = 200;
/** A typed reply that is a plain approval, after normalisation (lower case, no trailing punctuation, no ticket id). */
const APPROVAL_PATTERN = /^(?:i\s+)?(?:approve|approved)(?:\s+(?:this|it|that))?(?:\s+please)?$|^(?:yes|yep|yeah|ok|okay|go ahead|go for it|do it|lgtm|ship it|sounds good)(?:\s+please)?$/;
const TICKET_ID_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
/** BULLPEN-176: the code-written option that hands the ticket off to Kevin's foreground agent; Leon's own label never does. */
export const HANDOFF_OPTION = 'Hand off to my laptop agent';
/** BULLPEN-176: Kevin's buttons on one question, the hand-off option included. */
const MAX_OPTIONS_WITH_HANDOFF = 4;
/** BULLPEN-175: the code-written option that grants one code run; a label Leon writes himself never grants one. */
export const CODE_RUN_OPTION = 'Allow one code run';
/** A whole ticket id: the only ticket a question may be tied to, so code-written notes can name it as is. */
const WHOLE_TICKET_ID = /^[A-Z][A-Z0-9]*-\d+$/;

export type DecisionWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment'>;

export interface TicketDecisionDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: DecisionWorkbench;
  now: () => Date;
  /**
   * BULLPEN-176: hands the ticket off to Kevin's foreground agent (markHandoff in src/handoffs.ts, wired in src/app.ts).
   * Returns undefined when done, else why not. Absent: the hand-off option is refused.
   */
  handOff?: (ticket: string, why: string) => Promise<string | undefined>;
  /** BULLPEN-175: records a code-run grant (grantCodeRunStart in src/ticket-starts.ts, wired in src/app.ts); absent, none is granted. */
  grantCodeRun?: (input: { ticket: TicketState['ticket']; project: string; paths: string[]; askEventId: number }) => void;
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
  /** BULLPEN-176: HANDOFF_OPTION was added in code (planTicketAsk), so choosing it hands the ticket off. */
  handoff: boolean;
  /** BULLPEN-178: options Leon marked as closing (ask_kevin `closing`), by index, with the outcome they close as. */
  closing: Partial<Record<number, ClosingStatus>>;
  /** BULLPEN-175: CODE_RUN_OPTION was added in code (planTicketAsk), so choosing it grants a code run. */
  codeRun: boolean;
  /** BULLPEN-175: the paths Kevin was shown with the code-run button; the grant records exactly these. */
  codePaths: string[];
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
    handoff: record['handoff'] === true,
    closing: storedClosing(record['closing'], options.length),
    codeRun: record['codeRun'] === true,
    codePaths: Array.isArray(record['codePaths']) ? record['codePaths'].filter((path): path is string => typeof path === 'string') : [],
  };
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
  if (isHandoffTicket(ticket)) return 'the ticket is handed off to Kevin\'s foreground agent';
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

type DecisionResult = 'ready' | ClosingStatus | 'recorded' | 'refused' | 'handoff' | 'code_run';

interface Applied {
  result: DecisionResult;
  reason?: string;
  /** For 'ready': whether the decision was folded into the acceptance (false for protected projects). */
  folded?: boolean;
  /** For 'code_run': the granted paths, and whether Workbench took the move to Ready. */
  paths?: string[];
  movedToReady?: boolean;
}

function recordDecision(deps: TicketDecisionDeps, answer: TicketAnswer, applied: Applied): void {
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'ticket_decision',
    ticket: answer.ask.ticket,
    payload: {
      askEventId: answer.ask.eventId, ticket: answer.ask.ticket, source: answer.source, question: answer.ask.question,
      answer: answer.answer, result: applied.result, reason: applied.reason ?? null,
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
  if (handsOff(answer)) return handOffOnAnswer(deps, state, answer, line);
  if (!answer.resolves) {
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; this answer does not resolve the blocker, so the ticket stays as it is.`);
    return { result: 'recorded' };
  }
  const refusal = grantsCodeRun(answer) ? codeRunRefusal(state, answer, deps) : answerRefusal(state, answer, deps);
  if (refusal !== undefined) {
    const not = answer.closes === undefined ? 'not moved to Ready' : `not closed as ${answer.closes}`;
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; ${not}: ${refusal}.`);
    return { result: 'refused', reason: refusal };
  }
  if (answer.closes !== undefined) return closeTicket(deps, state, answer.closes, line);
  if (grantsCodeRun(answer)) return grantCodeRun(deps, state, answer, line);
  // The answer text may be an option label Leon wrote: never fold it into a protected ticket's spec (Bullpen's own tickets
  // included), whose creator the dispatch gate trusts. There the decision is recorded in the comment only.
  // A first-version prototype ticket is also left as filed: its text is what Kevin's tap approved.
  const isPrototypeFiled = findPrototypeTicket(deps.db, state.ticket.id) !== undefined;
  const fold = !isPrototypeFiled && mayFoldIntoSpec(state, deps.projects);
  const patch = fold
    ? { status: READY_STATUS, blocker: null, acceptance: foldedAcceptance(state.ticket.acceptance, foldedDecision(answer.answer, deps.now())) }
    : { status: READY_STATUS, blocker: null };
  await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, patch);
  // The ticket is Ready now: a failed comment must not report the answer as unapplied.
  try {
    const where = fold ? '' : (isPrototypeFiled ? ' Its acceptance was left as the approved brief wrote it.' : ' The ticket is in a protected project, so its acceptance was left as written.');
    await deps.workbench.comment(state.ticket.id, `${line} Bullpen cleared the blocker and moved the ticket to Ready on Kevin's answer.${where}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', ticket: state.ticket.id, payload: { stage: 'ticket_answer_comment', message } });
  }
  return { result: 'ready', folded: fold };
}

/** BULLPEN-176: Kevin chose the code-written hand-off option of a question that offered it. */
function handsOff(answer: TicketAnswer): boolean {
  return answer.ask.handoff && answer.answer === HANDOFF_OPTION;
}

/**
 * BULLPEN-176: hands the ticket off to Kevin's foreground agent; the ticket keeps its status and blocker. A ticket
 * already handed off, or one whose blocker changed since the question, is left alone.
 */
async function handOffOnAnswer(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer, line: string): Promise<Applied> {
  const refusal = deps.handOff === undefined ? 'hand-offs are not wired'
    : isHandoffTicket(state.ticket) ? 'the ticket is already handed off'
      : !sameBlocker(state, answer.ask.blockerReason, deps.redactor) ? 'its blocker changed since the question was asked' : undefined;
  const failed = refusal ?? await deps.handOff?.(state.ticket.id, `Kevin chose to hand it off on a question about its blocker: ${clip(answer.ask.blockerReason ?? answer.ask.question)}`);
  if (failed !== undefined) {
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; not handed off: ${failed}.`);
    return { result: 'refused', reason: failed };
  }
  return { result: 'handoff' };
}

/** BULLPEN-175: Kevin chose the code-written code-run option of a question that offered it. */
function grantsCodeRun(answer: TicketAnswer): boolean {
  return answer.ask.codeRun && answer.resolves && answer.closes === undefined && answer.answer === CODE_RUN_OPTION;
}

/** The protected docs project a code run may be granted in, or why not (for asking and for Kevin's answer alike). */
function codeRunScope(state: TicketState, projects: readonly ProjectConfig[]): { paths: string[]; project: string } | { refusal: string } {
  const project = projects.find((candidate) => candidate.workbenchProject === state.ticket.projectId);
  if (project === undefined || project.kind !== 'docs' || !isProtectedProject(project)) return { refusal: 'a code run can only be granted on a protected docs-only project\'s ticket' };
  const paths = namedPaths(`${state.ticket.description}\n${state.ticket.acceptance}`);
  if (paths.length === 0) return { refusal: 'the ticket names no file or directory for the code change' };
  return { paths, project: project.name };
}

/** Why Kevin's code-run answer may not grant the run: the general guard (not the protected one) plus the grant's scope. */
function codeRunRefusal(state: TicketState, answer: TicketAnswer, deps: TicketDecisionDeps): string | undefined {
  const refused = unblockRefusal(state, deps.projects);
  if (refused !== undefined) return refused;
  if (!sameBlocker(state, answer.ask.blockerReason, deps.redactor)) return 'its blocker changed since the question was asked';
  const scope = codeRunScope(state, deps.projects);
  if ('refusal' in scope) return scope.refusal;
  // BULLPEN-175: the grant records the paths Kevin was shown; if the ticket's text now names others, the answer is refused.
  return JSON.stringify(scope.paths) === JSON.stringify(answer.ask.codePaths) ? undefined : 'the files its text names changed since the question was asked';
}

/**
 * BULLPEN-175: records the single-use grant for the ticket's text as it reads now, then moves it to Ready. When
 * Workbench refuses the move, the grant stays and Kevin is told the one step left (move the ticket to Ready).
 */
async function grantCodeRun(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer, line: string): Promise<Applied> {
  const scope = codeRunScope(state, deps.projects);
  if ('refusal' in scope) return { result: 'refused', reason: scope.refusal };
  if (deps.grantCodeRun === undefined) return { result: 'refused', reason: 'code-run grants are not wired' };
  deps.grantCodeRun({ ticket: state.ticket, project: scope.project, paths: answer.ask.codePaths, askEventId: answer.ask.eventId });
  let movedToReady = true;
  try {
    await deps.workbench.updateTicket(state.ticket.id, state.ticket.version, { status: READY_STATUS, blocker: null });
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    movedToReady = false;
  }
  const moved = movedToReady ? ' and moved the ticket to Ready' : '; Workbench refused the move to Ready, so Kevin must move it there';
  try {
    await deps.workbench.comment(state.ticket.id, `${line} Bullpen recorded one code run for this ticket only, limited to ${scope.paths.join(', ')}${moved}. Its next run uses it up; later runs are documentation only again.`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', ticket: state.ticket.id, payload: { stage: 'ticket_answer_comment', message } });
  }
  return { result: 'code_run', paths: answer.ask.codePaths, movedToReady };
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
  if (applied.result === 'handoff') return `${ticket} handed off to Kevin's laptop agent: labelled so Bullpen never starts it, with a ready-to-paste brief on the ticket and in his hand-off list (list_handoffs).`;
  if (applied.result === 'code_run') {
    const scope = `one code run allowed, limited to ${(applied.paths ?? []).join(', ')}`;
    return applied.movedToReady === true
      ? `${ticket} moved to Ready with ${scope}; its next run uses it up.`
      : `${ticket}: ${scope}, but Workbench refused the move to Ready. Tell Kevin his one step: move ${ticket} to Ready in Workbench.`;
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  const found = askForTyped(db, openTicketAsks(db, now), text);
  if (found === undefined) return undefined;
  const { ask } = found;
  const reply = normalize(text.replace(new RegExp(`\\b${escapeRegExp(ask.ticket)}\\b`, 'gi'), ' '));
  if (reply === '') return undefined;
  // A generic reply ("yes", "ok", "i approve this", or an option that is one) could answer anything Leon or Bullpen said
  // last, so it counts only when it names the ticket. A specific option ("Dedicated Unix user") needs no id.
  const generic = APPROVAL_PATTERN.test(reply) || /^(?:no|nope)$/.test(reply);
  if (generic && !found.named) return undefined;
  const index = ask.options.findIndex((option) => normalize(option) === reply);
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? reply, index, ask.resolving.includes(index));
  if (!generic) return undefined;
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
 * BULLPEN-122: Kevin's own words in reply to question `eventId` (in a group topic). They answer it like an option would:
 * a reply that is exactly one of the options is that option; any other reply resolves the blocker unless it reads as
 * holding off (the same hold words as options), and never closes the ticket unless it is plainly a close option.
 */
export function answerFromReply(db: DatabaseSync, eventId: number, text: string, now: Date): TicketAnswer | undefined {
  const ask = storedTicketAsk(db, eventId);
  const words = text.trim();
  if (ask === undefined || words === '' || !isOpen(db, ask, now)) return undefined;
  const index = ask.options.findIndex((option) => normalize(option) === normalize(words));
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? words, index, ask.resolving.includes(index));
  // BULLPEN-178: a plain close in Kevin's own words ("Skip it, close it") closes even though it reads hold-like.
  return optionAnswer(ask, 'typed', words, undefined, closingStatus(words, ask.ticket) !== undefined || !isHoldOption(words));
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
  /** The options as sent: BULLPEN-175 adds CODE_RUN_OPTION after Leon's own when a code run is offered, then BULLPEN-176
   *  adds HANDOFF_OPTION last when there is room for it (at most 4 buttons). */
  options: string[];
}

export type TicketAskOutcome = { ok: true; plan: TicketAskPlan } | { ok: false; reason: string };

/**
 * Plans an ask_kevin question about `ticketId`. Refused for a ticket outside the managed projects, and outside
 * Kevin's conversation while an open question about that ticket is still waiting. Outside Kevin's conversation a
 * P2/P3 question is deferred to the morning brief; P0/P1 (the urgent path) and questions in his conversation go now.
 */
export async function planTicketAsk(
  deps: Pick<TicketDecisionDeps, 'db' | 'projects' | 'now'> & { workbench: Pick<WorkbenchClient, 'getTicketState'> },
  ticketId: string, question: string, options: readonly string[], keepBlocked: readonly string[] | undefined, origin: TurnOrigin,
  closingMarks: readonly ClosingMark[] = [],
  offerCodeRun = false,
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
  // BULLPEN-176: a handed-off ticket is in Kevin's hand-off list, never asked about one by one.
  if (isHandoffTicket(state.ticket)) return { ok: false, reason: `not sent: ${ticket} is handed off to Kevin's laptop agent; it is in his hand-off list (list_handoffs)` };
  const inConversation = origin.kind === 'kevin_telegram';
  const waiting = openTicketAsks(deps.db, deps.now()).find((ask) => ask.ticket === ticket);
  if (!inConversation && waiting !== undefined) {
    return { ok: false, reason: `not sent: Kevin already has an open question about ${ticket} (ask ${waiting.eventId}); his answer unblocks it in code, and the morning brief repeats it` };
  }
  const deferred = !inConversation && state.ticket.priority >= DEFERRED_FROM_PRIORITY;
  // First, always: an id further on can be dropped by plainRefs or stand behind another ticket's.
  const named = new RegExp(`^${escapeRegExp(ticket)}[\\s:]`, 'i').test(question) ? question : `${ticket}: ${question}`;
  // BULLPEN-176: the hand-off button is added here, in code, never resolving the blocker; an open question gets none.
  // BULLPEN-175: so is the code-run button, only where a grant could be recorded; it always resolves the blocker.
  const own = options.filter((option) => !sameLabel(option, HANDOFF_OPTION) && !sameLabel(option, CODE_RUN_OPTION));
  const closing = markedClosing(own, closingMarks, keepBlocked ?? []);
  if (typeof closing === 'string') return { ok: false, reason: `not sent: ${closing}` };
  let shown = named;
  let codePaths: string[] = [];
  if (offerCodeRun) {
    const scope = codeRunScope(state, deps.projects);
    if ('refusal' in scope) return { ok: false, reason: `not sent: ${scope.refusal}` };
    if (own.length >= MAX_OPTIONS_WITH_CODE_RUN) return { ok: false, reason: `not sent: with offer_code_run, give at most ${MAX_OPTIONS_WITH_CODE_RUN - 1} options; Bullpen adds "${CODE_RUN_OPTION}"` };
    // Kevin sees exactly what his tap grants: the same paths grantCodeRun records (the ticket's text then must still match).
    codePaths = scope.paths;
    shown = `${named}\n"${CODE_RUN_OPTION}" lets its next run alone change code under: ${scope.paths.join(', ')}.`;
  }
  const withCodeRun = offerCodeRun ? [...own, CODE_RUN_OPTION] : own;
  const offerHandoff = own.length > 0 && withCodeRun.length < MAX_OPTIONS_WITH_HANDOFF;
  const asked = offerHandoff ? [...withCodeRun, HANDOFF_OPTION] : withCodeRun;
  const payload: Record<string, unknown> = {
    ticket,
    blockerReason: state.blocker.reason,
    resolving: [...new Set([...resolvingOptions(own, ticket, keepBlocked), ...closing.map((mark) => mark.index), ...(offerCodeRun ? [own.length] : [])])].sort((a, b) => a - b),
    priority: state.ticket.priority,
  };
  if (deferred) payload['deferred'] = true;
  if (offerHandoff) payload['handoff'] = true;
  if (offerCodeRun) {
    payload['codeRun'] = true;
    payload['codePaths'] = codePaths;
  }
  if (closing.length > 0) payload['closing'] = closing;
  return { ok: true, plan: { question: shown, ticket, project: project.name, payload, deferred, options: asked } };
}

const sameLabel = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * BULLPEN-178: Leon's closing marks as option indexes, or why they are refused: each must name one of the options,
 * shown whole on its button (a tap must never close on text Kevin did not see), and not one Leon also kept blocked.
 */
function markedClosing(options: readonly string[], marks: readonly ClosingMark[], keepBlocked: readonly string[]): Array<{ index: number; outcome: ClosingStatus }> | string {
  const found: Array<{ index: number; outcome: ClosingStatus }> = [];
  for (const mark of marks) {
    const index = options.findIndex((option) => sameLabel(option, mark.option));
    const option = options[index];
    if (option === undefined) return `closing names "${mark.option.slice(0, 40)}", which is not one of the options`;
    if (keepBlocked.some((kept) => sameLabel(kept, option))) return `"${option}" is both closing and keep_blocked`;
    if (plainRefs(option).trim() !== option.trim()) return `the closing option "${option}" would not be shown whole on its button; reword it`;
    found.push({ index, outcome: mark.outcome });
  }
  return found;
}
