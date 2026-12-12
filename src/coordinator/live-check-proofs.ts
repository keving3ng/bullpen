import type { LiveProof, ProjectConfig } from '../config.js';

/** The proofs every project is checked with while per-project enrolment is off (BULLPEN-90, before BULLPEN-147). */
const PROOFS_FOR_EVERYONE: readonly LiveProof[] = ['release', 'health', 'screenshots'];

/**
 * BULLPEN-147: the projects enrolled in the per-project live check without naming proofs in projects.json
 * (that file is deployment-local). A `live_check_proofs` entry in the file, even an empty list, wins over this.
 * BULLPEN-134: vivisualizer's /health answers a `reasons` list (VIVI-95) and its CI keeps ui:smoke screenshots
 * (artifact `ui-smoke`, VIVI-96), so both are its before and after proof as well.
 * BULLPEN_LIVE_CHECK=on still gates the whole check.
 */
const ENROLLED_BY_DEFAULT: Readonly<Record<string, readonly LiveProof[]>> = {
  vivisualizer: ['release', 'health', 'screenshots', 'health_reasons', 'ui_smoke'],
};

/** The proof sources that count for a project: its own list, else the built-in enrolment, else none (not enrolled). */
export function enrolledProofs(project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): readonly LiveProof[] {
  return project.liveCheckProofs ?? ENROLLED_BY_DEFAULT[project.name] ?? [];
}

/**
 * Whether `proof` counts for the project. With per-project enrolment off (`perProject` false) the first three proofs
 * count for every project, as before; `health_reasons` and `ui_smoke` count only where the project's enrolment names them.
 */
export function proofCounts(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>, proof: LiveProof): boolean {
  return enrolledProofs(project).includes(proof) || (!perProject && PROOFS_FOR_EVERYONE.includes(proof));
}

/** Whether the live check applies to the project at all: with per-project enrolment on, only an enrolled project. */
export function isEnrolled(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): boolean {
  return !perProject || enrolledProofs(project).length > 0;
}
