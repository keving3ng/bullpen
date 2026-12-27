import { nowSeconds, withoutUnreadModelWeeks } from "./readings.js";
import type { DayStart, UsageWindow, WindowReading } from "./readings.js";

export const PACE_TARGET = 0.98;
export const HARD_CEILING = 0.98;
export const NORMAL_RESERVE_PER_DAY = 0.1;
export const HIGH_RESERVE_PER_DAY = 0.05;
const SPRINTS: [Date, Date][] = [
	[new Date("2026-12-08T06:00:00Z"), new Date("2026-12-11T05:00:00Z")],
];
export const WEEK_PER_FIVE_HOUR = 0.1;
export const UNPACED_CEILING = 0.8;
const HIGH_PRIORITY = 1;
const WEEKLY_WINDOWS: UsageWindow[] = ["seven_day", "seven_day_opus"];
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_HOUR = 3_600;
const HOURS_PER_DAY = 24;
const PERCENT = 100;

export function reservePerDay(priority: number): number {
	return priority <= HIGH_PRIORITY
		? HIGH_RESERVE_PER_DAY
		: NORMAL_RESERVE_PER_DAY;
}

export function isSprint(now: Date): boolean {
	return SPRINTS.some(([start, end]) => now >= start && now < end);
}

export function pacedWindows(
	readings: WindowReading[],
	now: Date,
): WindowReading[] {
	return withoutUnreadModelWeeks(readings, now).filter(
		(reading) =>
			reading.window !== "five_hour" &&
			(WEEKLY_WINDOWS.includes(reading.window) ||
				reading.status === "allowed_warning"),
	);
}

function daysLeft(resetsAt: number, now: Date): number {
	return Math.max(0, resetsAt - nowSeconds(now)) / SECONDS_PER_DAY;
}

export function dailyCap(day: DayStart, priority: number): number {
	const daysLeftAtStart = (day.resetsAt - day.startedAt) / SECONDS_PER_DAY;
	const remaining = Math.max(0, PACE_TARGET - day.level);
	const share = daysLeftAtStart <= 1 ? remaining : remaining / daysLeftAtStart;
	const extra = priority <= HIGH_PRIORITY ? share : 0;
	return Math.min(PACE_TARGET, day.level + share + extra);
}

export function paceCeiling(
	reading: WindowReading,
	now: Date,
	priority: number,
	sprint: boolean = isSprint(now),
): number {
	if (reading.resetsAt === undefined) return UNPACED_CEILING;
	if (sprint) return PACE_TARGET;
	const reserveLimit =
		PACE_TARGET - reservePerDay(priority) * daysLeft(reading.resetsAt, now);
	if (reading.dayStart === undefined) return reserveLimit;
	return Math.min(dailyCap(reading.dayStart, priority), reserveLimit);
}

export function paceRetryAt(
	reading: WindowReading,
	usedAfterRun: number,
	priority: number,
	now: Date = new Date(),
	sprint: boolean = isSprint(now),
): number | undefined {
	if (reading.resetsAt === undefined) return undefined;
	if (reading.dayStart === undefined)
		return reserveRetryAt(reading, usedAfterRun, priority);
	if (usedAfterRun <= paceCeiling(reading, now, priority, sprint))
		return nowSeconds(now);
	const nextDay = Math.max(
		reading.dayStart.startedAt + SECONDS_PER_DAY,
		nowSeconds(now) + SECONDS_PER_HOUR,
	);
	return Math.min(
		reading.resetsAt,
		Math.max(nextDay, reserveRetryAt(reading, usedAfterRun, priority)),
	);
}

function reserveRetryAt(
	reading: WindowReading,
	usedAfterRun: number,
	priority: number,
): number {
	if (reading.resetsAt === undefined) return 0;
	const room = PACE_TARGET - usedAfterRun;
	if (room <= 0) return reading.resetsAt;
	return Math.ceil(
		reading.resetsAt - (room / reservePerDay(priority)) * SECONDS_PER_DAY,
	);
}

function percent(fraction: number): number {
	return Math.round(Math.max(0, fraction) * PERCENT);
}

function timeLeft(resetsAt: number, now: Date): string {
	const hours = Math.round(
		Math.max(0, resetsAt - nowSeconds(now)) / SECONDS_PER_HOUR,
	);
	if (hours < 2 * HOURS_PER_DAY) return `${hours}h`;
	return `${Math.round(hours / HOURS_PER_DAY)} days`;
}

function verdict(reading: WindowReading, now: Date, sprint: boolean): string {
	const used = reading.utilization;
	if (used >= HARD_CEILING) return "Nothing new starts.";
	if (used <= paceCeiling(reading, now, HIGH_PRIORITY + 1, sprint))
		return "All priorities can start.";
	if (used <= paceCeiling(reading, now, HIGH_PRIORITY, sprint))
		return "Only P0 and P1 can start.";
	return "Only P0 can start.";
}

function tightest(
	readings: WindowReading[],
	now: Date,
	sprint: boolean,
): WindowReading | undefined {
	const over = (reading: WindowReading): number =>
		reading.utilization - paceCeiling(reading, now, HIGH_PRIORITY + 1, sprint);
	return [...pacedWindows(readings, now)].sort((a, b) => over(b) - over(a))[0];
}

export function weeklyPaceLine(
	readings: WindowReading[],
	now: Date,
	sprint: boolean = isSprint(now),
): string | undefined {
	const week = tightest(readings, now, sprint);
	if (week === undefined) return undefined;
	const resets =
		week.resetsAt === undefined || week.resetsAt <= nowSeconds(now)
			? ""
			: `, resets in ${timeLeft(week.resetsAt, now)}`;
	const limit = paceCeiling(week, now, HIGH_PRIORITY + 1, sprint);
	const sprintNote = sprint ? " Sprint mode is on." : "";
	return `Week ${percent(week.utilization)}% used, ${percent(1 - week.utilization)}% left${resets}. Pace line for P2 and P3 is ${percent(limit)}%. ${verdict(week, now, sprint)}${sprintNote}`;
}

export function isWeeklyPaceTight(
	readings: WindowReading[],
	now: Date,
	sprint: boolean = isSprint(now),
	weeklyRunCost: number = 0,
): boolean {
	const week = tightest(readings, now, sprint);
	return (
		week !== undefined &&
		week.utilization + weeklyRunCost >
			paceCeiling(week, now, HIGH_PRIORITY + 1, sprint)
	);
}
