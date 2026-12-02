import { execFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import type { CoordUser } from "../config.js";

/** What a coord command did. */
export interface CoordExecResult {
	code: number;
	stdout: string;
	stderr: string;
	/** Set when the command never ran: Node's error code (e.g. ENOENT, EPERM). Absent for a normal exit. */
	spawnError?: string;
}

/** Runs a command (argv, no shell unless the argv is one) as the coord user; never rejects. */
export type CoordExec = (args: string[], cwd: string) => Promise<CoordExecResult>;

/**
 * SIGKILL every process the coord uid may signal (all of its own processes; never the caller itself).
 * Must only ever run with the coord uid/gid: run as Bullpen's own user it would kill Bullpen's processes.
 */
export const KILL_ALL_COORD_PROCESSES: readonly string[] = [
	"sh",
	"-c",
	"kill -KILL -1",
];
const EXEC_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 1024 * 1024;
const SPAWN_FAILED_CODE = 1;

/** Recursive delete performed as coord, so it can only remove what coord itself could remove. */
export function removeTreeCommand(path: string): string[] {
	return ["rm", "-rf", "--", path];
}

/** The exact execFile options: a PATH-only env, and the coord uid/gid when isolation is on. */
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

/** A numeric code is the exit status; a string code (ENOENT, EPERM, ...) means the command never ran. */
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

/** `user` undefined (isolation off) runs commands as Bullpen's own user. */
export function createCoordExec(user: CoordUser | undefined): CoordExec {
	return (args, cwd) =>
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
			execFile(
				command,
				rest,
				coordExecOptions(cwd, user),
				(error, stdout, stderr) => {
					resolve(resultOf(error, String(stdout), String(stderr)));
				},
			);
		});
}
