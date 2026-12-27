import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchHistoryReader } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { implementationSeconds, median, timelineOf } from '../history/flow.js';
import { doneTaskFromJson, taskEventFromJson } from '../history/records.js';
import { byTask, shippedChanges, UNKNOWN } from '../history/shipped.js';
import type { Known } from '../history/shipped.js';
import { bullpenRecords } from '../history/source.js';
import type { QueryFn } from '../leon/agent.js';
import { appendEvent } from '../store/events.js';
import { COMPLEXITY_REPORT_JOB_NAME } from '../store/jobs.js';
import type { Redactor } from '../store/redact.js';
import { MAX_COMPLEXITY, MIN_COMPLEXITY } from '../triage/complexity.js';
import { CHECK_EVENT, heldOutSection, scoreHeldOut } from './held-out.js';
import type { HeldOutDeps } from './held-out.js';
import { table } from './token-numbers.js';
import type { ReportUsage, WeeklyReport } from './weekly.js';

const FIRST_REPORT_DAY = '2027-01-05';
const RUN_STATS_TICKET = 'INFRA-196';
const DAY_MS = 24 * 60 * 60_000;
const WEEK_DAYS = 7;
const EARLIER_DAYS = 28;
const MS_PER_HOUR = 3_600_000;
const SECONDS_PER_HOUR = 3_600;
const MINUTES_PER_HOUR = 60;
const PERCENT = 100;
const MIN_TICKETS_TO_JUDGE = 5;
const DATE_CHARS = 10;

export interface ComplexityReportDeps extends HeldOutDeps {
  db: DatabaseSync;
  redactor: Redactor;
  history: WorkbenchHistoryReader;
  now: () => Date;
}

interface Outcome {
  level: number | undefined;
  finishedAt: number;
  workHours: Known<number>;
  reworked: Known<boolean>;
  runUsd: Known<number>;
  runHours: Known<number>;
}

function runHoursByTicket(db: DatabaseSync): Map<string, Known<number>> {
  const hours = new Map<string, Known<number>>();
  const rows = db.prepare('SELECT runs.ticket AS ticket, seen_at_ms - started_at_ms AS ms FROM runs LEFT JOIN run_reports ON run_reports.run_id = runs.id').all();
  for (const row of rows) {
    const ticket = String(row['ticket']);
    const sofar = hours.get(ticket) ?? 0;
    hours.set(ticket, row['ms'] === null || sofar === UNKNOWN ? UNKNOWN : sofar + Number(row['ms']) / MS_PER_HOUR);
  }
  return hours;
}

function levelOf(complexity: number | undefined): number | undefined {
  return complexity !== undefined && complexity >= MIN_COMPLEXITY && complexity <= MAX_COMPLEXITY ? complexity : undefined;
}

async function readOutcomes(deps: ComplexityReportDeps): Promise<Outcome[]> {
  const [rawTasks, rawEvents] = await Promise.all([deps.history.listDoneTasks(), deps.history.listEvents()]);
  const tasks = rawTasks.flatMap((raw) => doneTaskFromJson(raw) ?? []);
  const events = rawEvents.flatMap((raw) => taskEventFromJson(raw) ?? []);
  const levels = new Map(tasks.map((task) => [task.id, levelOf(task.complexity)]));
  const eventsOf = byTask(events);
  const runHours = runHoursByTicket(deps.db);
  return shippedChanges(tasks, events, bullpenRecords(deps.db)).map((change) => {
    const seconds = implementationSeconds(timelineOf(eventsOf.get(change.ticket) ?? []));
    return {
      level: levels.get(change.ticket), finishedAt: Date.parse(change.shipped_at), workHours: seconds === undefined ? UNKNOWN : seconds / SECONDS_PER_HOUR,
      reworked: change.reworked, runUsd: change.claude_cost_usd, runHours: runHours.get(change.ticket) ?? UNKNOWN,
    };
  });
}

function known<T>(values: readonly Known<T>[]): T[] {
  return values.filter((value): value is T => value !== UNKNOWN);
}

function middle(values: readonly Known<number>[], show: (value: number) => string): string {
  const numbers = known(values);
  return numbers.length === 0 ? 'unknown' : `${show(median(numbers))} (${numbers.length})`;
}

function duration(hours: number): string {
  return hours < 1 ? `${Math.round(hours * MINUTES_PER_HOUR)} min` : `${hours.toFixed(1)} h`;
}

function reworkShare(outcomes: readonly Outcome[]): string {
  const answers = known(outcomes.map((outcome) => outcome.reworked));
  return answers.length === 0 ? 'unknown' : `${Math.round((answers.filter(Boolean).length / answers.length) * PERCENT)}% (${answers.length})`;
}

function byLevel(outcomes: readonly Outcome[]): [level: number, outcomes: Outcome[]][] {
  const levels = Array.from({ length: MAX_COMPLEXITY - MIN_COMPLEXITY + 1 }, (_, index) => MIN_COMPLEXITY + index);
  return levels.map((level): [number, Outcome[]] => [level, outcomes.filter((outcome) => outcome.level === level)]).filter(([, own]) => own.length > 0);
}

function orderLine(outcomes: readonly Outcome[]): string {
  const judged = byLevel(outcomes)
    .map(([level, own]) => ({ level, hours: known(own.map((outcome) => outcome.workHours)) }))
    .filter(({ hours }) => hours.length >= MIN_TICKETS_TO_JUDGE)
    .map(({ level, hours }) => ({ level, hours: median(hours) }));
  if (judged.length < 2) return `Too few tickets to say whether higher scores took longer (it needs two levels with ${MIN_TICKETS_TO_JUDGE} timed tickets each).`;
  const wrong = judged.flatMap((entry, index) => {
    const lower = judged[index - 1];
    return lower !== undefined && entry.hours < lower.hours ? [`level ${entry.level} was quicker than level ${lower.level}`] : [];
  });
  const levels = judged.map(({ level }) => level).join(', ');
  return wrong.length === 0 ? `Higher scores took as long or longer at every level with enough tickets (${levels}).` : `Out of order: ${wrong.join('; ')} (levels with enough tickets: ${levels}).`;
}

function periodSection(title: string, all: readonly Outcome[], from: number, to: number): string {
  const outcomes = all.filter((outcome) => outcome.finishedAt >= from && outcome.finishedAt < to);
  const scored = outcomes.filter((outcome) => outcome.level !== undefined);
  const days = `${new Date(from).toISOString().slice(0, DATE_CHARS)} to ${new Date(to).toISOString().slice(0, DATE_CHARS)}`;
  const intro = `${days}: ${scored.length} finished tickets had a score, ${outcomes.length - scored.length} had none and are left out.`;
  if (scored.length === 0) return [`### ${title}`, intro].join('\n\n');
  return [
    `### ${title}`,
    intro,
    table(['Score', 'Tickets', 'Start to finish', 'Sent back', 'Run cost', 'Run time'], byLevel(scored).map(([level, own]) => [
      String(level), String(own.length), middle(own.map((outcome) => outcome.workHours), duration), reworkShare(own),
      middle(own.map((outcome) => outcome.runUsd), (usd) => `$${usd.toFixed(2)}`), middle(own.map((outcome) => outcome.runHours), duration),
    ])),
    orderLine(scored),
  ].join('\n\n');
}

async function runStatsStatus(deps: ComplexityReportDeps): Promise<string> {
  try {
    return (await deps.getTicket(RUN_STATS_TICKET)).status;
  } catch (error) {
    return `unreadable (${errorMessage(error)})`;
  }
}

function gapSection(status: string): string {
  const reason = status === 'done'
    ? `Manta's run figures (${RUN_STATS_TICKET}) are ready, but this report does not read them yet. It needs a change to switch over.`
    : `Manta cannot give run cost and time yet (${RUN_STATS_TICKET} is ${status}).`;
  return `## Missing information\n\n${reason} Until then, run cost and time come from Bullpen's own records. They cover only work Bullpen ran itself, and a ticket with any unrecorded run counts as unknown.`;
}

function counted(query: QueryFn, usage: ReportUsage): QueryFn {
  return (params) => (async function* () {
    for await (const message of query(params)) {
      if (message.type === 'result') usage.tokens += message.usage.input_tokens + message.usage.output_tokens;
      yield message;
    }
  })();
}

export function complexityReport(deps: ComplexityReportDeps): WeeklyReport {
  return {
    name: COMPLEXITY_REPORT_JOB_NAME,
    heading: 'Weekly complexity report',
    firstDay: FIRST_REPORT_DAY,
    build: async (usage) => {
      const now = deps.now();
      const outcomes = await readOutcomes(deps);
      const runStats = await runStatsStatus(deps);
      const check = await scoreHeldOut({ ...deps, query: counted(deps.query, usage) });
      const weekStart = now.getTime() - WEEK_DAYS * DAY_MS;
      return {
        content: [
          'Compares the 1 to 10 complexity score on each finished ticket with what the ticket really took. Nothing changes by itself: Tess\'s prompt changes only after Kevin approves a proposal.',
          '## Scores against what happened',
          'Times and costs are the middle value; the number in brackets is how many tickets had that figure. "Start to finish" runs from the first claim until the work was handed in, with any waiting in between. "Sent back" is the share that needed rework.',
          periodSection('Last 7 days', outcomes, weekStart, now.getTime()),
          periodSection(`The ${EARLIER_DAYS} days before`, outcomes, weekStart - EARLIER_DAYS * DAY_MS, weekStart),
          heldOutSection(deps.db, check),
          gapSection(runStats),
        ].join('\n\n'),
        findings: 0,
        commit: (docId) => {
          appendEvent(deps.db, deps.redactor, {
            actor: 'report', kind: CHECK_EVENT,
            payload: { at: now.toISOString(), docId, ...check, runStatsSource: 'bullpen_records', runStatsTicketStatus: runStats },
          });
        },
        followUp: async () => undefined,
      };
    },
  };
}
