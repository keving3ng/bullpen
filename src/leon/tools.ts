import { buildBotTools } from './tools-bots.js';
import type { TurnOrigin } from './turn-context.js';
import { answerAllows, answeredOf } from './kevin-words.js';
import { hasTapGrant } from '../usage/override-offers.js';
import { buildPrototypeTools } from './tools-prototypes.js';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { healthServiceKey, ticketPrefixOf } from '../config.js';
import { listDirectives, recordDirectDirective } from '../directives.js';
import { askButtons } from '../messaging/ask-buttons.js';
import { seriesButtons, seriesStepText } from '../messaging/ask-series.js';
import { queueView } from '../messaging/decision-queue.js';
import { resolveAskOptions } from './ask-options.js';
import { recommendedFirst, recommendedLabels, withRecommendationLine } from './recommended-option.js';
import { askNoticeRef, planTicketAsk } from './ticket-decisions.js';
import type { TicketAskPlan } from './ticket-decisions.js';
import type { Notice, NoticeAbout, TicketHeading } from '../messaging/notifier.js';
import type { Directive } from '../directives.js';
import { appendEvent } from '../store/events.js';
import { findTicketCode, findTicketCodes } from '../store/ticket-summaries.js';
import { answeredAsk, decisionKeyOf, earlierAnswerLine, repeatedAsk, sameKeyAsk, sameOptions } from './repeat-ask.js';
import { outageRetryRefusal } from '../outage-retry.js';
import { deadlockAskRefusal } from '../coordinator/reviewer-deadlock.js';
import { fenceUntrusted } from '../untrusted.js';
import type { PacerDecision, UsageStatus } from '../usage/pacer.js';
import type { WindowReading } from '../usage/readings.js';
import { defineTool, LEON_ACTOR, resolveProject } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildRunTools } from './tools-runs.js';
import { proposeStanding } from './standing-proposal.js';
import { buildJobTools } from './tools-jobs.js';
import { buildActTools } from './tools-act.js';
import { buildUsageTargetTools } from './tools-usage-target.js';
import { buildUsageOverrideTools } from './tools-usage-override.js';
import { buildRuntimeSettingsTools } from './tools-runtime-settings.js';
import { buildHoldTools } from './tools-holds.js';
import { buildReportTools } from './tools-reports.js';
import { buildMemoryTools } from './tools-memory.js';
import { buildTicketTools } from './tools-tickets.js';
import { buildReleaseBlockedTool } from './tools-release-blocked.js';
import { buildTriageTools } from './tools-triage.js';
import { buildSelfDeployStatusTool } from './tools-self-deploy.js';

export type { LeonToolDeps } from './tool-kit.js';

export const CREATE_DIRECTIVE_SHAPE = {
  kind: z.enum(['direct', 'standing'])
    .describe('direct: a one-off ask from Kevin (only while handling his message); standing: a durable rule, proposed for his /approve'),
  text: z.string().min(1),
};

const MAX_NOTIFY_TEXT_LENGTH = 1000;
const DIRECT_NEEDS_KEVIN = 'a direct directive can only be recorded while handling a message from Kevin; this turn was not started by him';

type CreateDirectiveInput = z.output<z.ZodObject<typeof CREATE_DIRECTIVE_SHAPE>>;

export const LIST_DIRECTIVES_SHAPE = {
  active_only: z.boolean().default(true),
};

export const SERVICE_STATUS_SHAPE = {
  project: z.string().min(1).describe('Bullpen project name, e.g. overpour'),
};

export const ASK_OPTION_MAX_CHARS = 40;
export const ASK_MAX_OPTIONS = 4;
const RECOMMENDATION_REASON_MAX_CHARS = 120;

export const ASK_KEVIN_SHAPE = {
  question: z.string().min(1).max(MAX_NOTIFY_TEXT_LENGTH),
  options: z.array(z.string().min(1).max(ASK_OPTION_MAX_CHARS)).min(2).max(ASK_MAX_OPTIONS).optional()
    .describe('2-4 short answers Kevin can tap as buttons (e.g. "Ship it", "Hold"). Required whenever the answer is a choice: put the choices here, never as a list in the question text.'),
  ticket: z.string().min(1).max(64).optional()
    .describe('The Workbench ticket this decision is about (e.g. BULLPEN-62), in a managed project. Set it for every question about a blocked ticket: Kevin\'s answer is then recorded on it and, if it resolves the blocker, Bullpen moves the ticket to Ready in code.'),
  decision: z.string().min(1).max(64).optional()
    .describe('A short name for the decision, the same words every time it comes up (e.g. "retire old overpour copy"). Questions with the same name or ticket collapse into one item in Kevin\'s decision queue, the newest kept; asking again with the same ticket and name updates his open question in place.'),
  urgent: z.boolean().optional()
    .describe('Only for something broken for users right now: it is sent ahead of Kevin\'s decision queue. It does not ring him overnight; only the emergencies Bullpen detects itself do. A P0 ticket counts as urgent by itself. Never for routine questions.'),
  keep_blocked: z.array(z.string().min(1).max(ASK_OPTION_MAX_CHARS)).max(ASK_MAX_OPTIONS).optional()
    .describe('More options that do not resolve the blocker (the ticket stays blocked if Kevin picks one). Bullpen already treats declining, deferring and revise/discuss options (No, Not yet, Reject, Revise first, Later, ...) as not resolving, whatever is passed here.'),
  closing: z.array(z.object({
    option: z.string().min(1).max(ASK_OPTION_MAX_CHARS),
    outcome: z.enum(['done', 'cancelled']),
  })).max(ASK_MAX_OPTIONS).optional()
    .describe('With ticket: options that close the ticket if Kevin picks one, each with its outcome: done (the work is delivered or accepted) or cancelled (skipped, kept as is, not wanted). Mark every closing option here instead of relying on its words.'),
  recommended: z.object({
    option: z.string().min(1).max(ASK_OPTION_MAX_CHARS),
    reason: z.string().min(1).max(RECOMMENDATION_REASON_MAX_CHARS),
  }).optional()
    .describe('The option you recommend, one of options, and one short line saying why. It is shown first, marked "(recommended)", with the reason under the question. Leave it out when the choice is purely Kevin\'s to make.'),
};

/** BULLPEN-183: 2 to 5 related questions in one message that steps through them. */
export const ASK_SERIES_MAX_QUESTIONS = 5;
const SERIES_TITLE_MAX_CHARS = 60;
const SERIES_QUESTION_MAX_CHARS = 200;

export const ASK_KEVIN_SERIES_SHAPE = {
  title: z.string().min(1).max(SERIES_TITLE_MAX_CHARS).optional()
    .describe('What the questions are about, in two or three words (e.g. "Running dashboard"). Heads the message and its final summary.'),
  questions: z.array(z.object({
    question: z.string().min(1).max(SERIES_QUESTION_MAX_CHARS).describe('One short line, no choices listed in it'),
    options: z.array(z.string().min(1).max(ASK_OPTION_MAX_CHARS)).min(2).max(ASK_MAX_OPTIONS).describe('2-4 short answers he taps'),
  })).min(2).max(ASK_SERIES_MAX_QUESTIONS),
  deliver: z.enum(['end', 'each']).optional()
    .describe('end (default): all his answers reach you in one message after the last tap. each: one message per answer, only when you must act on an answer before the next.'),
  decision: ASK_KEVIN_SHAPE.decision,
  urgent: ASK_KEVIN_SHAPE.urgent,
};

export const USAGE_STATUS_SHAPE = {};

const CODE_DECISION_PREFIX = /^\s*(release|rotation)/i;

function leonDecisionKey(name: string): string {
  return CODE_DECISION_PREFIX.test(name) ? `leon ${name}` : name;
}

/** BULLPEN-53: conditions not about particular tickets. With tickets, they key a notice's dedupe ref (noticeRef). */
export const NOTICE_CAUSES = ['service_down', 'dispatch_cap', 'usage_limit', 'telegram_down', 'workbench_down', 'keg_down', 'other'] as const;

/** Only these may be raised by Leon: every other kind is sent by code or by Kevin's own turn. */
export const NOTIFY_KEVIN_SHAPE = {
  category: z.enum(['exception', 'rule_fired']).describe('exception: something broke or needs Kevin; rule_fired: a standing rule did something'),
  tickets: z.array(z.string().min(1).max(64)).min(1).max(20).optional()
    .describe('The ticket ids this notice is about. Give tickets or cause, not both. Bullpen builds the dedupe key from the category and these ids: the same tickets again within 24 h are dropped, whatever the wording'),
  cause: z.enum(NOTICE_CAUSES).optional()
    .describe('For a condition not about particular tickets (an outside service down, the dispatch cap, the usage limit). Every notice with this cause (and subject) within 24 h is one notice'),
  subject: z.string().min(1).max(64).optional()
    .describe('With cause: what it is about in one word, e.g. the service that is down (instagram). Required with cause other'),
  urgent: z.boolean().optional()
    .describe('Ignored while Kevin\'s decision queue is on: every notice goes to his log. To get him to act, ask_kevin with options.'),
  text: z.string().min(1).max(MAX_NOTIFY_TEXT_LENGTH),
};

/** BULLPEN-174: why a notice skips Kevin's decision queue, or undefined when it waits in it like the rest. */
function queueBypass(deps: LeonToolDeps, urgent: boolean): Notice['bypassQueue'] {
  if (urgent) return 'urgent';
  return deps.turn.current().kind === 'kevin_telegram' ? 'conversation' : undefined;
}

/** An inactive directive (unapproved proposal or revoked) is not Kevin's authority: its text is fenced. */
function directiveForLeon(directive: Directive): Directive {
  if (directive.active) return directive;
  return { ...directive, text: fenceUntrusted('directive', directive.text) };
}

const ANSWER_NO_DIRECTIVE = 'Kevin answered a question without asking for new work: ask him to type what he wants done';

/** BULLPEN-456: an answer to a stored question creates a directive only when it says to start or queue something. */
function answerCreatesDirective(deps: LeonToolDeps, origin: TurnOrigin): boolean {
  const answered = answeredOf(origin);
  if (answered === undefined || answered.unasked === true) return true;
  return answered.tickets.some((ticket) => answerAllows(origin, 'queue', ticket) || answerAllows(origin, 'start', ticket) || hasTapGrant(deps.db, ticket, new Date()));
}

/** Kind direct: active only when the turn's origin (never the tool input) is Kevin's Telegram message. */
function createDirect(deps: LeonToolDeps, text: string): string | Promise<string> {
  const origin = deps.turn.current();
  if (origin.kind !== 'kevin_telegram') {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'create_directive', reason: DIRECT_NEEDS_KEVIN } });
    return `refused: ${DIRECT_NEEDS_KEVIN}`;
  }
  // BULLPEN-88: a transcript cannot give lasting authority; it is only proposed.
  if (origin.voice === true) return proposeStanding(deps, text);
  if (!answerCreatesDirective(deps, origin)) {
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'refused', payload: { tool: 'create_directive', reason: ANSWER_NO_DIRECTIVE } });
    return `refused: ${ANSWER_NO_DIRECTIVE}`;
  }
  const source = { messageId: origin.messageId, text: origin.text };
  return JSON.stringify(recordDirectDirective(deps.db, deps.redactor, text, source));
}

async function createDirectiveForTurn(deps: LeonToolDeps, input: CreateDirectiveInput): Promise<string> {
  if (input.kind === 'direct') return createDirect(deps, input.text);
  return proposeStanding(deps, input.text);
}

function buildDirectiveTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const create = defineTool(
    deps,
    'create_directive',
    "Record Kevin's ask as a direct directive (only while handling his message), or propose a standing rule (inactive until Kevin replies /approve <id>).",
    CREATE_DIRECTIVE_SHAPE,
    async (input) => createDirectiveForTurn(deps, input),
  );

  const list = defineTool(
    deps,
    'list_directives',
    'List directives (active only by default).',
    LIST_DIRECTIVES_SHAPE,
    async (input) => JSON.stringify(listDirectives(deps.db, input.active_only).map(directiveForLeon)),
  );

  return [create, list];
}

function buildServiceStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'service_status',
    "Read a project's deployed service health: from Keg when Bullpen has a per-service token, otherwise from the project's own health URL (detail.source is health_url). Minted-only services need no token for this; never ask Kevin to add one.",
    SERVICE_STATUS_SHAPE,
    async (input) => {
      const project = resolveProject(deps.projects, input.project);
      const service = healthServiceKey(project);
      if (service === undefined) throw new Error(`project ${project.name} has no deployed service to check (deploy kind ${project.deploy.kind}, or no health_url)`);
      return fenceUntrusted('keg', JSON.stringify(await deps.keg.serviceStatus(service)));
    },
  );
}

function earlierTicketAnswer(deps: LeonToolDeps, now: Date, plan: TicketAskPlan, decisionKey: string): string | undefined {
  if (decisionKey === '') return undefined;
  const question = deps.redactor.redact(plan.question);
  const current = { ticket: plan.ticket, fingerprint: plan.fingerprint, blockerReason: deps.redactor.redact(plan.blockerReason) };
  const earlier = answeredAsk(deps.db, now, current, (asked) => asked['decision'] === decisionKey, (asked) => asked['question'] === question && sameOptions(asked['options'], plan.options));
  if (earlier === undefined) return undefined;
  return `not sent: ${earlierAnswerLine(plan.ticket, earlier)}. Act on that answer instead of asking again; it approves no start, release, access, secret or deletion. Only a decision that really changed is a new question, under its own decision name`;
}

function buildAskKevinTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'ask_kevin',
    'Ask Kevin a question on Telegram. The question is one short line in plain words, with no file names, paths or commit hashes. When the answer is a choice, pass the choices in `options` (they become buttons he taps) and do not list them in the question. Does not wait: his answer arrives later as a message in this conversation; hold that line of work until then.',
    ASK_KEVIN_SHAPE,
    async (input) => {
      const resolved = resolveAskOptions(input.question, input.options);
      if (!resolved.ok) return resolved.reason;
      const ordered = recommendedFirst(resolved.options, input.recommended);
      if (!ordered.ok) return ordered.reason;
      // BULLPEN-127: with act-then-tell on, a reviewer deadlock is split by the coordinator, never handed to Kevin.
      const deadlock = deps.actThenTell === true && input.ticket !== undefined ? deadlockAskRefusal(deps.db, input.ticket.toUpperCase()) : undefined;
      if (deadlock !== undefined) return deadlock;
      const now = (deps.now ?? (() => new Date()))();
      // BULLPEN-193: a run that failed only because GitHub or the vault was down is retried by Bullpen, not asked about.
      const outage = input.ticket === undefined ? undefined : outageRetryRefusal(deps.db, input.ticket, now);
      if (outage !== undefined) return outage;
      const decisionKey = decisionKeyOf(input.decision);
      // BULLPEN-53: one open question per set of tickets (or per wording, when it names none).
      const prefixes = deps.projects.map(ticketPrefixOf);
      const ticketsOf = (text: string, id: string | undefined): string[] => [...new Set([...findTicketCodes(text, prefixes), ...(id === undefined ? [] : [id.toUpperCase()])])].sort();
      // BULLPEN-193: the same ticket and topic asked again updates Kevin's open question in place instead of a new message.
      const replacing = sameKeyAsk(deps.db, now, input.question, input.ticket, input.decision, ticketsOf);
      let options: readonly string[] = ordered.options;
      let question = input.question;
      let extra: Record<string, unknown> = {};
      let ticket: string | undefined;
      let project: string | undefined;
      let deferred = false;
      let urgent = input.urgent === true;
      if (input.ticket !== undefined) {
        const planned = await planTicketAsk({ db: deps.db, projects: deps.projects, workbench: deps.workbench, now: deps.now ?? (() => new Date()) }, input.ticket, input.question, options, input.keep_blocked, deps.turn.current(), input.closing, replacing);
        if (!planned.ok) return planned.reason;
        const earlier = earlierTicketAnswer(deps, now, planned.plan, decisionKey);
        if (earlier !== undefined) return earlier;
        ({ question, ticket, project, deferred, options } = planned.plan);
        extra = planned.plan.payload;
        if (extra['priority'] === 0) urgent = true;
      }
      const repeated = replacing === undefined ? repeatedAsk(deps.db, now, question, ticket, ticketsOf, input.decision) : undefined;
      if (repeated !== undefined) return `not sent: Kevin already has this question open (ask ${repeated}) and has not replied since; its buttons still work, so wait for his answer`;
      // Logged first: the buttons name this event, so a tap resolves against Bullpen's own record.
      const topic = decisionKey;
      const recommendation = input.recommended === undefined ? {} : { recommended: { option: ordered.options[0], reason: input.recommended.reason.trim() } };
      const askEvent = { actor: LEON_ACTOR, kind: 'ask' as const, payload: { question, options, ...extra, ...recommendation, ...(topic === '' ? {} : { decision: topic }) } };
      const askId = appendEvent(deps.db, deps.redactor, ticket === undefined ? askEvent : { ...askEvent, ticket });
      if (deferred) return `queued: ${ticket ?? ''} is P2/P3 and Kevin is not in the conversation, so the question goes out with buttons in the morning brief; his answer there unblocks it`;
      const shown = withRecommendationLine(question, input.recommended);
      const notice: Notice = options.length === 0 ? { kind: 'question', text: shown } : { kind: 'question', text: shown, buttons: askButtons(askId, recommendedLabels(options, input.recommended)) };
      // BULLPEN-100: a question carries its ask's ref, so it is edited in place once its ticket moves on (stale-asks.ts)
      // or (BULLPEN-193) when the same question is asked again.
      notice.ref = askNoticeRef(askId);
      if (replacing !== undefined) notice.replacesRef = askNoticeRef(replacing);
      // BULLPEN-122: a question about one project's ticket goes to that project's topic in Leon's group.
      if (project !== undefined) notice.topic = project;
      // BULLPEN-174: outside Kevin's conversation a question waits in his decision queue; same ticket or decision is one item.
      notice.decision = { tickets: ticketsOf(question, ticket), ...(input.decision === undefined ? {} : { key: leonDecisionKey(input.decision) }) };
      const bypass = queueBypass(deps, urgent);
      if (bypass !== undefined) notice.bypassQueue = bypass;
      const result = await deps.notify(notice);
      if (result === 'deduped') return 'not sent: Kevin has this same decision open on his screen; wait for his answer';
      if (result === 'updated') return 'Kevin\'s open question on the same ticket and topic was updated in place (no new message); its buttons now answer this one, so wait for his answer';
      const queued = result === 'waiting' ? 'queued in Kevin\'s decision queue (he sees it when he taps Ready; do not mention it to him until then); ' : '';
      return ticket === undefined ? (queued === '' ? 'asked' : queued.replace(/; $/, '')) : `${queued === '' ? 'asked; ' : queued}Kevin's answer is recorded on ${ticket} and, if it resolves the blocker, moves it to Ready`;
    },
  );
}

/**
 * BULLPEN-183: several related questions as one Telegram message. Bullpen steps through them in code (editing the message
 * on each tap, then into a one-line summary) and hands Leon the answers in one message; no ticket questions (they keep
 * ask_kevin's ticket handling).
 */
function buildAskKevinSeriesTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'ask_kevin_series',
    'Ask Kevin 2-5 related questions as ONE Telegram message: it shows the first question with its buttons, steps to the next on each tap ("2 of 3"), and ends as a one-line summary of his answers. Use it whenever you have more than one question at once (a new idea\'s questions, several pending decisions), instead of several ask_kevin calls. Every question needs 2-4 options. Send no message before or after it about the questions: the message stands alone, and each tap is acknowledged by the message itself. His answers arrive later as one message starting "Kevin tapped". Not for blocked-ticket questions (ask_kevin with ticket).',
    ASK_KEVIN_SERIES_SHAPE,
    async (input) => {
      const questions = input.questions.map((entry) => ({ question: entry.question, options: [...entry.options] }));
      // The stored question is every line, so a repeat of the same series is refused like a repeated ask_kevin.
      const question = [input.title, ...questions.map((entry) => entry.question)].filter((line) => line !== undefined).join(' / ');
      const prefixes = deps.projects.map(ticketPrefixOf);
      const ticketsOf = (text: string): string[] => [...new Set(findTicketCodes(text, prefixes))].sort();
      const repeated = repeatedAsk(deps.db, (deps.now ?? (() => new Date()))(), question, undefined, ticketsOf);
      if (repeated !== undefined) return `not sent: Kevin already has these questions open (ask ${repeated}) and has not replied since; wait for his answers`;
      const payload = { question, options: [], series: questions, deliver: input.deliver ?? 'end', ...(input.title === undefined ? {} : { title: input.title }) };
      const askId = appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'ask', payload });
      const first = questions[0];
      const notice: Notice = {
        kind: 'question',
        text: seriesStepText({ title: input.title, questions }, []),
        buttons: seriesButtons(askId, 0, first?.options ?? []),
        // BULLPEN-174: the whole series is one item in Kevin's decision queue.
        decision: { tickets: ticketsOf(question), ...(input.decision === undefined ? {} : { key: leonDecisionKey(input.decision) }) },
      };
      const bypass = queueBypass(deps, input.urgent === true);
      if (bypass !== undefined) notice.bypassQueue = bypass;
      const result = await deps.notify(notice);
      if (result === 'deduped') return 'not sent: Kevin has this same decision open on his screen; wait for his answer';
      if (result === 'waiting') return 'queued in Kevin\'s decision queue as one item (he sees it when he taps Ready; do not mention it to him until then)';
      return 'asked as one message; his answers arrive together after the last tap. Say nothing more about these questions now.';
    },
  );
}

/** BULLPEN-101: each ticket with its Workbench title, for a notice's header; a title that cannot be read leaves the code alone. */
async function headingsFor(deps: LeonToolDeps, ids: readonly string[]): Promise<TicketHeading[]> {
  return Promise.all(ids.map(async (id) => ({ id, title: await titleOrUndefined(deps, id) })));
}

async function titleOrUndefined(deps: LeonToolDeps, id: string): Promise<string | undefined> {
  try {
    return (await deps.workbench.getTicket(id)).title;
  } catch {
    return undefined;
  }
}

function buildNotifyKevinTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'notify_kevin',
    'Write a short entry in Kevin\'s log, in plain words with no file names, paths or commit hashes (Bullpen strips them). It does not message him: he opens the log on purpose. Only for an exception (something broke) or a standing rule that acted. Say what it is about with tickets (the ids) or cause: Bullpen builds the dedupe key from that, so a repeat about the same tickets or cause within 24 h is dropped however it is worded. Anything Kevin must act on goes through ask_kevin with options instead. Not for chat or progress.',
    NOTIFY_KEVIN_SHAPE,
    async (input) => {
      // BULLPEN-80: blocked, stuck, failure and cap notices are Leon's; a ticket code in one means nothing to Kevin.
      const code = findTicketCode(input.text, deps.projects.map(ticketPrefixOf));
      if (code !== undefined) return `refused: the text names ${code}; Kevin does not know ticket codes. Say what the work is in plain words (recent_runs' plain field, or the title), why it was done, and what he needs to do, then send it again. The code belongs in tickets.`;
      // BULLPEN-53: the dedupe ref is built in code from what the notice is about; Leon never picks it.
      if ((input.tickets === undefined) === (input.cause === undefined)) return 'refused: say what the notice is about with tickets (the ticket ids) or cause, exactly one of them, then send it again.';
      // A made-up id would make a fresh key: every id must be a whole ticket code of a managed project.
      const prefixes = deps.projects.map(ticketPrefixOf);
      const unknown = (input.tickets ?? []).find((id) => findTicketCodes(id, prefixes).join() !== id.trim().toUpperCase());
      if (unknown !== undefined) return `refused: ${unknown.slice(0, 64)} is not a ticket id of a managed project; pass real ticket ids, or a cause.`;
      if (input.cause === 'other' && input.subject === undefined) return 'refused: cause other needs a subject (one word for what it is about), then send it again.';
      const about: NoticeAbout = input.cause === undefined ? { tickets: input.tickets ?? [] } : { cause: input.cause, ...(input.subject === undefined ? {} : { subject: input.subject }) };
      const headings = await headingsFor(deps, input.tickets ?? []);
      // BULLPEN-122: a notice about one project's tickets goes to its topic; a cause or several projects stay in the chat.
      const projects = [...new Set((input.tickets ?? []).map((id) => deps.projects.find((candidate) => id.trim().toUpperCase().startsWith(`${ticketPrefixOf(candidate)}-`))?.name))];
      const topic = input.cause === undefined && projects.length === 1 ? projects[0] : undefined;
      const bypass = queueBypass(deps, input.urgent === true);
      const result = await deps.notify({ kind: input.category, message: input.category === 'rule_fired' ? 'leon.rule_fired' : 'leon.notice', about, text: input.text, ...(headings.length === 0 ? {} : { tickets: headings }), ...(topic === undefined ? {} : { topic }), ...(bypass === undefined ? {} : { bypassQueue: bypass }) });
      if (result === 'logged') return 'logged: it is in Kevin\'s log, which he opens on purpose; it did not message him. If he must act, ask_kevin with options';
      if (result === 'queued') return 'not sent now: Telegram is failing; the notice is kept and resent once Telegram recovers';
      if (result === 'deduped') return 'not sent: Kevin already got a notice about this within 24 h; do not send it again';
      return result === 'sent' ? 'sent' : `not sent now: ${result}`;
    },
  );
}

function buildDecisionQueueTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'decision_queue',
    "Kevin's decision queue (BULLPEN-174): decisions (questions and approval requests) waiting that he has not seen yet (he sees one at a time when he taps Ready), how many log entries are new since he last opened his log, and decisions open on his screen. Check it before asking: do not ask again what waits there, and do not talk to him about items he has not seen.",
    {},
    async () => fenceUntrusted('leon', JSON.stringify(queueView(deps.db, (deps.now ?? (() => new Date()))()))),
  );
}

function readingJson(reading: WindowReading): Record<string, unknown> {
  return { ...reading, resetsAt: reading.resetsAt ?? null };
}

function decisionJson(decision: PacerDecision | undefined): Record<string, unknown> | null {
  if (decision === undefined) return null;
  if (decision.allow) return decision;
  return { ...decision, retryAt: decision.retryAt ?? null };
}

/** Explicit nulls, so Leon sees "no pause" rather than a missing field. Times are Unix seconds. */
function usageStatusJson(status: UsageStatus, backupBilling: string | undefined): string {
  return JSON.stringify({
    band: status.band,
    windows: status.windows.map(readingJson),
    pausedUntil: status.pausedUntil ?? null,
    pauseReason: status.pauseReason ?? null,
    lastDecision: decisionJson(status.lastDecision),
    weekly: status.weekly ?? null,
    fiveHourTarget: status.fiveHourTarget === undefined ? null : { percent: Math.round(status.fiveHourTarget.target * 100), until: status.fiveHourTarget.until },
    backupBilling: backupBilling ?? null,
    telemetry: status.telemetry,
  });
}

function buildUsageStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'usage_status',
    'Claude subscription usage as the pacer sees it: time band, latest window readings (utilization 0-1, resetsAt in Unix seconds), any pause, its last dispatch decision, the weekly pace in plain words (weekly), and the active five-hour target Kevin set with its end time (fiveHourTarget, null when none), the usage telemetry state (telemetry: normal with fresh readings; degraded when readings are missing or stale, so the pacer uses recorded-run estimates, fewer runs and important work first; exhausted when a limit is reached), and the backup billing used when the subscription has no room (backupBilling: the API credit and OpenRouter switches and this month\'s spend; only Kevin\'s /apicredit and /openrouter change them).',
    USAGE_STATUS_SHAPE,
    async () => usageStatusJson(deps.pacer.status(), deps.failoverLine?.()),
  );
}

/** Leon's whole tool set. Plan B adds usage_status, self_deploy_status, the job tools, the memory tools, the triage tools and the hold tools. */
export function buildLeonTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  return [
    ...buildTicketTools(deps),
    buildReleaseBlockedTool(deps),
    ...buildRunTools(deps),
    ...buildDirectiveTools(deps),
    buildServiceStatusTool(deps),
    buildAskKevinTool(deps),
    buildAskKevinSeriesTool(deps),
    buildNotifyKevinTool(deps),
    buildDecisionQueueTool(deps),
    buildUsageStatusTool(deps),
    buildSelfDeployStatusTool(deps),
    ...buildJobTools(deps),
    ...buildMemoryTools(deps),
    ...buildTriageTools(deps),
    ...buildHoldTools(deps),
    ...buildReportTools(deps),
    ...(deps.actThenTell === true ? buildActTools(deps) : []),
    ...(deps.usageTarget === true || deps.usageOverride === true ? buildUsageTargetTools(deps) : []),
    ...(deps.usageOverride === true ? buildUsageOverrideTools(deps) : []),
    ...(deps.runtimeSettings === true ? buildRuntimeSettingsTools(deps) : []),
    ...buildBotTools(deps),
    ...(deps.prototypes === undefined ? [] : buildPrototypeTools(deps, deps.prototypes)),
  ];
}
