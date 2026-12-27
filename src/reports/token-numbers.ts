import { z } from 'zod';

const DAY_MS = 24 * 60 * 60_000;
const WEEK_DAYS = 7;
const LAST_DAY_BEFORE_REPORT = 2;
const PERCENT = 100;
const DATE_CHARS = 10;
const MAC_CLAUDE_LABEL = 'Claude on your Mac';
const OPENROUTER_NOTE = 'OpenRouter use is not in the list price total';
const BASELINE = {
  advisorCalls: 425, advisorUsd: 311, waitShare: 0.044, failed: 217, readable: 531, rereviewed: 39, reviewed: 146, usdPerTicket: 23,
} as const;

const COST = z.object({ calls: z.number(), usd: z.number() });
const COSTS = z.record(z.string(), COST);

const COUNTER_DAY = z.object({
  day: z.string(),
  claude_calls: z.number(),
  wait_calls: z.number(),
  unpriced_calls: z.number(),
  advisor: COSTS,
  subagent_models: COSTS,
  context_bands: COSTS,
  reviews: z.object({ passed: z.number(), failed: z.number(), unclear: z.number() }),
  tickets_reviewed_7d: z.number(),
  tickets_rereviewed_7d: z.number(),
});
type CounterDay = z.output<typeof COUNTER_DAY>;

const PERIOD_DAY = z.object({
  start: z.string(),
  gaps: z.array(z.string()),
  equivalent_usd: z.number().nullable(),
  by_source: z.record(z.string(), z.number()),
  paid_usd: z.number(),
});
type PeriodDay = z.output<typeof PERIOD_DAY>;

export const SPEND_SCHEMA = z.object({
  sources: z.array(z.object({ id: z.string(), label: z.string(), reported_through: z.string() })),
  periods: z.object({ day: z.array(PERIOD_DAY) }),
  counters: z.object({
    first_day: z.string().nullable(), reported_through: z.string().nullable(), days: z.array(COUNTER_DAY),
  }).optional(),
});
type Spend = z.output<typeof SPEND_SCHEMA>;

interface Week {
  start: string;
  end: string;
  days: string[];
}

interface WeekFigures {
  week: Week;
  rows: PeriodDay[];
  complete: boolean;
  total: number;
  paid: number;
  gaps: string[];
  labels: string[];
  counters: CounterDay[] | undefined;
}

function shift(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, DATE_CHARS);
}

function weekEnding(end: string): Week {
  const start = shift(end, 1 - WEEK_DAYS);
  return { start, end, days: Array.from({ length: WEEK_DAYS }, (_, index) => shift(start, index)) };
}

function counterDays(spend: Spend, week: Week): CounterDay[] | undefined {
  const { counters } = spend;
  if (counters === undefined || counters.first_day === null || counters.reported_through === null) return undefined;
  if (counters.first_day > week.start || counters.reported_through <= week.end) return undefined;
  const rows = week.days.map((day) => counters.days.find((row) => row.day === day));
  return rows.every((row) => row !== undefined) ? rows : undefined;
}

function figures(spend: Spend, week: Week): WeekFigures {
  const rows = week.days.flatMap((day) => spend.periods.day.filter((row) => row.start === day));
  const gaps = [...new Set(rows.flatMap((row) => row.gaps).filter((gap) => !gap.startsWith(OPENROUTER_NOTE)))];
  if (rows.length < WEEK_DAYS) gaps.push(`Only ${rows.length} of ${WEEK_DAYS} days of spending records were available.`);
  return {
    week, rows, gaps, complete: gaps.length === 0,
    labels: spend.sources.map((source) => source.label),
    total: sum(rows.map((row) => row.equivalent_usd ?? 0)),
    paid: sum(rows.map((row) => row.paid_usd)),
    counters: counterDays(spend, week),
  };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function money(usd: number): string {
  return `$${Math.round(usd).toLocaleString('en-US')}`;
}

function finePercent(part: number, whole: number): string {
  return `${((part / whole) * PERCENT).toFixed(1)}%`;
}

function percent(part: number, whole: number): string {
  return `${Math.round((part / whole) * PERCENT)}%`;
}

function shownMoney(usd: number, complete: boolean): string {
  return complete ? money(usd) : `at least ${money(usd)} (incomplete)`;
}

function sourceUsd(week: WeekFigures, id: string): number {
  return sum(week.rows.map((row) => row.by_source[id] ?? 0));
}

function sourceComplete(week: WeekFigures, label: string): boolean {
  const unlabelled = (gap: string): boolean => !week.labels.some((known) => gap.startsWith(`${known}:`));
  return week.rows.length === WEEK_DAYS && !week.gaps.some((gap) => gap.startsWith(`${label}:`) || unlabelled(gap));
}

export function table(head: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const line = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;
  return [line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n');
}

function costSection(spend: Spend, now: WeekFigures, before: WeekFigures): string {
  const areas = spend.sources.filter((source) => source.id !== 'openrouter').map((source) => [
    source.label,
    ...[now, before].map((week) => shownMoney(sourceUsd(week, source.id), sourceComplete(week, source.label))),
  ]);
  const totals = (label: string, pick: (week: WeekFigures) => number): string[] =>
    [label, ...[now, before].map((week) => shownMoney(pick(week), week.complete))];
  return [
    '## What it cost',
    table(['Area', 'This week', 'Week before'], [
      ...areas,
      totals('**Total at list price**', (week) => week.total),
      totals('**What you really paid**', (week) => week.paid),
    ]),
    changeLine(now, before),
    'List price is what the same use would cost if paid per use. It is not a bill. "Really paid" is the flat '
    + 'subscriptions spread over the week, plus OpenRouter charges. The plan prices are assumed, not read from a bill. '
    + 'OpenRouter use is only in what you paid.',
  ].join('\n\n');
}

function changeLine(now: WeekFigures, before: WeekFigures): string {
  if (!now.complete || !before.complete || before.total === 0) {
    return 'No change figure: at least one of the two weeks is incomplete, so comparing them would mislead.';
  }
  const change = now.total - before.total;
  return `Change at list price: ${change < 0 ? 'down' : 'up'} ${money(Math.abs(change))} (${percent(Math.abs(change), before.total)}).`;
}

function costsOf(rows: readonly CounterDay[], field: 'advisor' | 'subagent_models' | 'context_bands'): Map<string, z.output<typeof COST>> {
  const totals = new Map<string, z.output<typeof COST>>();
  for (const [name, cost] of rows.flatMap((row) => Object.entries(row[field]))) {
    const old = totals.get(name) ?? { calls: 0, usd: 0 };
    totals.set(name, { calls: old.calls + cost.calls, usd: old.usd + cost.usd });
  }
  return totals;
}

const NOT_REPORTED = 'not reported';

function measure(week: WeekFigures, read: (rows: CounterDay[], week: WeekFigures) => string): string {
  return week.counters === undefined ? NOT_REPORTED : read(week.counters, week);
}

function advisorByHelpers(rows: CounterDay[]): string {
  const cost = costsOf(rows, 'advisor').get('sub') ?? { calls: 0, usd: 0 };
  return `${cost.calls} (${money(cost.usd)})`;
}

function sonnetShare(rows: CounterDay[]): string {
  const costs = [...costsOf(rows, 'subagent_models')];
  const total = sum(costs.map(([, cost]) => cost.usd));
  return total === 0 ? 'no helper use' : percent(sum(costs.filter(([model]) => model.includes('sonnet')).map(([, cost]) => cost.usd)), total);
}

function waitShare(rows: CounterDay[]): string {
  const calls = sum(rows.map((row) => row.claude_calls));
  return calls === 0 ? 'no calls' : finePercent(sum(rows.map((row) => row.wait_calls)), calls);
}

function failureShare(rows: CounterDay[]): string {
  const failed = sum(rows.map((row) => row.reviews.failed));
  const readable = failed + sum(rows.map((row) => row.reviews.passed));
  const unclear = sum(rows.map((row) => row.reviews.unclear));
  return readable === 0 ? `none readable (${unclear} unclear)` : `${percent(failed, readable)} (${failed} of ${readable}, ${unclear} unclear)`;
}

function reworkShare(rows: CounterDay[]): string {
  const last = rows.at(-1);
  if (last === undefined || last.tickets_reviewed_7d === 0) return 'no tickets reviewed';
  const { tickets_reviewed_7d: reviewed, tickets_rereviewed_7d: again } = last;
  return `${again} of ${reviewed} (${percent(again, reviewed)})`;
}

function usdPerTicket(rows: CounterDay[], week: WeekFigures): string {
  const reviewed = rows.at(-1)?.tickets_reviewed_7d ?? 0;
  const mac = sourceComplete(week, MAC_CLAUDE_LABEL);
  if (!mac || reviewed === 0) return mac ? 'no tickets reviewed' : NOT_REPORTED;
  return money(sourceUsd(week, 'mac_claude') / reviewed);
}

function savingsSection(now: WeekFigures, before: WeekFigures): string {
  const rows: Array<[string, string, (rows: CounterDay[], week: WeekFigures) => string]> = [
    ['Second-opinion calls made by helpers (aim: none)', `${BASELINE.advisorCalls} (${money(BASELINE.advisorUsd)})`, advisorByHelpers],
    ['Share of helper cost on the cheaper Sonnet model (aim: higher)', 'not recorded', sonnetShare],
    ['Calls spent only waiting or checking (aim: lower)', `about ${finePercent(BASELINE.waitShare, 1)}`, waitShare],
    ['Reviews that sent work back (aim: not higher)', `${percent(BASELINE.failed, BASELINE.readable)} (${BASELINE.failed} of ${BASELINE.readable})`, failureShare],
    ['Tickets reviewed twice or more (aim: not higher)', `${BASELINE.rereviewed} of ${BASELINE.reviewed} (${percent(BASELINE.rereviewed, BASELINE.reviewed)})`, reworkShare],
    ['Mac list price per reviewed ticket (aim: lower)', `about ${money(BASELINE.usdPerTicket)}`, usdPerTicket],
  ];
  return [
    '## Did the 27 December savings hold?',
    table(['Measure', 'Week of 22 Dec', 'Week before', 'This week'],
      rows.map(([label, baseline, read]) => [label, baseline, measure(before, read), measure(now, read)])),
    'Review results are read by matching words, so treat them as rough. These rows count Claude on your Mac only.',
  ].join('\n\n');
}

function breakdownSection(now: WeekFigures): string {
  const { counters } = now;
  if (counters === undefined) return '## Where the Mac money went\n\nThe Mac did not report these figures for the whole week.';
  const lines = (title: string, field: 'advisor' | 'subagent_models' | 'context_bands', names: Record<string, string> = {}): string => {
    const costs = [...costsOf(counters, field)].sort(([, one], [, two]) => two.usd - one.usd);
    const shown = costs.map(([name, cost]) => `- ${names[name] ?? name}: ${money(cost.usd)} (${cost.calls} calls)`);
    return [`**${title}**`, shown.length === 0 ? '- none' : shown.join('\n')].join('\n\n');
  };
  const unpriced = sum(counters.map((row) => row.unpriced_calls));
  return [
    '## Where the Mac money went',
    lines('Helpers, by model', 'subagent_models'),
    lines('Second-opinion calls', 'advisor', { main: 'by your own chats', sub: 'by helpers' }),
    lines('By how much the model had to re-read each call', 'context_bands'),
    ...(unpriced === 0 ? [] : [`${unpriced} calls had no known price and count as $0 here.`]),
  ].join('\n\n');
}

function missingSection(spend: Spend, now: WeekFigures, before: WeekFigures): string[] {
  const counters = spend.counters === undefined
    ? ['Workbench sent no helper, review or waiting counts.']
    : [[now, 'this week'] as const, [before, 'the week before'] as const]
      .filter(([week]) => week.counters === undefined)
      .map(([, name]) => `The Mac did not send complete helper, review and waiting counts for ${name}.`);
  const gaps = [...new Set([...now.gaps, ...before.gaps, ...counters])];
  return gaps.length === 0 ? [] : [`## Missing information\n\n${gaps.map((gap) => `- ${gap}`).join('\n')}`];
}

export function tokenNumbers(spend: Spend, reportDay: string): string {
  const now = figures(spend, weekEnding(shift(reportDay, -LAST_DAY_BEFORE_REPORT)));
  const before = figures(spend, weekEnding(shift(now.week.start, -1)));
  const intro = `Covers ${now.week.start} to ${now.week.end} (Monday to Sunday, Toronto days), compared with ${before.week.start} to ${before.week.end}. `
    + 'The weekly allowance resets Tuesday 1 am, but the Mac only reports once a day, at 8:15 pm, so these are the nearest seven full days.';
  return [intro, ...missingSection(spend, now, before), costSection(spend, now, before), savingsSection(now, before), breakdownSection(now)].join('\n\n');
}
