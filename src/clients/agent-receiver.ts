import { ackSchema, RefusedError } from "../coordinator/reporter/contract.js";
import type { SendBatch } from "../coordinator/reporter/contract.js";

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
