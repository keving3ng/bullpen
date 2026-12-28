import type { Job } from './contract.js';
import type { Files, Note } from './files.js';

export const JONAS = 'jonas';
export const BECKWITH = 'beckwith';

export function targetOfLauncher(launcherId: string): string | undefined {
  return launcherId === JONAS ? undefined : launcherId;
}

const projectNotes = (notes: readonly Note[]): Note[] => notes.filter((note) => note.area === 'project');

export function confineJob(job: Job): Job {
  if (job.workspace?.notes === undefined) return job;
  return { ...job, workspace: { ...job.workspace, notes: projectNotes(job.workspace.notes) } };
}

export function confineFiles(files: Files, sentCommits: boolean): Files {
  const { bundle, notes, ...rest } = files;
  const refused = bundle !== undefined;
  const problem = 'commits from beckwith are never applied on jonas';
  return {
    ...rest,
    ...(notes === undefined ? {} : { notes: projectNotes(notes) }),
    ...(refused ? { problems: [...(rest.problems ?? []), problem] } : {}),
    ...(refused && !sentCommits ? { unsavedCommits: problem } : {}),
  };
}
