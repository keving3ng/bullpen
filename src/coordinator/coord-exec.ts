import { execFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import type { CoordUser } from "../config.js";

export interface CoordExecResult {
	code: number;
	stdout: string;
	stderr: string;
	spawnError?: string;
}

export type CoordExec = (args: string[], cwd: string, input?: string) => Promise<CoordExecResult>;

export const KILL_ALL_COORD_PROCESSES: readonly string[] = [
	"sh",
	"-c",
	"kill -KILL -1",
];
const EXEC_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 1024 * 1024;
const SPAWN_FAILED_CODE = 1;

export function removeTreeCommand(path: string): string[] {
	return ["rm", "-rf", "--", path];
}

export function coordExecOptions(
	cwd: string,
	user: CoordUser | undefined,
): ExecFileOptions {
	const env: Record<string, string> = {};
	if (process.env["PATH"] !== undefined) env["PATH"] = process.env["PATH"];
	const options: ExecFileOptions = {
		cwd,
		env,
		timeout: EXEC_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER_BYTES,
	};
	if (user === undefined) return options;
	return { ...options, uid: user.uid, gid: user.gid };
}

function errorCodeOf(error: unknown): unknown {
	if (typeof error !== "object" || error === null) return undefined;
	return (error as { code?: unknown }).code;
}

function resultOf(
	error: unknown,
	stdout: string,
	stderr: string,
): CoordExecResult {
	if (error === null) return { code: 0, stdout, stderr };
	const code = errorCodeOf(error);
	if (typeof code === "number") return { code, stdout, stderr };
	const spawnError = typeof code === "string" ? code : "unknown exec failure";
	return { code: SPAWN_FAILED_CODE, stdout, stderr, spawnError };
}

export function createCoordExec(user: CoordUser | undefined): CoordExec {
	return (args, cwd, input) =>
		new Promise((resolve) => {
			const [command, ...rest] = args;
			if (command === undefined) {
				resolve({
					code: SPAWN_FAILED_CODE,
					stdout: "",
					stderr: "empty command",
					spawnError: "empty command",
				});
				return;
			}
			const child = execFile(
				command,
				rest,
				coordExecOptions(cwd, user),
				(error, stdout, stderr) => {
					resolve(resultOf(error, String(stdout), String(stderr)));
				},
			);
			if (input === undefined) return;
			child.stdin?.on("error", (error) => resolve(resultOf(error, "", "the command did not read its input")));
			child.stdin?.end(input);
		});
}
