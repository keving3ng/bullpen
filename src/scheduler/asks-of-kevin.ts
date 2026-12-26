import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import { sameDecision } from '../messaging/decision-queue.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const REPORT_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const REPEAT_MS = 7 * MS_PER_DAY;
const DAY_LENGTH = 'YYYY-MM-DD'.length;
const LEON = 'leon';
const BULLPEN = 'bullpen';
const STAMPER = 'keg_stamper';
const KEG_RULE = 'auto';
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;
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

interface SentNotice {
  at: number;
  kind: string;
  ref: string;
  text: string;
  actor: string | undefined;
  ticket: string | undefined;
  payload: Record<string, unknown>;
}

const SENT = `SELECT n.ts, n.kind, COALESCE(n.ref, '') AS ref, n.text, e.actor, e.ticket, e.payload FROM notices n
  LEFT JOIN events e ON e.kind = 'ask' AND n.ref = 'ask:' || e.id
  WHERE n.sent = 1 AND n.kind IN ('question', 'approval_request') AND n.ts >= ? ORDER BY n.id`;
const RELEASES = 'SELECT created_at FROM self_deploy_outcomes WHERE asked_kevin = 1 AND created_at >= ? ORDER BY created_at';
const TAPPED_STARTS = `SELECT DISTINCT s.ticket, s.requested_at FROM ticket_starts s JOIN events e ON e.kind = 'ticket_start'
  AND json_extract(e.payload, '$.request') = s.id
  WHERE s.requested_at >= ? AND json_extract(e.payload, '$.decidedBy') <> '${KEG_RULE}' ORDER BY s.requested_at`;
const FIRST_NOTICE = 'SELECT MIN(ts) AS first FROM notices';
const FIRST_RELEASE = 'SELECT MIN(created_at) AS first FROM self_deploy_outcomes';

function toNotice(row: Record<string, unknown>): SentNotice {
  const text = (name: string): string | undefined => (typeof row[name] === 'string' ? row[name] : undefined);
  return {
    at: Date.parse(String(row['ts'])),
    kind: String(row['kind']),
    ref: String(row['ref']),
    text: String(row['text']),
    actor: text('actor'),
    ticket: text('ticket'),
    payload: JSON.parse(text('payload') ?? '{}') as Record<string, unknown>,
  };
}

function ticketsIn(text: string): string[] {
  return [...new Set(text.match(TICKET_ID) ?? [])].sort();
}

function questionCategory(text: string): AskCategory {
  if (CLOSING_WORDS.test(text)) return 'closing';
  if (HANDS_WORDS.test(text)) return 'manual_step';
  return APPROVAL_WORDS.test(text) ? 'approval' : 'decision';
}

function sourceOf(notice: SentNotice): AskSource {
  return notice.actor === LEON || notice.ref === '' || notice.ref.startsWith('blog-') ? LEON : BULLPEN;
}

function startAsks(notice: SentNotice): FoundAsk[] {
  return ticketsIn(notice.text).map((ticket) => ({
    at: notice.at, source: BULLPEN, category: 'approval', tickets: [ticket], text: '', decisionKey: `start ${ticket}`,
  }));
}

function questionTexts(notice: SentNotice): string[] {
  const series = notice.payload['series'];
  if (Array.isArray(series)) return series.map((entry: { question: string }) => entry.question);
  const question = notice.payload['question'];
  return [typeof question === 'string' ? question : notice.text];
}

function asksIn(notice: SentNotice): FoundAsk[] {
  if (notice.ref.startsWith('selfdeploy:')) return [];
  if (notice.ref.startsWith('start-')) return startAsks(notice);
  const decision = notice.payload['decision'];
  const questions = questionTexts(notice);
  return questions.map((text) => ({
    at: notice.at,
    source: sourceOf(notice),
    category: notice.kind === 'approval_request' ? 'approval' : questionCategory(text),
    tickets: notice.ticket === undefined ? ticketsIn(text) : [notice.ticket],
    text,
    decisionKey: typeof decision === 'string' && questions.length === 1 ? decision : undefined,
  }));
}

function isRepeat(ask: FoundAsk, earlier: FoundAsk): boolean {
  if (ask.at === earlier.at || ask.at - earlier.at >= REPEAT_MS) return false;
  return (ask.text !== '' && ask.text === earlier.text) || sameDecision(ask, earlier);
}

function withoutRepeats(asks: readonly FoundAsk[]): FoundAsk[] {
  const kept: FoundAsk[] = [];
  for (const ask of asks) {
    if (!kept.some((earlier) => isRepeat(ask, earlier))) kept.push(ask);
  }
  return kept;
}

function stamperAsks(db: DatabaseSync, since: string): FoundAsk[] {
  const approval = { source: STAMPER, category: 'approval', text: '', decisionKey: undefined } as const;
  const releases = db.prepare(RELEASES).all(since).map((row) => ({ ...approval, at: Date.parse(String(row['created_at'])), tickets: [] }));
  const starts = db.prepare(TAPPED_STARTS).all(since)
    .map((row) => ({ ...approval, at: Date.parse(String(row['requested_at'])), tickets: [String(row['ticket'])] }));
  return [...releases, ...starts];
}

function firstFullDay(db: DatabaseSync, query: string): string | undefined {
  const first = db.prepare(query).get()?.['first'];
  return typeof first === 'string' ? dayOf(Date.parse(first) + MS_PER_DAY) : undefined;
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, DAY_LENGTH);
}

export function asksRows(db: DatabaseSync, now: Date): AsksRow[] {
  const today = Date.parse(dayOf(now.getTime()));
  const since = new Date(today - REPORT_DAYS * MS_PER_DAY - REPEAT_MS).toISOString();
  const sent = withoutRepeats(db.prepare(SENT).all(since).map(toNotice).flatMap(asksIn));
  const asks = [...sent, ...stamperAsks(db, since)];
  const noticesFrom = firstFullDay(db, FIRST_NOTICE);
  const measuredFrom: Record<AskSource, string | undefined> = {
    [LEON]: noticesFrom, [BULLPEN]: noticesFrom, [STAMPER]: firstFullDay(db, FIRST_RELEASE),
  };
  const days = Array.from({ length: REPORT_DAYS }, (_, back) => dayOf(today - (REPORT_DAYS - back) * MS_PER_DAY));
  return days.flatMap((day) => ([LEON, BULLPEN, STAMPER] as const).map((source) => {
    const from = measuredFrom[source];
    const mine = asks.filter((ask) => ask.source === source && dayOf(ask.at) === day).map(({ category, tickets }) => ({ category, tickets }));
    return { metric: `asks_raw_${source}` as const, day, value: from !== undefined && day >= from ? mine.length : null, detail: { asks: mine } };
  }));
}

export interface AsksReporterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  post: (rows: AsksRow[]) => Promise<void>;
}

export function createAsksReporter(deps: AsksReporterDeps): () => Promise<void> {
  let reported: string | undefined;
  return async () => {
    const today = dayOf(deps.now().getTime());
    if (reported === today) return;
    try {
      await deps.post(asksRows(deps.db, deps.now()));
      reported = today;
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: 'heartbeat', kind: 'error', payload: { stage: 'asks_report', message: errorMessage(error) } });
    }
  };
}
