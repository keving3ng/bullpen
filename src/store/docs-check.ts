import type { DatabaseSync } from 'node:sqlite';

/**
 * The refs a docs project's remote had at its last docs-only check (src/coordinator/docs-guard.ts), kept so the
 * next run measures from there, not from its own start: a push that lands after a check (for example from a
 * coordinator process that outlived its run) is then caught and named by the next docs run.
 */
export function readDocsCheckBase(db: DatabaseSync, project: string): Map<string, string> | undefined {
  const row = db.prepare('SELECT refs FROM docs_check_base WHERE project = ?').get(project);
  if (row === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(String(row['refs']));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return stringEntries(parsed);
  } catch {
    return undefined;
  }
}

/** The entries of `record` whose value is a string. */
function stringEntries(record: object): Map<string, string> {
  const refs = new Map<string, string>();
  for (const [ref, sha] of Object.entries(record)) if (typeof sha === 'string') refs.set(ref, sha);
  return refs;
}

/** Records the refs a docs project's remote had at a check. */
export function writeDocsCheckBase(db: DatabaseSync, project: string, refs: ReadonlyMap<string, string>, now: Date): void {
  db.prepare('INSERT INTO docs_check_base (project, refs, at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET refs = excluded.refs, at = excluded.at')
    .run(project, JSON.stringify(Object.fromEntries(refs)), now.toISOString());
}
