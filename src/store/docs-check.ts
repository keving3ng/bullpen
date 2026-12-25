import type { DatabaseSync } from 'node:sqlite';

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

function stringEntries(record: object): Map<string, string> {
  const refs = new Map<string, string>();
  for (const [ref, sha] of Object.entries(record)) if (typeof sha === 'string') refs.set(ref, sha);
  return refs;
}

export function writeDocsCheckBase(db: DatabaseSync, project: string, refs: ReadonlyMap<string, string>, now: Date): void {
  db.prepare('INSERT INTO docs_check_base (project, refs, at) VALUES (?, ?, ?) ON CONFLICT(project) DO UPDATE SET refs = excluded.refs, at = excluded.at')
    .run(project, JSON.stringify(Object.fromEntries(refs)), now.toISOString());
}
