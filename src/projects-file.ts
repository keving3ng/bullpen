import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Env var naming the projects file. Unset: `projects.json` in the data directory. */
export const PROJECTS_FILE_ENV = "BULLPEN_PROJECTS_FILE";
const DATA_DIR_ENV = "BULLPEN_DATA_DIR";
const DEFAULT_DATA_DIR = "/data";
const PROJECTS_FILE_NAME = "projects.json";
const EXAMPLE_FILE_NAME = "projects.example.json";

export class ProjectsFileError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProjectsFileError";
	}
}

/** Where the real project list lives: BULLPEN_PROJECTS_FILE, else `${BULLPEN_DATA_DIR or /data}/projects.json`. */
export function projectsFilePath(env: NodeJS.ProcessEnv): string {
	const explicit = env[PROJECTS_FILE_ENV];
	if (explicit !== undefined && explicit !== "") return explicit;
	const dataDir = env[DATA_DIR_ENV];
	return join(
		dataDir === undefined || dataDir === "" ? DEFAULT_DATA_DIR : dataDir,
		PROJECTS_FILE_NAME,
	);
}

/**
 * Reads the real project list. A missing or empty file is a startup error: Bullpen never falls back to the
 * example list, because it would then run with projects that are not the owner's.
 */
export function readProjectsFile(
	env: NodeJS.ProcessEnv,
	read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): string {
	const path = projectsFilePath(env);
	if (basename(path) === EXAMPLE_FILE_NAME) {
		throw new ProjectsFileError(
			`${path} is the example list: point ${PROJECTS_FILE_ENV} at the real projects file`,
		);
	}
	let text: string;
	try {
		text = read(path);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new ProjectsFileError(
			`cannot read the projects file ${path} (${reason}): put the real projects.json there or set ${PROJECTS_FILE_ENV}; config/${EXAMPLE_FILE_NAME} shows the shape`,
		);
	}
	if (text.trim() === "")
		throw new ProjectsFileError(`the projects file ${path} is empty`);
	return text;
}
