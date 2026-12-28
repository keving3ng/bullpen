import type { DatabaseSync } from "node:sqlite";
import { nowSeconds, storedReadings } from "./readings.js";
import type { DayStart, WindowReading } from "./readings.js";

export const REFILL_DROP = 0.1;
export const CONFIRM_TOLERANCE = 0.02;

const ROW_ID = 1;
const RESET_TOLERANCE_S = 60;

function sameReset(a: number | undefined, b: number | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a - b) <= RESET_TOLERANCE_S;
}

interface Pending {
	level: number;
	observedAt: number;
}

export interface DailyState {
	day: string | undefined;
	resetsAt: number | undefined;
	level: number | undefined;
	startedAt: number | undefined;
	pending: Pending | undefined;
}

export const NO_DAILY_STATE: DailyState = {
	day: undefined,
	resetsAt: undefined,
	level: undefined,
	startedAt: undefined,
	pending: undefined,
};

export function localDay(at: Date, tz: string): string {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(at);
}

function startOfDay(
	day: string,
	level: number,
	at: number,
	resetsAt: number,
): DailyState {
	return { day, resetsAt, level, startedAt: at, pending: undefined };
}

export function nextDailyState(
	state: DailyState,
	reading: WindowReading,
	day: string,
): DailyState {
	if (reading.status !== "allowed" || reading.resetsAt === undefined)
		return state;
	const at = nowSeconds(new Date(reading.observedAt));
	const u = reading.utilization;
	const resetsAt = reading.resetsAt;
	if (
		state.day !== day ||
		state.level === undefined ||
		!sameReset(state.resetsAt, resetsAt)
	)
		return startOfDay(day, u, at, resetsAt);
	if (
		state.pending !== undefined &&
		Math.abs(u - state.pending.level) <= CONFIRM_TOLERANCE
	)
		return startOfDay(day, u, at, resetsAt);
	if (u <= state.level - REFILL_DROP)
		return { ...state, pending: { level: u, observedAt: at } };
	return { ...state, pending: undefined };
}

function loadState(db: DatabaseSync): DailyState {
	const row = db
		.prepare(
			"SELECT day, level, started_at, resets_at, pending_level, pending_observed_at FROM daily_pace WHERE id = ?",
		)
		.get(ROW_ID);
	if (row === undefined) return NO_DAILY_STATE;
	const pending: Pending | undefined =
		row["pending_level"] === null
			? undefined
			: {
					level: Number(row["pending_level"]),
					observedAt: Number(row["pending_observed_at"]),
				};
	return {
		day: String(row["day"]),
		resetsAt: Number(row["resets_at"]),
		level: Number(row["level"]),
		startedAt: Number(row["started_at"]),
		pending,
	};
}

function saveState(db: DatabaseSync, state: DailyState): void {
	db.prepare(
		`INSERT INTO daily_pace (id, day, level, started_at, resets_at, pending_level, pending_observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET day = excluded.day, level = excluded.level, started_at = excluded.started_at,
       resets_at = excluded.resets_at, pending_level = excluded.pending_level, pending_observed_at = excluded.pending_observed_at`,
	).run(
		ROW_ID,
		state.day ?? "",
		state.level ?? 0,
		state.startedAt ?? 0,
		state.resetsAt ?? 0,
		state.pending?.level ?? null,
		state.pending?.observedAt ?? null,
	);
}

export function updateDailyPace(
	db: DatabaseSync,
	readings: WindowReading[],
	tz: string,
): void {
	const weekly = readings.find((reading) => reading.window === "seven_day");
	if (weekly === undefined) return;
	const day = localDay(new Date(weekly.observedAt), tz);
	saveState(db, nextDailyState(loadState(db), weekly, day));
}

export function withDailyPace(
	db: DatabaseSync,
	readings: WindowReading[],
	now: Date,
	tz: string,
): WindowReading[] {
	const stored = loadState(db);
	if (
		stored.level === undefined ||
		stored.startedAt === undefined ||
		stored.resetsAt === undefined
	)
		return readings;
	const state = stored.day === localDay(now, tz) ? stored : startNewDay(db, stored, now, tz);
	if (state === undefined) {
		const lastResetsAt = stored.resetsAt;
		return readings.map((reading) => keepingLastReset(reading, lastResetsAt, now, tz));
	}
	const dayStart: DayStart = {
		level: state.level ?? stored.level,
		startedAt: state.startedAt ?? nowSeconds(now),
		resetsAt: state.resetsAt ?? stored.resetsAt,
	};
	const lastReset = state.resetsAt !== undefined && state.resetsAt > nowSeconds(now) ? state.resetsAt : undefined;
	return readings.map((reading) => {
		if (reading.window !== "seven_day") return reading;
		const resetsAt = reading.resetsAt ?? lastReset;
		if (resetsAt === undefined || !sameReset(resetsAt, dayStart.resetsAt))
			return reading;
		return { ...reading, resetsAt, dayStart };
	});
}

function keepingLastReset(reading: WindowReading, lastResetsAt: number, now: Date, tz: string): WindowReading {
	if (reading.window !== "seven_day" || reading.status !== "allowed" || reading.resetsAt !== undefined) return reading;
	const readToday = localDay(new Date(reading.observedAt), tz) === localDay(now, tz);
	return readToday && lastResetsAt > nowSeconds(now) ? { ...reading, resetsAt: lastResetsAt } : reading;
}

function startNewDay(db: DatabaseSync, stored: DailyState, now: Date, tz: string): DailyState | undefined {
	const today = localDay(now, tz);
	const todays = storedReadings(db).find(
		(reading) => reading.window === "seven_day" && reading.status === "allowed" && localDay(new Date(reading.observedAt), tz) === today,
	);
	if (todays === undefined) return undefined;
	const next = startOfDay(today, todays.utilization, nowSeconds(new Date(todays.observedAt)), stored.resetsAt ?? nowSeconds(now));
	saveState(db, next);
	return next;
}
