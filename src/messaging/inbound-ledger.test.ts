import { test } from "node:test";
import assert from "node:assert/strict";
import { createInboundLedger } from "./inbound-ledger.js";
import type { Notice } from "./notifier.js";
import { openDatabase } from "../store/db.js";
import { Redactor } from "../store/redact.js";
import { createTelegram } from "../telegram.js";
import type { OwnerMessage } from "../telegram.js";

const OWNER = 42;
const NOW = new Date("2026-12-03T15:00:00Z");

function unconfirmedUpdate(updateId: number, text: string): typeof fetch {
	return (async () =>
		new Response(
			JSON.stringify({
				ok: true,
				result: [
					{
						update_id: updateId,
						message: {
							message_id: updateId + 1000,
							from: { id: OWNER },
							chat: { type: "private" },
							text,
						},
					},
				],
			}),
		)) as typeof fetch;
}

function bootBullpen(
	db: ReturnType<typeof openDatabase>,
	answered: string[],
): ReturnType<typeof createTelegram> {
	const ledger = createInboundLedger({
		db,
		redactor: new Redactor(),
		now: () => NOW,
	});
	return createTelegram({
		token: "t",
		ownerId: OWNER,
		fetch: unconfirmedUpdate(7, "ship it"),
		onMessage: async (message) => {
			if (!ledger.admit(message)) return;
			answered.push(`reply to ${message.text}`);
			ledger.settle(message);
		},
		log: () => undefined,
	});
}

test("LEON-REPLY-3: a message Telegram delivers again after a restart is answered once", async () => {
	const db = openDatabase(":memory:");
	const answered: string[] = [];
	await bootBullpen(db, answered).pollOnce();
	await bootBullpen(db, answered).pollOnce();
	assert.deepEqual(answered, ["reply to ship it"]);
});

test("LEON-REPLY-4: a message cut off by a restart before its reply is named to Kevin once, so he can send it again", async () => {
	const db = openDatabase(":memory:");
	const redactor = new Redactor();
	const cutOff: OwnerMessage = {
		text: "deploy the fix to vball",
		messageId: 11,
	};
	const answered: OwnerMessage = { text: "thanks", messageId: 12 };
	const before = createInboundLedger({ db, redactor, now: () => NOW });
	before.admit(cutOff);
	before.admit(answered);
	before.settle(answered);
	const told: Notice[] = [];
	const notify = async (notice: Notice): Promise<void> => {
		told.push(notice);
	};
	await createInboundLedger({ db, redactor, now: () => NOW }).reportInterrupted(
		notify,
	);
	await createInboundLedger({ db, redactor, now: () => NOW }).reportInterrupted(
		notify,
	);
	assert.equal(told.length, 1);
	assert.match(told[0]?.text ?? "", /deploy the fix to vball/);
	assert.doesNotMatch(told[0]?.text ?? "", /thanks/);
});
