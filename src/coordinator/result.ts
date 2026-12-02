import { closeSync, constants, openSync, readFileSync } from 'node:fs';
import { z } from 'zod';

export const CoordinatorResult = z.object({
  status: z.enum(['done', 'blocked']),
  summary: z.string().min(1),
  evidence: z.object({
    commit: z.string(),
    release_id: z.string(),
    image: z.string(),
    job_id: z.string(),
    url: z.string(),
    health: z.string(),
  }).partial(),
  blocker_reason: z.string().optional(),
});

export type CoordinatorResult = z.infer<typeof CoordinatorResult>;

/** Bullpen (root) reads a file in a coord-owned dir: O_NOFOLLOW so a planted symlink cannot point it at a root-only file. */
const READ_NO_FOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW;

function readJson(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, READ_NO_FOLLOW);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hasReleaseEvidence(result: CoordinatorResult): boolean {
  const { release_id: releaseId, health } = result.evidence;
  return releaseId !== undefined && releaseId !== '' && health !== undefined && health !== '';
}

/** Returns undefined when the file is missing, unparseable, off-schema, or a `done` without release evidence. */
export function readResult(path: string): CoordinatorResult | undefined {
  const parsed = CoordinatorResult.safeParse(readJson(path));
  if (!parsed.success) return undefined;
  if (parsed.data.status === 'done' && !hasReleaseEvidence(parsed.data)) return undefined;
  return parsed.data;
}
