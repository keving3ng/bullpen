import {
	ackSchema,
	CONTRACT_VERSION,
	RefusedError,
	startSchema,
} from "../coordinator/reporter/contract.js";
import type {
	SendBatch,
	SendStart,
} from "../coordinator/reporter/contract.js";

const SEND_TIMEOUT_MS = 10_000;
const FINAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 413, 426]);

export function createAgentReceiverSend(
	url: string,
	fetcher: typeof fetch,
	token?: string,
): SendBatch {
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (token) headers["authorization"] = `Bearer ${token}`;
	return async (batch) => {
		const response = await fetcher(url, {
			method: "POST",
			redirect: "error",
			headers,
			body: JSON.stringify(batch),
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
		if (FINAL_STATUSES.has(response.status))
			throw new RefusedError(
				`the receiver refused the batch with status ${response.status}`,
			);
		if (!response.ok)
			throw new Error(`the receiver answered status ${response.status}`);
		return ackSchema.parse(await response.json());
	};
}

export function createAgentStartSend(
	url: string,
	fetcher: typeof fetch,
	containerToken: string,
): SendStart {
	return async () => {
		const response = await fetcher(url, {
			method: "POST",
			redirect: "error",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${containerToken}`,
			},
			body: JSON.stringify({ contractVersion: CONTRACT_VERSION }),
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
		if (response.status >= 400 && response.status < 500)
			throw new RefusedError(
				`the receiver refused to start the run with status ${response.status}`,
			);
		if (!response.ok)
			throw new Error(`the receiver answered status ${response.status}`);
		const answer = startSchema.safeParse(await readJson(response));
		if (!answer.success || answer.data.contractVersion !== CONTRACT_VERSION)
			throw new RefusedError("the receiver's start answer is not usable");
		return answer.data;
	};
}

async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (error) {
		throw new Error("the receiver's start answer could not be read", {
			cause: error,
		});
	}
}
