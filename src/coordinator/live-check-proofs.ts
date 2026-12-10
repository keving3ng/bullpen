import type { LiveProof, ProjectConfig } from '../config.js';
import { LIVE_PROOFS } from '../config.js';

/**
 * BULLPEN-147: the projects enrolled in the per-project live check without naming proofs in projects.json
 * (that file is deployment-local). A `live_check_proofs` entry in the file, even an empty list, wins over this.
 * Only used when BULLPEN_LIVE_CHECK_PROJECTS=on, and BULLPEN_LIVE_CHECK=on still gates the whole check.
 */
const ENROLLED_BY_DEFAULT: Readonly<Record<string, readonly LiveProof[]>> = {
  vivisualizer: LIVE_PROOFS,
};

/** The proof sources that count for a project: its own list, else the built-in enrolment, else none (not enrolled). */
export function enrolledProofs(project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): readonly LiveProof[] {
  return project.liveCheckProofs ?? ENROLLED_BY_DEFAULT[project.name] ?? [];
}

/** Whether `proof` counts for the project. With per-project enrolment off (`perProject` false) every proof counts, as before. */
export function proofCounts(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>, proof: LiveProof): boolean {
  return !perProject || enrolledProofs(project).includes(proof);
}

/** Whether the live check applies to the project at all: with per-project enrolment on, only an enrolled project. */
export function isEnrolled(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): boolean {
  return !perProject || enrolledProofs(project).length > 0;
}
