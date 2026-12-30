import { test } from "node:test";
import assert from "node:assert/strict";
import type { Notice, NotifyResult } from "../messaging/notifier.js";
import { openDatabase } from "../store/db.js";
import { Redactor } from "../store/redact.js";
import { Housekeeper } from "./housekeeper.js";
import { defineTask } from "./task.js";
import type { CleanupItem, HousekeepingContext } from "./task.js";

const SENT = new Date("2026-11-01T15:00:00Z");
const TAPPED = new Date("2026-12-28T15:00:00Z");

test('BULLPEN-804: a "Delete these" button from eight weeks ago deletes nothing and brings a fresh one that does', async () => {
	let now = SENT;
	const removed: string[] = [];
	const notices: Notice[] = [];
	const task = defineTask<CleanupItem>({
		name: "crumbs",
		title: "crumbs",
		schedule: "days mon 10:00",
		rules: [{ name: "is wanted", keeps: () => false }],
		find: async () => ({
			items: [{ key: "a", group: "site", label: "a" }],
			problems: [],
		}),
		remove: async (item) => void removed.push(item.key),
	});
	const context: HousekeepingContext = {
		db: openDatabase(":memory:"),
		redactor: new Redactor(),
		now: () => now,
		fetch,
		projects: () => [],
		githubToken: async () => "token",
		isHeld: () => false,
		host: {
			branchesInUse: async () => [],
			leftoverWorkDirs: () => [],
			cleanupLeftoverWorkDirs: async () => [],
			deleteRemoteBranch: async () => undefined,
		},
	};
	const notifier = {
		notify: async (notice: Notice): Promise<NotifyResult> => (
			notices.push(notice), "sent"
		),
		editByRef: async () => [],
	};
	const housekeeper = new Housekeeper({
		tasks: [task],
		context,
		notifier,
		autonomyAllowed: () => true,
	});
	await housekeeper.runJob("housekeeping-crumbs");
	const button = notices[0]?.buttons?.[0]?.data ?? "";
	assert.match(
		button,
		/^hk:\d+:yes$/,
		"setup: the list was sent with its button",
	);
	now = TAPPED;
	await housekeeper.tap(button);
	assert.deepEqual(
		removed,
		[],
		"the old button deleted, and approved the clean-up to run unasked from now on",
	);
	const fresh = notices.find((notice, index) => index > 0 && notice.buttons !== undefined)?.buttons?.[0]?.data ?? "";
	assert.notEqual(fresh, button);
	await housekeeper.tap(fresh);
	assert.deepEqual(removed, ["a"], "Kevin's tap on the fresh list");
});
