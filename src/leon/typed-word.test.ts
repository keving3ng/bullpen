import { test } from "node:test";
import assert from "node:assert/strict";
import type { WorkbenchClient, WorkbenchTicket } from "../clients/workbench.js";
import type { ProjectConfig } from "../config.js";
import { placeHold } from "../holds.js";
import { createOwnerMessageRouter } from "../owner-router.js";
import { openDatabase } from "../store/db.js";
import { appendEvent } from "../store/events.js";
import { listActiveHolds } from "../store/holds.js";
import { Redactor } from "../store/redact.js";
import type { LeonToolDeps } from "./tool-kit.js";
import { buildHoldTools } from "./tools-holds.js";
import { buildReleaseBlockedTool } from "./tools-release-blocked.js";
import { buildUsageTargetTools } from "./tools-usage-target.js";
import { TurnContext } from "./turn-context.js";
import type { TurnOrigin } from "./turn-context.js";

const PROJECTS: ProjectConfig[] = [
	{
		name: "overpour",
		kind: "code",
		workbenchProject: "pour",
		repo: "r",
		testCommand: ["t"],
		deploy: { kind: "keg", kegService: "overpour", deployCommand: ["d"] },
		healthUrl: "https://example.invalid/",
	},
];
const ASKED_BLOCKER = "may the release notes be merged";
const LATER_BLOCKER = "may the production database be deleted";

function rig(): {
	deps: LeonToolDeps;
	turn: TurnContext;
	updated: unknown[];
	targets: number[];
	block: (reason: string) => void;
} {
	const db = openDatabase(":memory:");
	const redactor = new Redactor();
	const turn = new TurnContext();
	const updated: unknown[] = [];
	const targets: number[] = [];
	let reason = ASKED_BLOCKER;
	const ticket: WorkbenchTicket = {
		id: "POUR-1",
		projectId: "pour",
		title: "t",
		description: "",
		acceptance: "",
		status: "blocked",
		version: 1,
		labels: [],
		priority: 2,
		createdBy: "human",
	};
	const workbench = {
		getTicket: async () => ticket,
		getTicketState: async () => ({
			ticket,
			claimActive: false,
			blocker: { cause: "needs_review", reason, resolutionOwner: "agent" },
		}),
		updateTicket: async (_id: string, _version: number, patch: unknown) => (
			updated.push(patch), ticket
		),
		comment: async () => undefined,
	} as unknown as WorkbenchClient;
	const deps = {
		db,
		redactor,
		projects: PROJECTS,
		turn,
		tz: "UTC",
		workbench,
		usageTarget: true,
		notify: async () => "sent",
		recordKevinDecision: async () => undefined,
		pacer: { setFiveHourTarget: (target: number) => void targets.push(target) },
	} as unknown as LeonToolDeps;
	return {
		deps,
		turn,
		updated,
		targets,
		block: (next) => void (reason = next),
	};
}

async function originOf(deps: LeonToolDeps, text: string): Promise<TurnOrigin> {
	const origins: TurnOrigin[] = [];
	const leon = {
		handle: async (_text: string, origin: TurnOrigin): Promise<string> => (
			origins.push(origin), "ok"
		),
	};
	await createOwnerMessageRouter({
		db: deps.db,
		redactor: deps.redactor,
		leon,
		notifier: { notify: async (): Promise<"sent"> => "sent" },
		holds: {
			tz: "UTC",
			now: () => new Date(),
			lookupTicket: async () => "exists",
		},
	})({ text, messageId: 1 });
	const [origin] = origins;
	assert.ok(origin, text);
	return origin;
}

async function yesAfterAsk(
	laterBlocker: string,
): Promise<{ updated: unknown[]; reply: string }> {
	const { deps, turn, updated, block } = rig();
	appendEvent(deps.db, deps.redactor, {
		actor: "leon",
		kind: "ask",
		ticket: "POUR-1",
		payload: {
			ticket: "POUR-1",
			question: `POUR-1: ${ASKED_BLOCKER}?`,
			options: ["Release it", "Keep blocked"],
			resolving: [0],
			blockerReason: ASKED_BLOCKER,
			tickets: ["POUR-1"],
		},
	});
	block(laterBlocker);
	turn.begin(await originOf(deps, "yes POUR-1"));
	const result = await buildReleaseBlockedTool(deps).handler(
		{ id: "POUR-1", kevins_words: "yes POUR-1" },
		{},
	);
	turn.end();
	return { updated, reply: JSON.stringify(result.content) };
}

test("BULLPEN-803: a typed yes to one blocker does not clear a different blocker set after the question", async () => {
	const control = await yesAfterAsk(ASKED_BLOCKER);
	assert.equal(
		control.updated.length,
		1,
		`setup: the yes releases the blocker he was asked about: ${control.reply}`,
	);
	const { updated, reply } = await yesAfterAsk(LATER_BLOCKER);
	assert.deepEqual(
		updated,
		[],
		`a yes about "${ASKED_BLOCKER}" cleared "${LATER_BLOCKER}": ${reply}`,
	);
});

test('BULLPEN-803: "ok thanks POUR-1" does not let Leon lift a hold', async () => {
	const { deps, turn } = rig();
	placeHold(deps.db, deps.redactor, {
		ticket: "POUR-1",
		reason: "do not ship yet",
		actor: "leon",
		until: undefined,
		now: new Date(),
	});
	turn.begin(await originOf(deps, "ok thanks POUR-1"));
	const release = buildHoldTools(deps).find(
		(tool) => tool.name === "release_hold",
	);
	assert.ok(release);
	const result = await release.handler({ ticket: "POUR-1" }, {});
	turn.end();
	assert.equal(
		listActiveHolds(deps.db, new Date()).length,
		1,
		`the hold was lifted: ${JSON.stringify(result.content)}`,
	);
});

test("BULLPEN-803: a remark that mentions a usage target does not set one", async () => {
	const { deps, turn, targets } = rig();
	turn.begin(
		await originOf(
			deps,
			"yesterday the usage target of 90% until 17:00 broke dispatch",
		),
	);
	const [setTarget] = buildUsageTargetTools(deps);
	assert.ok(setTarget);
	const result = await setTarget.handler({}, {});
	turn.end();
	assert.deepEqual(
		targets,
		[],
		`a remark changed the limit: ${JSON.stringify(result.content)}`,
	);
});
