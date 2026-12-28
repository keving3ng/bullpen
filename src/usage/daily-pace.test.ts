import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../store/db.js";
import { Redactor } from "../store/redact.js";
import { Pacer } from "./pacer.js";
import {
	localDay,
	nextDailyState,
	NO_DAILY_STATE,
	updateDailyPace,
	withDailyPace,
} from "./daily-pace.js";
import type { DailyState } from "./daily-pace.js";
import { latestReadings, recordReadings } from "./readings.js";
import type { WindowReading } from "./readings.js";
import { dailyCap, paceCeiling, paceRetryAt } from "./weekly-pace.js";

const RESET = 1798524000;
const START = 1798096025;
const HOUR_S = 3600;
const MINUTE_S = 60;
const DAY_S = 86400;
const TOL = 1e-5;
const TZ = "America/Toronto";

function iso(epoch: number): string {
	return new Date(epoch * 1000).toISOString();
}

function weekly(
	utilization: number,
	at: number,
	resetsAt: number | undefined = RESET,
	status: WindowReading["status"] = "allowed",
): WindowReading {
	return {
		window: "seven_day",
		utilization,
		resetsAt,
		status,
		observedAt: iso(at),
		source: "coordinator",
	};
}

function dayOf(at: number): string {
	return localDay(new Date(at * 1000), TZ);
}

function fold(readings: WindowReading[]): DailyState {
	return readings.reduce(
		(state, reading) =>
			nextDailyState(
				state,
				reading,
				dayOf(Date.parse(reading.observedAt) / 1000),
			),
		NO_DAILY_STATE,
	);
}

test("the first reading of a day sets the day level and start", () => {
	const state = fold([weekly(0.12, START)]);
	assert.equal(state.level, 0.12);
	assert.equal(state.startedAt, START);
	assert.equal(state.day, dayOf(START));
});

test("a drop well below the level is a candidate; the next agreeing reading sets the level again", () => {
	const day = [weekly(0.5, START - HOUR_S), weekly(0.12, START)];
	assert.equal(fold(day).level, 0.5);
	assert.notEqual(fold(day).pending, undefined);
	const refilled = fold([...day, weekly(0.13, START + 10 * MINUTE_S)]);
	assert.equal(refilled.level, 0.13);
	assert.equal(refilled.startedAt, START + 10 * MINUTE_S);
	assert.equal(refilled.pending, undefined);
});

test("a wrong high reading is ignored: the level does not move", () => {
	const state = fold([weekly(0.3, START), weekly(0.9, START + MINUTE_S)]);
	assert.equal(state.level, 0.3);
	assert.equal(state.pending, undefined);
});

test("a wrong low reading that is not repeated does nothing", () => {
	const state = fold([
		weekly(0.3, START),
		weekly(0.05, START + MINUTE_S),
		weekly(0.31, START + 2 * MINUTE_S),
	]);
	assert.equal(state.level, 0.3);
	assert.equal(state.pending, undefined);
});

test("a warning reading does not change the day", () => {
	const state = fold([
		weekly(0.3, START),
		weekly(0.02, START + MINUTE_S, RESET, "allowed_warning"),
	]);
	assert.equal(state.level, 0.3);
	assert.equal(state.pending, undefined);
});

test("a reading without a reset time changes nothing", () => {
	const before = fold([weekly(0.3, START)]);
	assert.deepEqual(
		fold([weekly(0.3, START), { ...weekly(0.9, START + MINUTE_S), resetsAt: undefined }]),
		before,
	);
});

test("a new reset time starts a new day level", () => {
	const state = fold([
		weekly(0.3, START),
		weekly(0.02, START + MINUTE_S, RESET + 604800),
	]);
	assert.equal(state.level, 0.02);
	assert.equal(state.resetsAt, RESET + 604800);
});

test("the cap is the day level plus an even share of what is left, and the last day ends at 98%", () => {
	const dayStart = { level: 0.12, startedAt: START, resetsAt: RESET };
	const daysLeft = (RESET - START) / DAY_S;
	assert.ok(Math.abs(dailyCap(dayStart, 2) - (0.12 + 0.86 / daysLeft)) < TOL);
	assert.ok(
		Math.abs(dailyCap(dayStart, 1) - (0.12 + 2 * (0.86 / daysLeft))) < TOL,
		"P1 may use one more share",
	);
	assert.ok(
		Math.abs(
			dailyCap(
				{ level: 0.5, startedAt: RESET - DAY_S / 2, resetsAt: RESET },
				2,
			) - 0.98,
		) < TOL,
	);
});

test("the cap never passes 98%: P1's extra share is clamped at the last half day", () => {
	const lastHalfDay = { level: 0.97, startedAt: RESET - DAY_S / 2, resetsAt: RESET };
	assert.ok(Math.abs(dailyCap(lastHalfDay, 1) - 0.98) < TOL);
});

test("a retry is now while under the cap, and the next day start (or the reset) when over it", () => {
	const reading = {
		...weekly(0.12, START),
		dayStart: { level: 0.12, startedAt: START, resetsAt: RESET },
	};
	const now = new Date(START * 1000);
	assert.equal(paceRetryAt(reading, 0.2, 2, now), START);
	assert.equal(paceRetryAt(reading, 0.5, 2, now), START + DAY_S);
});

function simulate(
	kevinPointsPerHour: (hour: number) => number,
	tz = TZ,
): number[] {
	const db = openDatabase(":memory:");
	const totals: number[] = [];
	let used = 0.12;
	for (let hour = 0; START + hour * HOUR_S <= RESET; hour += 1) {
		const at = START + hour * HOUR_S;
		used += kevinPointsPerHour(hour) / 100;
		const reading = weekly(used, at);
		updateDailyPace(db, [reading], tz);
		const [withDay] = withDailyPace(db, [reading], new Date(at * 1000), TZ);
		while (
			withDay !== undefined &&
			used + 0.01 <= paceCeiling(withDay, new Date(at * 1000), 2)
		) {
			used += 0.01;
		}
		totals.push(used);
	}
	db.close();
	return totals;
}

function endOf(totals: number[]): number {
	return totals.length === 0 ? 0 : (totals[totals.length - 1] ?? 0);
}

test("Kevin using almost nothing: Bullpen fills toward 98% by the reset and never passes it", () => {
	const totals = simulate(() => 0);
	assert.ok(Math.max(...totals) <= 0.98 + TOL, `peak ${Math.max(...totals)}`);
	assert.ok(endOf(totals) >= 0.95, `ends at ${endOf(totals)}`);
});

test("Kevin using 10 points a day: Bullpen stays under its ceiling, and the total stays under 100%, so Kevin is not locked out", () => {
	const totals = simulate(() => 10 / 24);
	assert.ok(Math.max(...totals) < 1, `peaks at ${Math.max(...totals)}`);
});

test("Kevin using 40 points in the first day: Bullpen waits, then follows the daily cap, and never passes 98%", () => {
	const totals = simulate((hour) => (hour < 24 ? 40 / 24 : 0));
	assert.ok(Math.max(...totals) <= 0.98 + TOL, `peak ${Math.max(...totals)}`);
	assert.ok(endOf(totals) >= 0.95, `ends at ${endOf(totals)}`);
});

test("a mid-day refill lowers the level, and the cap is recalculated from it", () => {
	const db = openDatabase(":memory:");
	const midDay = START + 12 * HOUR_S;
	for (const reading of [
		weekly(0.4, START),
		weekly(0.4, midDay - HOUR_S),
		weekly(0.12, midDay),
		weekly(0.12, midDay + 10 * MINUTE_S),
	]) {
		updateDailyPace(db, [reading], TZ);
	}
	const [after] = withDailyPace(db, [weekly(0.12, midDay + HOUR_S)], new Date((midDay + HOUR_S) * 1000), TZ);
	db.close();
	assert.equal(after?.dayStart?.level, 0.12);
	assert.equal(after?.dayStart?.startedAt, midDay + 10 * MINUTE_S);
});

test("the state survives a restart", () => {
	const dir = mkdtempSync(join(tmpdir(), "daily-pace-"));
	const path = join(dir, "bullpen.db");
	try {
		const first = openDatabase(path);
		updateDailyPace(first, [weekly(0.3, START)], TZ);
		first.close();
		const second = openDatabase(path);
		const [withDay] = withDailyPace(second, [weekly(0.3, START + HOUR_S)], new Date((START + HOUR_S) * 1000), TZ);
		second.close();
		assert.deepEqual(withDay?.dayStart, {
			level: 0.3,
			startedAt: START,
			resetsAt: RESET,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the pacer path: observe, then status shows today's cap", () => {
	const db = openDatabase(":memory:");
	const clock = { at: START };
	const pacer = new Pacer({
		db,
		redactor: new Redactor(),
		tz: TZ,
		now: () => new Date(clock.at * 1000),
		probe: undefined,
	});
	pacer.observe([weekly(0.3, START)]);
	clock.at = START + HOUR_S;
	pacer.observe([weekly(0.3, clock.at)]);
	const expected = Math.round(
		dailyCap({ level: 0.3, startedAt: START, resetsAt: RESET }, 2) * 100,
	);
	const line = pacer.status().weekly ?? "";
	db.close();
	assert.ok(
		line.includes(`Pace line for P2 and P3 is ${expected}%`),
		`${line} (expected ${expected}%)`,
	);
});

test("admit refuses a P2 start that would pass today's cap, and allows one under it", async () => {
	const cases: [number, boolean][] = [
		[0.44, false],
		[0.4, true],
	];
	for (const [usedNow, allowed] of cases) {
		const db = openDatabase(":memory:");
		const clock = { at: START };
		const pacer = new Pacer({
			db,
			redactor: new Redactor(),
			tz: TZ,
			now: () => new Date(clock.at * 1000),
			probe: undefined,
		});
		pacer.observe([weekly(0.3, START)]);
		clock.at = START + HOUR_S;
		pacer.observe([weekly(usedNow, clock.at)]);
		const decision = await pacer.admit({ priority: 2, activeRuns: 0 });
		db.close();
		assert.equal(decision.allow, allowed, `used ${usedNow}: ${JSON.stringify(decision)}`);
	}
});

test("BULLPEN-432: a weekly reading with no reset time uses the last known reset, so the day cap still applies", async () => {
	const db = openDatabase(":memory:");
	const clock = { at: START };
	const pacer = new Pacer({
		db,
		redactor: new Redactor(),
		tz: TZ,
		now: () => new Date(clock.at * 1000),
		probe: undefined,
	});
	pacer.observe([weekly(0.3, START)]);
	clock.at = START + HOUR_S;
	pacer.observe([{ ...weekly(0.7, clock.at), resetsAt: undefined }]);
	const decision = await pacer.admit({ priority: 2, activeRuns: 0 });
	db.close();
	assert.equal(decision.allow, false);
});

test("BULLPEN-432: a reset time within a minute of the day's reset is the same cycle, so the level is kept", () => {
	const state = fold([weekly(0.3, START), weekly(0.02, START + MINUTE_S, RESET + 30)]);
	assert.equal(state.level, 0.3);
});

test("BULLPEN-432: a reset time far from the day's reset gets no day start", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const [far] = withDailyPace(db, [weekly(0.5, START + HOUR_S, RESET + 604800)], new Date((START + HOUR_S) * 1000), TZ);
	db.close();
	assert.equal(far?.dayStart, undefined);
});

test("BULLPEN-432: a retry waits for the reserve line when the reserve is the later limit", () => {
	const reading = { ...weekly(0.9, START), dayStart: { level: 0.12, startedAt: START, resetsAt: RESET } };
	const reserveTime = RESET - (0.08 / 0.1) * DAY_S;
	const retry = paceRetryAt(reading, 0.9, 2, new Date(START * 1000)) ?? 0;
	assert.ok(Math.abs(retry - reserveTime) <= 2, `retry ${retry}, reserve line ${reserveTime}`);
});

test("BULLPEN-432: a retry is at most the reset, and never in the past", () => {
	const reading = { ...weekly(0.99, START), dayStart: { level: 0.12, startedAt: START, resetsAt: RESET } };
	const now = new Date(START * 1000);
	assert.equal(paceRetryAt(reading, 0.99, 2, now), RESET);
	const stale = { ...weekly(0.5, START), dayStart: { level: 0.12, startedAt: START - 3 * DAY_S, resetsAt: RESET } };
	const later = new Date((START + 2 * HOUR_S) * 1000);
	assert.ok((paceRetryAt(stale, 0.5, 2, later) ?? 0) > START + 2 * HOUR_S);
});

test("BULLPEN-432: a retry is clamped to the reset when the next day starts after it", () => {
	const reading = { ...weekly(0.985, START), dayStart: { level: 0.12, startedAt: RESET - HOUR_S, resetsAt: RESET } };
	assert.equal(paceRetryAt(reading, 0.985, 2, new Date((RESET - HOUR_S) * 1000)), RESET);
});

test("BULLPEN-432: yesterday's level never paces a new day; with no reading today there is no day start yet", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	const [untouched] = withDailyPace(db, [weekly(0.5, nextDay)], new Date(nextDay * 1000), TZ);
	assert.equal(untouched?.dayStart, undefined);
});

test("BULLPEN-432: a new day's start is stored from its first allowed reading and not moved after", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	recordReadings(db, [weekly(0.5, nextDay)]);
	const [fresh] = withDailyPace(db, [weekly(0.5, nextDay)], new Date(nextDay * 1000), TZ);
	assert.equal(fresh?.dayStart?.startedAt, nextDay);
	assert.equal(fresh?.dayStart?.level, 0.5);
	recordReadings(db, [weekly(0.56, nextDay + HOUR_S)]);
	const [again] = withDailyPace(db, [weekly(0.56, nextDay + HOUR_S)], new Date((nextDay + HOUR_S) * 1000), TZ);
	assert.equal(again?.dayStart?.startedAt, nextDay, "the day's start is stored on its first read and not moved");
	assert.equal(again?.dayStart?.level, 0.5);
});

test("BULLPEN-432: a warning-only first read of a day stores no start, so yesterday's level cannot pin the day", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	recordReadings(db, [weekly(0.55, nextDay, RESET, "allowed_warning")]);
	const [warned] = withDailyPace(db, [weekly(0.55, nextDay, RESET, "allowed_warning")], new Date(nextDay * 1000), TZ);
	assert.equal(warned?.dayStart, undefined);
	recordReadings(db, [weekly(0.56, nextDay + HOUR_S)]);
	const [allowed] = withDailyPace(db, [weekly(0.56, nextDay + HOUR_S)], new Date((nextDay + HOUR_S) * 1000), TZ);
	assert.equal(allowed?.dayStart?.level, 0.56);
});

test("BULLPEN-432: a next-day reading with no reset time keeps the last reset", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	recordReadings(db, [weekly(0.5, nextDay)]);
	const [untouched] = withDailyPace(db, [weekly(0.5, nextDay, undefined)], new Date(nextDay * 1000), TZ);
	assert.equal(untouched?.resetsAt, RESET);
});

test("BULLPEN-451: an aged warning with no reset time never becomes the day's level, and keeps the last reset", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	const warning = { ...weekly(0.25, nextDay, RESET, "allowed_warning"), resetsAt: undefined };
	updateDailyPace(db, [warning], TZ);
	recordReadings(db, [warning]);
	const at = new Date((nextDay + HOUR_S) * 1000);
	const [read] = withDailyPace(db, latestReadings(db, at), at, TZ);
	assert.equal(read?.dayStart, undefined);
	assert.equal(read?.resetsAt, RESET);
});

test("BULLPEN-451: a day first read hours after its reading starts at the reading's time, not the read's", () => {
	const db = openDatabase(":memory:");
	updateDailyPace(db, [weekly(0.3, START)], TZ);
	const nextDay = START + 26 * HOUR_S;
	const reading = { ...weekly(0.5, nextDay), resetsAt: undefined };
	updateDailyPace(db, [reading], TZ);
	recordReadings(db, [reading]);
	const at = new Date((nextDay + 10 * HOUR_S) * 1000);
	const [read] = withDailyPace(db, latestReadings(db, at), at, TZ);
	assert.equal(read?.dayStart?.startedAt, nextDay);
});
