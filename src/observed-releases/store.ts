import type { DatabaseSync } from 'node:sqlite';

export interface SeenRelease {
  releaseId: string;
  commit: string;
}

export function seenRelease(db: DatabaseSync, project: string): SeenRelease | undefined {
  const row = db.prepare('SELECT release_id, commit_sha FROM observed_releases WHERE project = ?').get(project);
  return row === undefined ? undefined : { releaseId: String(row['release_id']), commit: String(row['commit_sha']) };
}

export function saveSeenRelease(db: DatabaseSync, project: string, seen: SeenRelease): void {
  db.prepare('INSERT INTO observed_releases (project, release_id, commit_sha) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET release_id = excluded.release_id, commit_sha = excluded.commit_sha')
    .run(project, seen.releaseId, seen.commit);
}
