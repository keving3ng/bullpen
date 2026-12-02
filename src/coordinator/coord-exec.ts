import { execFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import type { CoordUser } from "../config.js";

/** Runs a command (argv, no shell unless the argv is one) as the coord user; resolves with the exit code. */
export type CoordExec = (
	args: string[],
	cwd: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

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

function exitCodeOf(error: unknown): number {
	if (typeof error !== "object" || error === null) return SPAWN_FAILED_CODE;
	const code = (error as { code?: unknown }).code;
	return typeof code === "number" ? code : SPAWN_FAILED_CODE;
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
				});
				return;
			}
			execFile(
				command,
				rest,
				coordExecOptions(cwd, user),
				(error, stdout, stderr) => {
					resolve({
						code: error === null ? 0 : exitCodeOf(error),
						stdout: String(stdout),
						stderr: String(stderr),
					});
				},
			);
		});
}
