import { NEXT_AGENT_NOTE } from '../clients/comment-parts.js';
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
import { kevinAnswerOf, whenOnKevinsList } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import type { Redactor } from '../store/redact.js';
import type { Recommendation } from './recommended-option.js';
import { isTypedByKevin } from './turn-context.js';
import { isGoAhead } from './kevin-words.js';
import type { TurnOrigin } from './turn-context.js';
import { closeWithRecord, securityCloseRefusal } from './ticket-close.js';
import { waitsForSecondAgent, waitsOnSecondCheck } from '../second-agent.js';
import type { ClosingStatus } from './ticket-close.js';
import { isForegroundHandoff } from '../reroute/label.js';
import { isWithdrawnButton } from '../messaging/withdrawn-buttons.js';
import { liftHold, placeHold } from '../holds.js';
import type { KevinDecisionRecorder } from '../kevin-decision-record.js';
import { writeLifted } from '../kevin-hold.js';
import { activeHold } from '../store/holds.js';

const KEVIN_ACTOR = 'kevin';
const BULLPEN_ACTOR = 'bullpen';
const BLOCKED_STATUS = 'blocked';
const READY_STATUS = 'ready';
export const UNBLOCKABLE_OWNERS: readonly string[] = ['agent', 'user'];
export const TICKET_ASK_OPEN_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFERRED_FROM_PRIORITY = 2;
export const MAX_BRIEF_DECISIONS = 8;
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

export type { ClosingStatus };
const CLOSE_TARGET = String.raw`(?:it|this|this\s+ticket|the\s+ticket|TICKET_ID)`;
const CLOSE_CANCELLED_CLAUSE = new RegExp(String.raw`^(?:cancel\s+(?:it|the\s+ticket|this\s+ticket|TICKET_ID)|drop\s+(?:the|this)\s+ticket|won'?t\s*(?:do|fix)|wontfix|close\s+(?:${CLOSE_TARGET}\s+)?as\s+(?:cancell?ed|duplicate|obsolete|won'?t\s*do))$`, 'i');
const CLOSE_DONE_CLAUSE = new RegExp(String.raw`^(?:close(?:\s+${CLOSE_TARGET})?(?:\s+as\s+done)?|done|mark\s+(?:${CLOSE_TARGET}\s+)?(?:as\s+)?(?:done|complete|completed|finished))$`, 'i');
const ACCEPTANCE_CLAUSE = /^accept(?:\s+(?:it|this|as\s+is|(?:the\s+)?(?:doc|design|result|change|work)(?:\s+on\s+main|\s+as\s+is)?))?$/i;
const KEEP_CLAUSE = /^keep\s+(?:as\s+is|it|this|(?:the|this|our|my|current)\s+[a-z'-]+(?:\s+[a-z'-]+)?)(?:\s+as\s+(?:is|it\s+is))?$/i;
const KEEP_HOLD_WORDS = /\b(?:open|blocked|going|waiting|pending|hold|trying|ticket|later)\b/i;
const SKIP_CLAUSE = /^skip\s+(?:it|this(?:\s+(?:one|ticket|post|article|item|task|page|change|idea|feature|story))?)$/i;
const BARE_CLOSE_CLAUSE = new RegExp(String.raw`^close(?:\s+${CLOSE_TARGET})?$`, 'i');
const MENTIONS_CLOSING = /\b(?:close|cancel|wontfix|won'?t\s*(?:do|fix))\b|\bmark\b.*\b(?:done|complete|completed|finished)\b/i;

function clauses(text: string): string[] {
  return text.split(/[,;.:]+/).map((part) => part.trim().replace(/^(?:and|then|and\s+then)\s+/i, '').trim()).filter((part) => part !== '');
}

type ClauseKind = ClosingStatus | 'close' | 'keep';

function clauseKind(clause: string, ticket: string): ClauseKind | undefined {
  const own = clause.replace(new RegExp(String.raw`\b${escapeRegExp(ticket)}\b`, 'gi'), 'TICKET_ID');
  if (KEEP_CLAUSE.test(own) && !KEEP_HOLD_WORDS.test(own)) return 'keep';
  if (SKIP_CLAUSE.test(own) || CLOSE_CANCELLED_CLAUSE.test(own)) return 'cancelled';
  if (BARE_CLOSE_CLAUSE.test(own)) return 'close';
  if (CLOSE_DONE_CLAUSE.test(own)) return 'done';
  return undefined;
}

const NOT_CLOSING_FIRST_WORDS: readonly string[] = ['no', 'nope', 'not', 'never', "don't", 'dont', 'leave', 'hold', 'wait', 'maybe', 'unsure', 'undecided', 'reopen'];
const NEGATED_CLOSE_PATTERN = /\b(?:not|don'?t|never|do\s+not)\s+(?:close|cancel|drop|mark)\b/i;

export function closingStatus(label: string, ticket: string): ClosingStatus | undefined {
  const text = label.trim().replace(/[\s.!]+$/, '');
  const named = text.match(TICKET_ID_PATTERN) ?? [];
  if (named.some((id) => id.toUpperCase() !== ticket.toUpperCase())) return undefined;
  const first = firstWord(text);
  if (/^(?:won'?t\s*(?:do|fix)|wontfix)$/i.test(text)) return 'cancelled';
  if (NOT_CLOSING_FIRST_WORDS.includes(first) || NEGATED_CLOSE_PATTERN.test(text) || HOLD_PHRASE_PATTERN.test(text)) return undefined;
  const kinds = clauses(text).filter((clause) => !ACCEPTANCE_CLAUSE.test(clause)).map((clause) => clauseKind(clause, ticket));
  if (kinds.length === 0 || kinds.includes(undefined)) return undefined;
  const orders = new Set(kinds.filter((kind): kind is ClosingStatus => kind === 'done' || kind === 'cancelled'));
  if (orders.size > 1) return undefined;
  const [order] = [...orders];
  if (order !== undefined) return order;
  if (!kinds.includes('close')) return undefined;
  return kinds.includes('keep') ? 'cancelled' : 'done';
}
const MAX_FOLDED_QUESTION = 200;
export const HANDOFF_OPTION = 'Hand off to my laptop agent';
const HANDED_OFF = "the ticket is handed off to Kevin's laptop agent";
const APPROVAL_PATTERN = /^(?:i\s+)?(?:approve|approved)(?:\s+(?:this|it|that))?(?:\s+please)?$|^(?:yes|yep|yeah|ok|okay|go ahead|go for it|do it|lgtm|ship it|sounds good)(?:\s+please)?$/;
const PLAIN_NO_PATTERN = /^(?:no|nope)$/;
const DECLINING_OPTION = /^(?:no|nope|nah|not|never|don['’]?t|do not)\b/i;
const TICKET_ID_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const WHOLE_TICKET_ID = /^[A-Z][A-Z0-9]*-\d+$/;

export type DecisionWorkbench = Pick<WorkbenchClient, 'getTicketState' | 'updateTicket' | 'comment' | 'listProjects' | 'kevinHold'>;

export interface TicketDecisionDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: DecisionWorkbench;
  now: () => Date;
  handOff?: (ticket: string, why: string, tapped: boolean) => Promise<string | undefined>;
  recordKevinDecision?: KevinDecisionRecorder;
}

export interface TicketAsk {
  eventId: number;
  ticket: string;
  question: string;
  options: string[];
  resolving: number[];
  blockerReason: string | undefined;
  deferred: boolean;
  askedAt: string;
  closing: Partial<Record<number, ClosingStatus>>;
  recommended: Recommendation | undefined;
  offersHandoff: boolean;
}

export interface ClosingMark {
  option: string;
  outcome: ClosingStatus;
}

export interface TicketAnswer {
  ask: TicketAsk;
  source: 'tap' | 'typed';
  answer: string;
  resolves: boolean;
  closes?: ClosingStatus;
}

export function resolvingOptions(options: readonly string[], ticket: string, keepBlocked: readonly string[] = []): number[] {
  const kept = new Set(keepBlocked.map((label) => label.trim().toLowerCase()));
  return options.flatMap((label, index) => {
    if (kept.has(label.trim().toLowerCase())) return [];
    if (closingStatus(label, ticket) !== undefined) return [index];
    return MENTIONS_CLOSING.test(label) || isHoldOption(label) ? [] : [index];
  });
}

function optionAnswer(ask: TicketAsk, source: TicketAnswer['source'], option: string, index: number | undefined, resolves: boolean): TicketAnswer {
  const shownWhole = plainRefs(option).trim() === option.trim();
  const rawMark = index === undefined ? undefined : ask.closing[index];
  const marked = rawMark !== undefined && (!isHoldOption(option) || closingStatus(option, ask.ticket) !== undefined) ? rawMark : undefined;
  const closes = !resolves ? undefined : marked ?? (shownWhole ? closingStatus(option, ask.ticket) : undefined);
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
    offersHandoff: record['offersHandoff'] === true,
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

export function storedTicketAsk(db: DatabaseSync, eventId: number): TicketAsk | undefined {
  const row = db.prepare("SELECT id, ts, payload FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  return row === undefined ? undefined : askFromRow(row);
}

export function isAnswered(db: DatabaseSync, eventId: number): boolean {
  const row = db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'ticket_decision' AND json_extract(payload, '$.askEventId') = ?").get(eventId);
  return row !== undefined;
}

export function isSuperseded(db: DatabaseSync, ask: TicketAsk): boolean {
  const row = db.prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'ask' AND ticket = ?").get(ask.ticket);
  return Number(row?.['id'] ?? 0) !== ask.eventId;
}

function isOpen(db: DatabaseSync, ask: TicketAsk, now: Date): boolean {
  if (now.getTime() - Date.parse(ask.askedAt) > TICKET_ASK_OPEN_MS) return false;
  return !isAnswered(db, ask.eventId) && !isSuperseded(db, ask);
}

export function openTicketAsks(db: DatabaseSync, now: Date): TicketAsk[] {
  const since = new Date(now.getTime() - TICKET_ASK_OPEN_MS).toISOString();
  const rows = db.prepare("SELECT id, ts, payload FROM events WHERE kind = 'ask' AND ticket IS NOT NULL AND ts >= ? ORDER BY id ASC").all(since);
  return rows.flatMap((row) => {
    const ask = askFromRow(row);
    return ask !== undefined && isOpen(db, ask, now) ? [ask] : [];
  });
}

export function unblockRefusal(state: TicketState, projects: readonly ProjectConfig[]): string | undefined {
  const { ticket, blocker } = state;
  if (!projects.some((project) => project.workbenchProject === ticket.projectId)) return 'the ticket is not in a managed project';
  if (isHumanOnlyTicket(ticket)) return 'the ticket is labelled human-step or human-only';
  if (isForegroundHandoff(ticket)) return HANDED_OFF;
  if (ticket.status !== BLOCKED_STATUS) return 'the ticket is not blocked';
  const owner = blocker?.resolutionOwner?.trim().toLowerCase();
  if (owner === undefined || !UNBLOCKABLE_OWNERS.includes(owner)) return 'its blocker is not for the agent or Kevin to resolve';
  return undefined;
}

export function closeRefusal(state: TicketState, projects: readonly ProjectConfig[]): string | undefined {
  const { ticket, blocker } = state;
  if (!projects.some((project) => project.workbenchProject === ticket.projectId)) return 'the ticket is not in a managed project';
  if (ticket.status !== BLOCKED_STATUS) return 'the ticket is not blocked';
  const owner = blocker?.resolutionOwner?.trim().toLowerCase();
  if (owner === undefined || !UNBLOCKABLE_OWNERS.includes(owner)) return 'its blocker is not for the agent or Kevin to resolve';
  return securityCloseRefusal(ticket);
}

export function releaseRefusal(state: TicketState, projects: readonly ProjectConfig[]): string | undefined {
  return unblockRefusal(state, projects) ?? protectedUnblockRefusal(state.ticket, projects);
}

function clip(text: string): string {
  return text.length > MAX_FOLDED_QUESTION ? `${text.slice(0, MAX_FOLDED_QUESTION - 1)}…` : text;
}

function foldedDecision(answer: string, now: Date): string {
  return `Kevin's decision (Telegram, ${now.toISOString().slice(0, 10)}): "${clip(answer)}".`;
}

function decisionLine(ask: TicketAsk, answer: string, now: Date): string {
  return `Kevin's decision (Telegram, ${now.toISOString().slice(0, 10)}): asked "${clip(ask.question)}"; answer "${clip(answer)}".`;
}

function foldedAcceptance(acceptance: string, line: string): string {
  return acceptance.trim() === '' ? line : `${acceptance.trimEnd()}\n\n${line}`;
}

type DecisionResult = 'ready' | ClosingStatus | 'recorded' | 'refused' | 'handed_off';

interface Applied {
  result: DecisionResult;
  reason?: string;
  folded?: boolean;
  foldedFingerprint?: string;
  note?: string;
  unrecorded?: string | undefined;
  isDecision?: boolean;
}

function recordDecision(deps: TicketDecisionDeps, answer: TicketAnswer, applied: Applied): void {
  appendEvent(deps.db, deps.redactor, {
    actor: KEVIN_ACTOR,
    kind: 'ticket_decision',
    ticket: answer.ask.ticket,
    payload: {
      askEventId: answer.ask.eventId, ticket: answer.ask.ticket, source: answer.source, question: answer.ask.question,
      answer: answer.answer, result: applied.result, reason: applied.reason ?? null,
      foldedFingerprint: applied.foldedFingerprint ?? null, isDecision: applied.isDecision ?? true,
    },
  });
}

export function sameBlocker(state: TicketState, storedReason: string | undefined, redactor: Redactor): boolean {
  const live = state.blocker?.reason;
  return storedReason !== undefined && live !== undefined && redactor.redact(live) === storedReason;
}

export function changedSinceAsked(db: DatabaseSync, state: TicketState, redactor: Redactor): boolean {
  const row = db.prepare("SELECT id, ts, payload FROM events WHERE kind = 'ask' AND ticket = ? ORDER BY id DESC LIMIT 1").get(state.ticket.id);
  const ask = row === undefined ? undefined : askFromRow(row);
  return ask !== undefined && !sameBlocker(state, ask.blockerReason, redactor);
}

function answerRefusal(state: TicketState, answer: TicketAnswer, deps: TicketDecisionDeps): string | undefined {
  const refused = answer.closes === undefined ? releaseRefusal(state, deps.projects) : closeRefusal(state, deps.projects);
  if (refused !== undefined) return refused;
  if (!sameBlocker(state, answer.ask.blockerReason, deps.redactor)) {
    return 'its blocker changed since the question was asked';
  }
  return undefined;
}

const FILE_ELSEWHERE_PATTERN = /^file (?:it|this|the ticket) in ([a-z0-9][a-z0-9_-]*)(?: instead)?[.!]?$/i;
const WORK_HERE_PATTERN = /^(?:build|do|keep|file) (?:it|this|the ticket) here(?: instead)?[.!]?$/i;
const ELSEWHERE_HOLD_MARK = 'filed elsewhere: ';

export function liftElsewhereHold(db: DatabaseSync, redactor: Redactor, ticket: string, now: Date): boolean {
  const hold = activeHold(db, ticket, now);
  if (hold?.setBy !== 'leon' || !hold.reason.startsWith(ELSEWHERE_HOLD_MARK)) return false;
  return liftHold(db, redactor, ticket, 'leon', now) !== undefined;
}

interface Elsewhere {
  name: string;
  managed: boolean;
}

async function elsewhereProject(deps: TicketDecisionDeps, ownProject: string, answer: string): Promise<Elsewhere | undefined> {
  const target = FILE_ELSEWHERE_PATTERN.exec(answer.trim())?.[1]?.toLowerCase();
  if (target === undefined) return undefined;
  const isTarget = (name: string): boolean => name.toLowerCase() === target;
  const managed = deps.projects.find((each) => isTarget(each.name) || isTarget(each.workbenchProject));
  if (managed !== undefined) return managed.workbenchProject === ownProject ? undefined : { name: managed.name, managed: true };
  const listed = (await deps.workbench.listProjects()).find((each) => isTarget(each.id) || isTarget(each.name));
  return listed === undefined || listed.id === ownProject ? undefined : { name: listed.name, managed: false };
}

async function holdElsewhere(deps: TicketDecisionDeps, ticket: string, answer: TicketAnswer, target: Elsewhere): Promise<Applied> {
  if (activeHold(deps.db, ticket, deps.now()) === undefined) {
    placeHold(deps.db, deps.redactor, { ticket, reason: `${ELSEWHERE_HOLD_MARK}Kevin said to file it in ${target.name}`, actor: 'leon', until: undefined, now: deps.now() });
  }
  const held = `${ticket} is on hold, so it is not started again where it is.`;
  await deps.workbench.comment(ticket, `${decisionLine(answer.ask, answer.answer, deps.now())} Recorded by Bullpen; ${held}`, NEXT_AGENT_NOTE);
  const note = target.managed
    ? `${held} File it in ${target.name} with create_ticket, then tell Kevin in one line.`
    : `${target.name} is not a Bullpen project, so it cannot be filed there. ${held} Tell Kevin both in one plain line.`;
  return { result: 'recorded', note };
}

const MAX_RECORDED_QUESTION = 500;
const MAX_RECORDED_CHOICES = 300;

const REFUSAL_OPENING = /^(?:(?:no|nope|nah)(?:\s*[,;:.!\-–—]|\s+(?:way|thanks|thank you|don['’]?t|do not|not|keep|leave)\b)|(?:never|don['’]?t|do not|not now|not yet|hold off)\b)/i;
const REFUSAL_UNDONE = /\b(?:no|any) (?:problems?|objections?|worries|concerns?|issues?|idea)\b|\b(?:never\s?mind|not sure|unsure|maybe)\b|\b(?:don['’]?t|do not) (?:know|care|mind|worry|wait|hold|stop|pause|delay)\b/i;

function refusesInHisWords(words: string): boolean {
  const said = normalize(words);
  if (words.includes('?') || !REFUSAL_OPENING.test(said) || REFUSAL_UNDONE.test(said)) return false;
  return !said.split(/[,;:.!–—]+|\s-+\s|\b(?:but|and|then)\b/).some((part) => isGoAhead(part));
}

function isDecision({ ask, answer }: TicketAnswer): boolean {
  return clearlyAnswers(ask, answer, yesMeansOne(ask)) || refusesInHisWords(withoutTicket(answer, ask.ticket));
}

const NOT_A_DECISION = "It is not recorded as Kevin's decision, so the release review will not count it.";

function recordedQuestion({ question, options, recommended }: TicketAsk): string {
  const offered = options.length === 0 ? '' : ` Offered: ${options.map((option) => `"${option}"`).join(', ')}.`;
  const advised = recommended === undefined ? '' : ` Recommended: "${recommended.option}".`;
  const choices = `${offered}${advised}`;
  if (choices.length > MAX_RECORDED_CHOICES) return question;
  const room = MAX_RECORDED_QUESTION - choices.length;
  return `${question.length > room ? `${question.slice(0, room - 1)}…` : question}${choices}`;
}

async function writeAnswer(deps: TicketDecisionDeps, answer: TicketAnswer, said: OffKevinList | undefined): Promise<Applied> {
  const state = await deps.workbench.getTicketState(answer.ask.ticket);
  if (!deps.projects.some((project) => project.workbenchProject === state.ticket.projectId)) {
    return { result: 'refused', reason: 'the ticket is not in a managed project' };
  }
  if (!sameBlocker(state, answer.ask.blockerReason, deps.redactor) || !isDecision(answer)) {
    return { ...await resolveAnswer(deps, state, answer, said), unrecorded: NOT_A_DECISION, isDecision: false };
  }
  const closes = answer.resolves && answer.closes !== undefined && answerRefusal(state, answer, deps) === undefined;
  const record = async (): Promise<string | undefined> => deps.recordKevinDecision?.(state.ticket.id, recordedQuestion(answer.ask), answer.answer, closes);
  if (closes) {
    const unrecorded = await record();
    return { ...await resolveAnswer(deps, state, answer, said), unrecorded };
  }
  const applied = await resolveAnswer(deps, state, answer, said);
  return { ...applied, unrecorded: await record() };
}

async function resolveAnswer(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer, said: OffKevinList | undefined): Promise<Applied> {
  const elsewhere = await elsewhereProject(deps, state.ticket.projectId, answer.answer);
  if (elsewhere !== undefined) return holdElsewhere(deps, state.ticket.id, answer, elsewhere);
  const line = decisionLine(answer.ask, answer.answer, deps.now());
  if (answer.ask.offersHandoff && answer.answer === HANDOFF_OPTION) return handOffOnAnswer(deps, state, answer, line);
  if (!answer.resolves) {
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; this answer does not resolve the blocker, so the ticket stays as it is.`, NEXT_AGENT_NOTE);
    return { result: 'recorded' };
  }
  const refusal = answerRefusal(state, answer, deps);
  if (refusal !== undefined) {
    const not = answer.closes === undefined ? 'not moved to Ready' : `not closed as ${answer.closes}`;
    await deps.workbench.comment(state.ticket.id, `${line} Recorded by Bullpen; ${not}: ${refusal}.`, NEXT_AGENT_NOTE);
    return { result: 'refused', reason: refusal };
  }
  if (answer.closes !== undefined) return closeTicket(deps, state, answer, answer.closes, said);
  const isPrototypeFiled = findPrototypeTicket(deps.db, state.ticket.id) !== undefined;
  const fold = !isPrototypeFiled && mayFoldIntoSpec(state, deps.projects);
  const foldedText = fold ? foldedAcceptance(state.ticket.acceptance, foldedDecision(answer.answer, deps.now())) : undefined;
  const patch = foldedText !== undefined
    ? { status: READY_STATUS, blocker: null, acceptance: foldedText }
    : { status: READY_STATUS, blocker: null };
  await writeLifted(deps.workbench, state, (version) => deps.workbench.updateTicket(state.ticket.id, version, { ...patch, ...whenOnKevinsList(state, said) }));
  const project = deps.projects.find((each) => each.workbenchProject === state.ticket.projectId);
  const switched = project !== undefined && letsRunsChangeCode(answer.answer)
    && recordCodeLifecycle(deps.db, deps.projects, isProtectedProject, project.name, state.ticket.id, answer.answer, answer.ask.blockerReason, deps.now());
  try {
    const where = fold ? '' : (isPrototypeFiled ? ' Its acceptance was left as the approved brief wrote it.' : ' The ticket is in a protected project, so its acceptance was left as written.');
    const lifecycle = switched ? ` ${project.name} runs now follow the normal code lifecycle and may change code and tests.` : '';
    await deps.workbench.comment(state.ticket.id, `${line} Bullpen cleared the blocker and moved the ticket to Ready on Kevin's answer.${where}${lifecycle}`, NEXT_AGENT_NOTE);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', ticket: state.ticket.id, payload: { stage: 'ticket_answer_comment', message } });
  }
  const foldedFingerprint = foldedText === undefined
    ? undefined
    : askedTicketText({ title: state.ticket.title, description: state.ticket.description, acceptance: foldedText });
  return { result: 'ready', folded: fold, foldedFingerprint };
}

async function handOffOnAnswer(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer, line: string): Promise<Applied> {
  const ticket = state.ticket.id;
  const refusal = handoffRefusal(deps, state, answer) ?? await deps.handOff?.(ticket, `Kevin chose this when asked: ${clip(answer.ask.question)}`, answer.source === 'tap');
  if (refusal !== undefined) {
    await deps.workbench.comment(ticket, `${line} Recorded by Bullpen; not handed off: ${refusal}.`, NEXT_AGENT_NOTE);
    return { result: 'refused', reason: refusal, note: `${ticket}: the answer was recorded, but the ticket was not handed off (${refusal}).` };
  }
  return { result: 'handed_off', note: `${ticket} is handed off to Kevin's laptop agent, and Bullpen will not start it. Tell him in one line: send /handoffs ${ticket} for the brief to paste.` };
}

function handoffRefusal(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer): string | undefined {
  if (deps.handOff === undefined) return 'hand-offs are not set up';
  if (isForegroundHandoff(state.ticket)) return 'it is already handed off';
  return sameBlocker(state, answer.ask.blockerReason, deps.redactor) ? undefined : 'its blocker changed since the question was asked';
}

async function closeTicket(deps: TicketDecisionDeps, state: TicketState, answer: TicketAnswer, status: ClosingStatus, said: OffKevinList | undefined): Promise<Applied> {
  const line = decisionLine(answer.ask, answer.answer, deps.now());
  await closeWithRecord(deps, state, { status, actor: 'kevin', reason: clip(answer.answer), offKevinList: said }, line);
  return { result: status };
}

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

function changedDespiteFailure(deps: TicketDecisionDeps, ticket: string, lifted: boolean): string {
  if (activeHold(deps.db, ticket, deps.now()) !== undefined) return 'the ticket is on hold, and the answer may not be recorded in Workbench';
  return lifted ? 'the hold on it was lifted, and nothing else was changed' : 'nothing more was changed';
}

export async function applyTicketAnswer(deps: TicketDecisionDeps, origin: TurnOrigin, answer: TicketAnswer): Promise<string | undefined> {
  const said = kevinAnswerOf(deps.redactor, origin, answer.answer);
  if (!isTypedByKevin(origin) || said === undefined) return undefined;
  if (isAnswered(deps.db, answer.ask.eventId)) return undefined;
  const { ticket } = answer.ask;
  const lifted = (answer.resolves || WORK_HERE_PATTERN.test(answer.answer.trim())) && liftElsewhereHold(deps.db, deps.redactor, ticket, deps.now());
  let applied: Applied;
  try {
    applied = await writeAnswer(deps, answer, said);
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return `${ticket}: Bullpen could not apply Kevin's answer (Workbench ${error.status}); ${changedDespiteFailure(deps, ticket, lifted)}.`;
  }
  recordDecision(deps, answer, applied);
  const note = applied.note ?? noteFor(answer, applied);
  return applied.unrecorded === undefined ? note : `${note} ${applied.unrecorded}`;
}

export function answerFromTap(db: DatabaseSync, eventId: number, index: number, now: Date): TicketAnswer | undefined {
  const ask = storedTicketAsk(db, eventId);
  const option = ask?.options[index];
  if (ask === undefined || option === undefined || !isOpen(db, ask, now)) return undefined;
  return optionAnswer(ask, 'tap', option, index, ask.resolving.includes(index));
}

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

export function askNoticeRef(eventId: number): string {
  return `ask:${eventId}`;
}

function briefDeliveredAt(db: DatabaseSync, ask: TicketAsk): string | undefined {
  const row = db.prepare("SELECT MAX(ts) AS ts FROM notices WHERE ref = ? AND sent = 1").get(askNoticeRef(ask.eventId));
  return row?.['ts'] === null || row?.['ts'] === undefined ? undefined : String(row['ts']);
}

const LATER_TURN_OR_ASK = "((kind = 'message' AND actor IN ('kevin', 'system')) OR (kind = 'ask' AND actor = 'leon'))";

function isLastLeonWord(db: DatabaseSync, ask: TicketAsk): boolean {
  if (ask.deferred) {
    const delivered = briefDeliveredAt(db, ask);
    if (delivered === undefined) return false;
    return db.prepare(`SELECT 1 AS hit FROM events WHERE ts > ? AND ${LATER_TURN_OR_ASK} LIMIT 1`).get(delivered) === undefined;
  }
  return db.prepare(`SELECT 1 AS hit FROM events WHERE id > ? AND ${LATER_TURN_OR_ASK} LIMIT 1`).get(ask.eventId) === undefined;
}

export function latestAskIds(db: DatabaseSync): number[] {
  const rows = db.prepare("SELECT id FROM events WHERE kind = 'ask' AND actor = 'leon' AND json_extract(payload, '$.deferred') IS NOT 1 AND json_extract(payload, '$.word') IS NULL AND id > COALESCE((SELECT MAX(id) FROM events WHERE kind = 'message' AND actor IN ('kevin', 'system')), 0) ORDER BY id DESC").all();
  return rows.map((row) => Number(row['id'])).filter((eventId) => !isWithdrawnButton(db, `${askNoticeRef(eventId)}:0`));
}

export function asksSinceKevinSpoke(db: DatabaseSync, now: Date): TicketAsk[] {
  return openTicketAsks(db, now).filter((ask) => !isWithdrawn(db, ask) && isLastLeonWord(db, ask));
}

function askForTyped(db: DatabaseSync, asks: TicketAsk[], text: string): { ask: TicketAsk; named: boolean } | undefined {
  const named = new Set((text.match(TICKET_ID_PATTERN) ?? []).map((id) => id.toUpperCase()));
  const matching = asks.filter((ask) => named.has(ask.ticket.toUpperCase()));
  if (named.size > 0) return matching.length === 1 && named.size === 1 && matching[0] !== undefined ? { ask: matching[0], named: true } : undefined;
  const only = asks.length === 1 ? asks[0] : undefined;
  return only !== undefined && isLastLeonWord(db, only) ? { ask: only, named: false } : undefined;
}

export function answerFromTyped(db: DatabaseSync, text: string, now: Date): TicketAnswer | undefined {
  const found = askForTyped(db, openTicketAsks(db, now).filter((ask) => !isWithdrawn(db, ask)), text);
  if (found === undefined) return undefined;
  const { ask } = found;
  const reply = normalize(withoutTicket(text, ask.ticket));
  if (reply === '') return undefined;
  const generic = APPROVAL_PATTERN.test(reply) || PLAIN_NO_PATTERN.test(reply);
  if (generic && !found.named) return undefined;
  if (yesLeavesChoiceOpen(ask, text)) return undefined;
  const index = matchingOption(ask.options, withoutTicket(text, ask.ticket));
  if (APPROVAL_PATTERN.test(reply) && !yesAgrees(ask, index)) return undefined;
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? reply, index, ask.resolving.includes(index));
  if (PLAIN_NO_PATTERN.test(reply) && !text.includes('?')) return { ask, source: 'typed', answer: text.trim(), resolves: false };
  if (!generic || text.includes('?')) return undefined;
  if (ask.options.length === 0) return { ask, source: 'typed', answer: text.trim(), resolves: true };
  const only = ask.resolving.length === 1 ? ask.resolving[0] : undefined;
  const option = only === undefined ? undefined : ask.options[only];
  if (option === undefined) return undefined;
  const mapped = optionAnswer(ask, 'typed', option, only, true);
  return mapped.closes === undefined ? mapped : undefined;
}

export interface KevinReply {
  text: string;
  askTap?: { eventId: number; optionIndex: number };
  askReply?: { eventId: number };
}

function yesAgrees(ask: Choice, matched: number): boolean {
  if (ask.recommended === undefined) return true;
  const { option } = ask.recommended;
  const index = ask.options.indexOf(option);
  if (!ask.resolving.includes(index) || ask.closing[index] !== undefined || closingStatus(option, ask.ticket) !== undefined) return false;
  return matched >= 0 ? matched === index : ask.resolving.length === 1;
}

export function answerFromReply(db: DatabaseSync, eventId: number, text: string, now: Date): TicketAnswer | undefined {
  const ask = storedTicketAsk(db, eventId);
  const words = text.trim();
  if (ask === undefined || words === '' || !isOpen(db, ask, now) || isWithdrawn(db, ask)) return undefined;
  const index = matchingOption(ask.options, words);
  if (index < 0 && words.includes('?') && approvingOptions(ask).length === 0) return undefined;
  if (yesLeavesChoiceOpen(ask, words)) return undefined;
  const against = APPROVAL_PATTERN.test(normalize(withoutTicket(words, ask.ticket))) && !yesAgrees(ask, index);
  if (against) return optionAnswer(ask, 'typed', words, undefined, false);
  if (index >= 0) return optionAnswer(ask, 'typed', ask.options[index] ?? words, index, ask.resolving.includes(index));
  const clearYes = !words.includes('?') && APPROVAL_PATTERN.test(normalize(withoutTicket(words, ask.ticket)));
  const closes = !words.includes('?') && (closingStatus(words, ask.ticket) !== undefined || clearYes);
  return optionAnswer(ask, 'typed', words, undefined, closes);
}

type Choice = Pick<TicketAsk, 'ticket' | 'options' | 'closing' | 'recommended' | 'resolving'>;

function choicesGoingAhead({ ticket, options, closing }: Choice): string[] {
  return options.filter((option, index) => closing[index] === undefined && closingStatus(option, ticket) === undefined && !isHoldOption(option) && !DECLINING_OPTION.test(option) && option !== HANDOFF_OPTION);
}

export function choicesAYesMayMean(ask: Choice): string[] {
  return choicesGoingAhead(ask).filter((option) => ask.resolving.includes(ask.options.indexOf(option)));
}

function yesMeansOne(ask: Choice): boolean {
  if (ask.options.length === 0) return true;
  const meant = choicesAYesMayMean(ask);
  if (meant.length !== 1) return false;
  return ask.recommended === undefined ? choicesGoingAhead(ask).length === 1 : (meant[0] === ask.recommended.option && yesAgrees(ask, -1));
}

function clearlyAnswers({ ticket, options }: Pick<TicketAsk, 'ticket' | 'options'>, text: string, yesIsClear: boolean): boolean {
  const words = withoutTicket(text, ticket);
  if (options.includes(text) || matchingOption(options, words) >= 0) return true;
  if (text.includes('?')) return false;
  if (PLAIN_NO_PATTERN.test(normalize(words)) || closingStatus(text, ticket) !== undefined) return true;
  return yesIsClear && isGoAhead(text);
}

export function yesLeavesChoiceOpen(ask: Choice, text: string): boolean {
  const { ticket, options, recommended } = ask;
  if (recommended !== undefined || options.length === 0 || text.includes('?')) return false;
  const reply = normalize(ticket === '' ? text : withoutTicket(text, ticket));
  if (!isGoAhead(text) || matchingOption(options, reply) >= 0) return false;
  return !yesMeansOne(ask);
}

export function unclearReply(db: DatabaseSync, eventId: number, text: string, now: Date): TicketAsk | undefined {
  const ask = storedTicketAsk(db, eventId);
  return ask !== undefined && isStillOpen(db, eventId, now) && yesLeavesChoiceOpen(ask, text) ? ask : undefined;
}

export function typedTicketAsk(db: DatabaseSync, text: string, now: Date): TicketAsk | undefined {
  return askForTyped(db, openTicketAsks(db, now).filter((ask) => !isWithdrawn(db, ask)), text)?.ask;
}

function approvingOptions(ask: TicketAsk): number[] {
  return ask.resolving.filter((index) => {
    const option = ask.options[index];
    return option !== undefined && ask.closing[index] === undefined && closingStatus(option, ask.ticket) === undefined;
  });
}

export function isStillOpen(db: DatabaseSync, askEventId: number, now: Date): boolean {
  const ask = storedTicketAsk(db, askEventId);
  return ask !== undefined && isOpen(db, ask, now) && !isWithdrawn(db, ask);
}

function matchingOption(options: readonly string[], text: string): number {
  const reply = normalize(text);
  const asked = text.includes('?');
  return options.findIndex((option) => normalize(option) === reply && (!asked || option.includes('?')));
}

export function withdrawUnsentAsk(db: DatabaseSync, redactor: Redactor, askEventId: number, ticket: string, result: string): void {
  appendEvent(db, redactor, { actor: BULLPEN_ACTOR, kind: 'ticket_decision', ticket, payload: { askEventId, ticket, source: BULLPEN_ACTOR, result, reason: 'the question did not reach Kevin' } });
}

function latestDecision(db: DatabaseSync, askEventId: number): Record<string, unknown> | undefined {
  return db.prepare("SELECT json_extract(payload, '$.result') AS result, json_extract(payload, '$.reason') AS reason, json_extract(payload, '$.isDecision') AS isDecision FROM events WHERE kind = 'ticket_decision' AND json_extract(payload, '$.askEventId') = ? ORDER BY id DESC LIMIT 1").get(askEventId);
}

function latestDecisionResult(db: DatabaseSync, askEventId: number): unknown {
  return latestDecision(db, askEventId)?.['result'];
}

export type AnswerOutcome = { kind: 'saved'; isDecision: boolean } | { kind: 'refused'; why: string } | { kind: 'not_saved'; options: readonly string[] | undefined };

export function answerOutcome(db: DatabaseSync, askEventId: number, now: Date): AnswerOutcome {
  const decision = latestDecision(db, askEventId);
  if (decision === undefined) return { kind: 'not_saved', options: isStillOpen(db, askEventId, now) ? storedTicketAsk(db, askEventId)?.options : undefined };
  return decision['result'] === 'refused' ? { kind: 'refused', why: String(decision['reason'] ?? 'Bullpen refused it') } : { kind: 'saved', isDecision: decision['isDecision'] !== 0 };
}

export function isPlainYes(text: string): boolean {
  return !text.includes('?') && APPROVAL_PATTERN.test(normalize(text.replace(TICKET_ID_PATTERN, ' ')));
}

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

export function reaskAfterComment(db: DatabaseSync, redactor: Redactor, askEventId: number, now: Date): CommentReask | undefined {
  if (latestDecisionResult(db, askEventId) !== 'recorded') return undefined;
  const stored = db.prepare("SELECT id, ts, project, payload FROM events WHERE id = ? AND kind = 'ask'").get(askEventId);
  const ask = stored === undefined ? undefined : askFromRow(stored);
  if (stored === undefined || ask === undefined) return undefined;
  if (isSuperseded(db, ask) || now.getTime() - Date.parse(ask.askedAt) > TICKET_ASK_OPEN_MS) return undefined;
  const approving = approvingOptions(ask);
  if (approving.length === 0) return undefined;
  const project = typeof stored['project'] === 'string' ? stored['project'] : undefined;
  const payload = JSON.parse(String(stored['payload'])) as Record<string, unknown>;
  const eventId = appendEvent(db, redactor, { actor: BULLPEN_ACTOR, kind: 'ask', ticket: ask.ticket, project, payload });
  return { eventId, ticket: ask.ticket, options: ask.options, approving };
}

export function createTicketAnswerHandler(deps: TicketDecisionDeps): (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined> {
  return async (reply, origin) => {
    if (origin.kind !== 'kevin_telegram') return undefined;
    let answer: TicketAnswer | undefined;
    try {
      answer = reply.askReply !== undefined
        ? answerFromReply(deps.db, reply.askReply.eventId, reply.text, deps.now())
        : reply.askTap === undefined
          ? answerFromTyped(deps.db, reply.text, deps.now())
          : answerFromTap(deps.db, reply.askTap.eventId, reply.askTap.optionIndex, deps.now());
      if (answer === undefined) return undefined;
      const note = await applyTicketAnswer(deps, origin, answer);
      return note === undefined ? undefined : `Bullpen (code, on Kevin's answer): ${note}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', payload: { stage: 'ticket_answer', message } });
      return answer === undefined ? undefined : `Bullpen (code, on Kevin's answer): ${answer.ask.ticket}: an error stopped Bullpen applying Kevin's answer, so it may not be on the ticket.`;
    }
  };
}

export interface TicketAskPlan {
  question: string;
  ticket: string;
  project: string;
  payload: Record<string, unknown>;
  deferred: boolean;
  options: readonly string[];
  fingerprint: string;
  blockerReason: string;
}

export type TicketAskOutcome = { ok: true; plan: TicketAskPlan } | { ok: false; reason: string };

function askedTicketText(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>): string {
  return createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.acceptance])).digest('hex');
}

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
  if (state.ticket.status !== BLOCKED_STATUS || state.blocker === undefined) {
    return { ok: false, reason: `not sent: ${ticket} is not blocked; ask without the ticket field` };
  }
  if (isForegroundHandoff(state.ticket)) return { ok: false, reason: `not sent: ${ticket} is on Kevin's hand-off list for his laptop agent (list_handoffs), so do not ask him about it` };
  if (waitsOnSecondCheck(state)) return { ok: false, reason: `not sent: ${ticket} waits for Bullpen's own second check of the live release, so do not ask Kevin about it` };
  if (waitsForSecondAgent(state.blocker)) return { ok: false, reason: `not sent: ${ticket} is finished and waits for a second agent on the Mac to confirm and close it, so do not ask Kevin about it` };
  const inConversation = origin.kind === 'kevin_telegram';
  const waiting = openTicketAsks(deps.db, deps.now()).find((ask) => ask.ticket === ticket);
  if (!inConversation && waiting !== undefined && waiting.eventId !== replacing) {
    return { ok: false, reason: `not sent: Kevin already has an open question about ${ticket} (ask ${waiting.eventId}); his answer unblocks it in code, and the morning brief repeats it` };
  }
  const deferred = !inConversation && replacing === undefined && state.ticket.priority >= DEFERRED_FROM_PRIORITY;
  const named = new RegExp(`^${escapeRegExp(ticket)}[\\s:]`, 'i').test(question) ? question : `${ticket}: ${question}`;
  const closing = markedClosing(options, closingMarks, keepBlocked ?? [], ticket);
  if (typeof closing === 'string') return { ok: false, reason: `not sent: ${closing}` };
  const promisesClose = closing.length > 0 || options.some((option) => closingStatus(option, ticket) !== undefined);
  const uncloseable = promisesClose ? securityCloseRefusal(state.ticket) : undefined;
  if (uncloseable !== undefined) return { ok: false, reason: `not sent: offer no closing option, ${uncloseable}` };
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
  const offersHandoff = options.length > 0 && !options.some((option) => sameLabel(option, HANDOFF_OPTION));
  if (offersHandoff) payload['offersHandoff'] = true;
  const offered = offersHandoff ? [...options, HANDOFF_OPTION] : options;
  return { ok: true, plan: { question: asked, ticket, project: project.name, payload, deferred, options: offered, fingerprint, blockerReason: state.blocker.reason } };
}

const sameLabel = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

function markedClosing(options: readonly string[], marks: readonly ClosingMark[], keepBlocked: readonly string[], ticket: string): Array<{ index: number; outcome: ClosingStatus }> | string {
  const found: Array<{ index: number; outcome: ClosingStatus }> = [];
  for (const mark of marks) {
    const index = options.findIndex((option) => sameLabel(option, mark.option));
    const option = options[index];
    if (option === undefined) return `closing names "${mark.option.slice(0, 40)}", which is not one of the options`;
    if (keepBlocked.some((kept) => sameLabel(kept, option))) return `"${option}" is both closing and keep_blocked`;
    if (plainRefs(option).trim() !== option.trim()) return `the closing option "${option}" would not be shown whole on its button; reword it`;
    const said = closingStatus(option, ticket);
    if (said !== undefined && said !== mark.outcome) return `"${option}" says to close as ${said}, not ${mark.outcome}`;
    if (isHoldOption(option) && said === undefined) return `"${option}" reads as a hold, so it cannot close the ticket`;
    found.push({ index, outcome: mark.outcome });
  }
  return found;
}
