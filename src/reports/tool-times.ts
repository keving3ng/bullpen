import { z } from 'zod';
import { table } from './table.js';

const SECONDS_PER_MINUTE = 60;
const SHORT_SECONDS = 10;
const LONG_SECONDS = 90;

const KINDS = [
  ['tests', 'Test runs (with anything chained to them)'],
  ['waiting', 'Sleeping and polling'],
  ['scripts', 'Python and node scripts'],
  ['git', 'git'],
  ['search', 'Searching and reading by shell'],
  ['build', 'Build, lint, install'],
  ['advisor', 'Second-opinion calls'],
  ['docker', 'Docker'],
  ['workbench', 'Workbench tools'],
  ['manta', 'Manta tools'],
  ['other', 'Everything else'],
] as const;

const KIND = z.object({ calls: z.number().positive(), median_s: z.number(), p95_s: z.number(), p99_s: z.number(), blocked_hours: z.number() });
type Kind = z.output<typeof KIND>;

const TOOL_WEEKS = z.array(z.object({
  week: z.string(),
  calls: z.number().positive(),
  sleep_checked: z.boolean(),
  kinds: z.record(z.string(), KIND),
}));
type ToolWeek = z.output<typeof TOOL_WEEKS>[number];

function duration(seconds: number): string {
  if (seconds >= LONG_SECONDS) return `${(seconds / SECONDS_PER_MINUTE).toFixed(1)} min`;
  return `${seconds.toFixed(seconds < SHORT_SECONDS ? 2 : 0)} s`;
}

function hours(value: number): string {
  return `${value.toFixed(1)} h`;
}

function signed(change: number, shown: (size: number) => string): string {
  const size = shown(Math.abs(change));
  if (size === shown(0)) return 'no change';
  return `${change < 0 ? '-' : '+'}${size}`;
}

function withChange(now: number, before: number | undefined, shown: (value: number) => string): string {
  return before === undefined ? shown(now) : `${shown(now)} (${signed(now - before, shown)})`;
}

function row(label: string, now: Kind | undefined, before: Kind | undefined, compared: boolean): string[] {
  const oldHours = compared ? before?.blocked_hours ?? 0 : undefined;
  if (now === undefined) return [label, '0', 'no calls', 'no calls', 'no calls', withChange(0, oldHours, hours)];
  return [
    label,
    withChange(now.calls, compared ? before?.calls ?? 0 : undefined, (count) => count.toLocaleString('en-US')),
    withChange(now.median_s, before?.median_s, duration),
    withChange(now.p95_s, before?.p95_s, duration),
    withChange(now.p99_s, before?.p99_s, duration),
    withChange(now.blocked_hours, oldHours, hours),
  ];
}

function notes(now: ToolWeek, before: ToolWeek | undefined, beforeStart: string): string[] {
  const unchecked = [now, before].filter((week) => week !== undefined && !week.sleep_checked).map((week) => week?.week);
  return [
    ...(before === undefined ? [`No change is shown: the Mac sent no reading for the week of ${beforeStart}.`] : ['Changes in brackets are against the week before.']),
    ...(unchecked.length === 0 ? [] : [`Times for the week of ${unchecked.join(' and ')} may include time the Mac was asleep, because its sleep record did not reach back that far.`]),
    'Claude on your Mac only. Not counted: waiting for your answer, waiting for a helper to finish, starting background jobs and refused calls. '
    + 'Median is the typical call, p95 is what 1 call in 20 exceeds and p99 what 1 in 100 exceeds. Hours blocked is how long agents were stuck on that kind of call.',
  ];
}

function body(sent: unknown, start: string, beforeStart: string): string {
  if (sent === undefined) return 'Not reported: Workbench sent no tool call times. They are missing, not zero.';
  const weeks = TOOL_WEEKS.safeParse(sent);
  if (!weeks.success) return 'Not reported: the tool call times Workbench sent could not be read. They are missing, not zero.';
  const now = weeks.data.find((week) => week.week === start);
  if (now === undefined) return `Not reported: the Mac sent no reading for the week of ${start}. The times are missing, not zero.`;
  const before = weeks.data.find((week) => week.week === beforeStart);
  const rows = KINDS.map(([kind, label]) => row(label, now.kinds[kind], before?.kinds[kind], before !== undefined));
  return [table(['Kind of call', 'Calls', 'Median', 'p95', 'p99', 'Hours blocked'], rows), ...notes(now, before, beforeStart)].join('\n\n');
}

export function toolTimesSection(sent: unknown, start: string, beforeStart: string): string {
  return `## How long tool calls took\n\n${body(sent, start, beforeStart)}`;
}
