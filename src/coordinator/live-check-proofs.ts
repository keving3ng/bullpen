import type { LiveProof, ProjectConfig } from '../config.js';

const PROOFS_FOR_EVERYONE: readonly LiveProof[] = ['release', 'health', 'screenshots'];

const ENROLLED_BY_DEFAULT: Readonly<Record<string, readonly LiveProof[]>> = {
  vivisualizer: ['release', 'health', 'screenshots', 'health_reasons', 'ui_smoke'],
};

export function enrolledProofs(project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): readonly LiveProof[] {
  return project.liveCheckProofs ?? ENROLLED_BY_DEFAULT[project.name] ?? [];
}

export function proofCounts(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>, proof: LiveProof): boolean {
  return enrolledProofs(project).includes(proof) || (!perProject && PROOFS_FOR_EVERYONE.includes(proof));
}

export function isEnrolled(perProject: boolean, project: Pick<ProjectConfig, 'name' | 'liveCheckProofs'>): boolean {
  return !perProject || enrolledProofs(project).length > 0;
}
