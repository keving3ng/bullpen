export type Weekday = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';

export type Schedule =
  | { kind: 'every'; minutes: number }
  | { kind: 'days'; days: Weekday[]; hour: number; minute: number }
  | { kind: 'monthly'; day: number; hour: number; minute: number }
  /** Fires once, at a local date and time. The scheduler never refires at or before a job's last fire. */
  | { kind: 'once'; year: number; month: number; day: number; hour: number; minute: number };

export type Band = 'overnight' | 'morning' | 'daytime';

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: Weekday;
}

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleError';
  }
}

const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const EVERY_MINUTES_ALLOWED: readonly number[] = [5, 10, 15, 20, 30, 60];
const MAX_MONTHLY_DAY = 28;
const MAX_HOUR = 23;
const MAX_MINUTE = 59;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const LOOKBACK_DAYS = 32;
const OVERNIGHT_START_HOUR = 23;
const MORNING_START_HOUR = 7;
const DAYTIME_START_HOUR = 9;

const EVERY_PATTERN = /^every (\d+)m$/;
const MONTHLY_PATTERN = /^monthly (\d+) (\S+)$/;
const DAYS_PATTERN = /^days (\S+) (\S+)$/;
const DAILY_PATTERN = /^daily (\S+)$/;
const TIME_PATTERN = /^(\d{2}):(\d{2})$/;
const ONCE_PATTERN = /^once (\d{4})-(\d{2})-(\d{2}) (\S+)$/;
const MAX_MONTH = 12;

interface TimeOfDay {
  hour: number;
  minute: number;
}

function parseTime(text: string): TimeOfDay {
  const match = TIME_PATTERN.exec(text);
  if (match === null) throw new ScheduleError(`bad time "${text}": expected HH:MM`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > MAX_HOUR || minute > MAX_MINUTE) throw new ScheduleError(`bad time "${text}": hour must be 00-23 and minute 00-59`);
  return { hour, minute };
}

function isWeekday(text: string): text is Weekday {
  return WEEKDAYS.some((weekday) => weekday === text);
}

function parseDays(text: string): Weekday[] {
  const days: Weekday[] = [];
  for (const name of text.split(',')) {
    if (!isWeekday(name)) throw new ScheduleError(`bad weekday "${name}": expected one of ${WEEKDAYS.join(',')}`);
    if (!days.includes(name)) days.push(name);
  }
  return days;
}

function parseOnce(year: number, month: number, day: number, time: string): Schedule {
  const probe = new Date(Date.UTC(year, month - 1, day));
  const isRealDate = month >= 1 && month <= MAX_MONTH && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
  if (!isRealDate) throw new ScheduleError(`bad date "${year}-${month}-${day}": expected a real YYYY-MM-DD`);
  return { kind: 'once', year, month, day, ...parseTime(time) };
}

export function parseSchedule(text: string): Schedule {
  const every = EVERY_PATTERN.exec(text);
  if (every !== null) {
    const minutes = Number(every[1]);
    if (!EVERY_MINUTES_ALLOWED.includes(minutes)) {
      throw new ScheduleError(`bad interval "${minutes}m": expected one of ${EVERY_MINUTES_ALLOWED.join(',')}`);
    }
    return { kind: 'every', minutes };
  }
  const daily = DAILY_PATTERN.exec(text);
  if (daily !== null) {
    return { kind: 'days', days: [...WEEKDAYS], ...parseTime(daily[1] ?? '') };
  }
  const days = DAYS_PATTERN.exec(text);
  if (days !== null) {
    return { kind: 'days', days: parseDays(days[1] ?? ''), ...parseTime(days[2] ?? '') };
  }
  const once = ONCE_PATTERN.exec(text);
  if (once !== null) return parseOnce(Number(once[1]), Number(once[2]), Number(once[3]), once[4] ?? '');
  const monthly = MONTHLY_PATTERN.exec(text);
  if (monthly !== null) {
    const day = Number(monthly[1]);
    if (day < 1 || day > MAX_MONTHLY_DAY) throw new ScheduleError(`bad day of month "${day}": expected 1-${MAX_MONTHLY_DAY}`);
    return { kind: 'monthly', day, ...parseTime(monthly[2] ?? '') };
  }
  throw new ScheduleError(`unrecognised schedule "${text}": expected "every <N>m", "daily HH:MM", "days <list> HH:MM", "monthly <day> HH:MM" or "once YYYY-MM-DD HH:MM"`);
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(tz);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  });
  formatterCache.set(tz, created);
  return created;
}

function toWeekday(name: string): Weekday {
  const key = name.slice(0, 3).toLowerCase();
  if (!isWeekday(key)) throw new Error(`unexpected weekday "${name}" from Intl`);
  return key;
}

export function localParts(at: Date, tz: string): LocalParts {
  const fields = new Map<string, string>();
  for (const part of formatterFor(tz).formatToParts(at)) fields.set(part.type, part.value);
  const read = (type: string): string => fields.get(type) ?? '';
  return {
    year: Number(read('year')),
    month: Number(read('month')),
    day: Number(read('day')),
    hour: Number(read('hour')),
    minute: Number(read('minute')),
    weekday: toWeekday(read('weekday')),
  };
}

function partsAsUtcMs(parts: LocalParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

function offsetMs(at: Date, tz: string): number {
  const wholeMinuteUtc = Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS;
  return partsAsUtcMs(localParts(at, tz)) - wholeMinuteUtc;
}

interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

/**
 * The instant a local wall-clock time occurs on a calendar day.
 * Spring-forward: a nonexistent local time has no instant (undefined), so that day does not fire.
 * Fall-back: an ambiguous local time resolves to its first (earlier) occurrence.
 */
function instantOfLocalTime(date: CalendarDay, time: TimeOfDay, tz: string): Date | undefined {
  const wallClockAsUtcMs = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  const offsets = new Set([
    offsetMs(new Date(wallClockAsUtcMs - DAY_MS), tz),
    offsetMs(new Date(wallClockAsUtcMs + DAY_MS), tz),
  ]);
  const matches: Date[] = [];
  for (const offset of offsets) {
    const candidate = new Date(wallClockAsUtcMs - offset);
    if (partsAsUtcMs(localParts(candidate, tz)) === wallClockAsUtcMs) matches.push(candidate);
  }
  matches.sort((a, b) => a.getTime() - b.getTime());
  return matches[0];
}

function weekdayOf(date: CalendarDay): Weekday {
  return WEEKDAYS[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()] ?? 'sun';
}

function matchesDay(schedule: Extract<Schedule, { kind: 'days' | 'monthly' }>, date: CalendarDay): boolean {
  if (schedule.kind === 'monthly') return date.day === schedule.day;
  return schedule.days.includes(weekdayOf(date));
}

function latestEveryFire(minutes: number, now: Date): Date {
  const intervalMs = minutes * MINUTE_MS;
  return new Date(Math.floor(now.getTime() / intervalMs) * intervalMs);
}

function calendarDayBack(today: CalendarDay, daysBack: number): CalendarDay {
  const moved = new Date(Date.UTC(today.year, today.month - 1, today.day - daysBack));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

/** The local date and time as an instant (undefined if it does not exist in `tz`, e.g. spring-forward). */
export function onceInstant(s: Extract<Schedule, { kind: 'once' }>, tz: string): Date | undefined {
  return instantOfLocalTime({ year: s.year, month: s.month, day: s.day }, s, tz);
}

function onceFireAtOrBefore(s: Extract<Schedule, { kind: 'once' }>, now: Date, tz: string): Date | undefined {
  const fire = onceInstant(s, tz);
  return fire !== undefined && fire.getTime() <= now.getTime() ? fire : undefined;
}

export function latestFireAtOrBefore(s: Schedule, now: Date, tz: string): Date | undefined {
  if (s.kind === 'every') return latestEveryFire(s.minutes, now);
  if (s.kind === 'once') return onceFireAtOrBefore(s, now, tz);
  const today = localParts(now, tz);
  for (let daysBack = 0; daysBack <= LOOKBACK_DAYS; daysBack += 1) {
    const date = calendarDayBack(today, daysBack);
    if (!matchesDay(s, date)) continue;
    const fire = instantOfLocalTime(date, s, tz);
    if (fire !== undefined && fire.getTime() <= now.getTime()) return fire;
  }
  return undefined;
}

export function bandAt(at: Date, tz: string): Band {
  const { hour } = localParts(at, tz);
  if (hour >= OVERNIGHT_START_HOUR || hour < MORNING_START_HOUR) return 'overnight';
  if (hour < DAYTIME_START_HOUR) return 'morning';
  return 'daytime';
}

/** Parses a local `HH:MM` (00:00-23:59); throws ScheduleError otherwise. */
export function parseTimeOfDay(text: string): { hour: number; minute: number } {
  return parseTime(text);
}

/** Days tried for the next occurrence of a local time: today, tomorrow, and one more for a DST gap. */
const NEXT_LOCAL_TIME_DAYS = 3;

/**
 * The first instant strictly after `now` at which the local clock in `tz` reads `time`: today if
 * that is still ahead, otherwise tomorrow. A day where the time does not exist (spring-forward) is skipped.
 */
export function nextLocalTime(time: { hour: number; minute: number }, now: Date, tz: string): Date {
  const today = localParts(now, tz);
  for (let daysAhead = 0; daysAhead < NEXT_LOCAL_TIME_DAYS; daysAhead += 1) {
    const date = calendarDayBack(today, -daysAhead);
    const instant = instantOfLocalTime(date, time, tz);
    if (instant !== undefined && instant.getTime() > now.getTime()) return instant;
  }
  throw new ScheduleError(`no upcoming ${time.hour}:${time.minute} in ${tz}`);
}
