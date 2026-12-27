import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { listedTickets, sameDecision } from '../messaging/decision-queue.js';
import { plainMessage } from '../messaging/plain-refs.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { findTicketCodes } from '../store/ticket-summaries.js';

const REPORT_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const REPEAT_MS = 7 * MS_PER_DAY;
const DAY_LENGTH = 'YYYY-MM-DD'.length;
const LEON = 'leon';
const BULLPEN = 'bullpen';
const STAMPER = 'keg_stamper';
const KEG_RULE = 'auto';
const CLOSING_WORDS = /\b(close|closing|mark\b.{0,60}\bdone)\b/i;
const APPROVAL_WORDS = /\b(approv\w*|release|deploy\w*|push|publish|merge|install|delete|remove|ship|start|go ahead|ok(ay)? to)\b/i;
const HANDS_WORDS = /\b((can|could|will|would) you|please) (run|open|sign|paste|plug|install|check|send|restart|log|rotate)\b/i;

type AskSource = typeof LEON | typeof BULLPEN | typeof STAMPER;
type AskCategory = 'decision' | 'approval' | 'manual_step' | 'closing';

interface FoundAsk {
  at: number;
  source: AskSource;
  category: AskCategory;
  tickets: string[];
  text: string;
  decisionKey: string | undefined;
}

export interface AsksRow {
  metric: `asks_raw_${AskSource}`;
  day: string;
  value: number | null;
  detail: { asks: Array<Pick<FoundAsk, 'category' | 'tickets'>> };
}

interface AskEvent {
  at: number;
  ref: string;
  actor: string;
  ticket: string | undefined;
  questions: string[];
  firstAsShown: string;
  decision: string | undefined;
}

interface SentNotice {
  at: number;
  kind: string;
  ref: string;
  text: string;
}

const SENT = `SELECT ts, kind, COALESCE(ref, '') AS ref, text FROM notices
  WHERE sent = 1 AND kind IN ('question', 'approval_request') AND ts >= ? ORDER BY id`;
const ASK_EVENTS = "SELECT id, ts, actor, ticket, payload FROM events WHERE kind = 'ask' AND json_valid(payload) ORDER BY id DESC";
const RELEASES = 'SELECT created_at FROM self_deploy_outcomes WHERE asked_kevin = 1 AND created_at >= ? ORDER BY created_at';
const DECIDED_STARTS = `SELECT s.ticket, s.requested_at, MAX(json_extract(e.payload, '$.decidedBy')) AS decided_by
  FROM (SELECT payload FROM events WHERE kind = 'ticket_start' AND json_valid(payload)) e
  JOIN ticket_starts s ON s.id = json_extract(e.payload, '$.request')
  WHERE s.requested_at >= ? AND json_extract(e.payload, '$.state') IN ('approved', 'denied', 'denied_ticket_changed')
  GROUP BY s.id ORDER BY s.requested_at`;
const FIRST_NOTICE = 'SELECT MIN(ts) AS first FROM notices';
const FIRST_RELEASE = 'SELECT MIN(created_at) AS first FROM self_deploy_outcomes';

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toAskEvent(row: Record<string, unknown>): AskEvent {
  const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
  const series = Array.isArray(payload['series']) ? payload['series'] as Array<{ question?: unknown }> : [];
  const asked = series.length > 0 ? series.map((entry) => entry.question) : [payload['question']];
  const questions = asked.map((question) => textOf(question) ?? '');
  return {
    at: Date.parse(String(row['ts'])),
    ref: `ask:${String(row['id'])}`,
    actor: String(row['actor']),
    ticket: textOf(row['ticket']),
    questions,
    firstAsShown: plainMessage(questions[0] ?? '').trim(),
    decision: series.length > 0 ? undefined : textOf(payload['decision']),
  };
}

function toNotice(row: Record<string, unknown>): SentNotice {
  return { at: Date.parse(String(row['ts'])), kind: String(row['kind']), ref: String(row['ref']), text: String(row['text']) };
}

function askShownIn(notice: SentNotice, newestFirst: readonly AskEvent[]): AskEvent | undefined {
  if (notice.ref !== '') return newestFirst.find((ask) => ask.ref === notice.ref);
  return newestFirst.find((ask) => ask.at <= notice.at && ask.firstAsShown !== '' && notice.text.includes(ask.firstAsShown));
}

function questionCategory(text: string): AskCategory {
  if (CLOSING_WORDS.test(text)) return 'closing';
  if (HANDS_WORDS.test(text)) return 'manual_step';
  return APPROVAL_WORDS.test(text) ? 'approval' : 'decision';
}

function startAsk(source: AskSource, at: number, ticket: string): FoundAsk {
  return { at, source, category: 'approval', tickets: [ticket], text: '', decisionKey: `start ${ticket}` };
}

function noticeAsk(notice: SentNotice, source: AskSource, tickets: string[]): FoundAsk {
  const category = notice.kind === 'approval_request' ? 'approval' : questionCategory(notice.text);
  return { at: notice.at, source, category, tickets, text: notice.text, decisionKey: undefined };
}

function asksIn(notice: SentNotice, newestFirst: readonly AskEvent[], prefixes: readonly string[]): FoundAsk[] {
  if (notice.ref.startsWith('selfdeploy:')) return [];
  if (notice.ref.startsWith('start-')) return listedTickets(notice.text).map((ticket) => startAsk(BULLPEN, notice.at, ticket));
  const event = askShownIn(notice, newestFirst);
  if (event === undefined) {
    if (notice.ref === '' && notice.kind === 'question') return [];
    const isFromLeon = notice.ref === '' || notice.ref.startsWith('blog-');
    return [noticeAsk(notice, isFromLeon ? LEON : BULLPEN, findTicketCodes(notice.text, prefixes))];
  }
  return event.questions.map((text) => ({
    at: notice.at,
    source: event.actor === LEON ? LEON : BULLPEN,
    category: notice.kind === 'approval_request' ? 'approval' : questionCategory(text),
    tickets: event.ticket === undefined ? findTicketCodes(text, prefixes) : [event.ticket],
    text,
    decisionKey: event.decision,
  }));
}

function isRepeat(ask: FoundAsk, earlier: FoundAsk): boolean {
  if (ask.source !== earlier.source || ask.at === earlier.at || ask.at - earlier.at >= REPEAT_MS) return false;
  const isAboutOtherTickets = ask.tickets.length > 0 && earlier.tickets.length > 0 && !ask.tickets.some((id) => earlier.tickets.includes(id));
  if (isAboutOtherTickets) return false;
  return (ask.text !== '' && ask.text === earlier.text) || sameDecision({ ...ask, tickets: [] }, { ...earlier, tickets: [] });
}

function withoutRepeats(asks: readonly FoundAsk[]): FoundAsk[] {
  return asks.filter((ask, index) => !asks.slice(0, index).some((earlier) => isRepeat(ask, earlier)));
}

interface DecidedStart {
  at: number;
  ticket: string;
  decidedBy: string | undefined;
}

function decidedStarts(db: DatabaseSync, since: string): DecidedStart[] {
  return db.prepare(DECIDED_STARTS).all(since)
    .map((row) => ({ at: Date.parse(String(row['requested_at'])), ticket: String(row['ticket']), decidedBy: textOf(row['decided_by']) }));
}

function stamperAsks(db: DatabaseSync, since: string, starts: readonly DecidedStart[]): FoundAsk[] {
  const approval = { source: STAMPER, category: 'approval', text: '', decisionKey: undefined } as const;
  const releases = db.prepare(RELEASES).all(since).map((row) => ({ ...approval, at: Date.parse(String(row['created_at'])), tickets: [] }));
  const tapped = starts.filter((start) => start.decidedBy !== undefined && start.decidedBy !== KEG_RULE);
  return [...releases, ...tapped.map((start) => startAsk(STAMPER, start.at, start.ticket))];
}

function firstFullDay(db: DatabaseSync, query: string): string | undefined {
  const first = db.prepare(query).get()?.['first'];
  return typeof first === 'string' ? dayOf(Date.parse(first) + MS_PER_DAY) : undefined;
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, DAY_LENGTH);
}

export function asksRows(db: DatabaseSync, now: Date, prefixes: readonly string[]): AsksRow[] {
  const today = Date.parse(dayOf(now.getTime()));
  const since = new Date(today - REPORT_DAYS * MS_PER_DAY - REPEAT_MS).toISOString();
  const events = db.prepare(ASK_EVENTS).all().map(toAskEvent);
  const sent = db.prepare(SENT).all(since).map(toNotice).flatMap((notice) => asksIn(notice, events, prefixes));
  const starts = decidedStarts(db, since);
  const asks = withoutRepeats([...sent, ...stamperAsks(db, since, starts)]);
  const daysWithUnknownDecider = new Set(starts.filter((start) => start.decidedBy === undefined).map((start) => dayOf(start.at)));
  const noticesFrom = firstFullDay(db, FIRST_NOTICE);
  const measuredFrom: Record<AskSource, string | undefined> = {
    [LEON]: noticesFrom, [BULLPEN]: noticesFrom, [STAMPER]: firstFullDay(db, FIRST_RELEASE),
  };
  const days = Array.from({ length: REPORT_DAYS }, (_, back) => dayOf(today - (REPORT_DAYS - back) * MS_PER_DAY));
  return days.flatMap((day) => ([LEON, BULLPEN, STAMPER] as const).map((source) => {
    const from = measuredFrom[source];
    const isMeasured = from !== undefined && day >= from && !(source === STAMPER && daysWithUnknownDecider.has(day));
    const mine = asks.filter((ask) => ask.source === source && dayOf(ask.at) === day).map(({ category, tickets }) => ({ category, tickets }));
    return { metric: `asks_raw_${source}` as const, day, value: isMeasured ? mine.length : null, detail: { asks: mine } };
  }));
}

export interface AsksReporterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  now: () => Date;
  post: (rows: AsksRow[]) => Promise<void>;
}

export function createAsksReporter(deps: AsksReporterDeps): () => Promise<void> {
  let reported: string | undefined;
  return async () => {
    const today = dayOf(deps.now().getTime());
    if (reported === today) return;
    try {
      await deps.post(asksRows(deps.db, deps.now(), deps.projects.map(ticketPrefixOf)));
      reported = today;
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', payload: { stage: 'asks_report', message: errorMessage(error) } });
    }
  };
}
