import type { Job } from './contract.js';
import type { Files, Note } from './files.js';

export const JONAS = 'jonas';
export const BECKWITH = 'beckwith';

const BECKWITH_LIFETIME_MS = (2 * 60 + 10) * 60_000;
const SILENCE_GRACE_MS = 10 * 60_000;
export const BECKWITH_SILENT_MS = BECKWITH_LIFETIME_MS + SILENCE_GRACE_MS;
export const BECKWITH_SILENT_REASON = 'beckwith was silent for longer than its containers can live';

export function targetOfLauncher(launcherId: string): string | undefined {
  return launcherId === JONAS ? undefined : launcherId;
}

const projectNotes = (notes: readonly Note[]): Note[] => notes.filter((note) => note.area === 'project');

export function confineJob(job: Job): Job {
  if (job.workspace?.notes === undefined) return job;
  return { ...job, workspace: { ...job.workspace, notes: projectNotes(job.workspace.notes) } };
}

export function confineFiles(files: Files, { sentCommits, takesCommits }: { sentCommits: boolean; takesCommits: boolean }): Files {
  const { bundle, notes, ...rest } = files;
  const refused = bundle !== undefined && !takesCommits;
  const problem = 'commits from beckwith are never applied on jonas';
  return {
    ...rest,
    ...(bundle === undefined || refused ? {} : { bundle }),
    ...(notes === undefined ? {} : { notes: projectNotes(notes) }),
    ...(refused ? { problems: [...(rest.problems ?? []), problem] } : {}),
    ...(refused && !sentCommits ? { unsavedCommits: problem } : {}),
  };
}
