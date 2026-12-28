import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../errors.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchDocumentRef, WorkbenchDocumentUpdater } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const DIGEST_TITLE = 'Bullpen digest: documents published without review';
const DIGEST_PROJECT = 'bullpen';
const DIGEST_KIND = 'proposal';
const MAX_LISTED = 100;
const REPLACE_STATUSES: readonly number[] = [404, 409];

export interface PublishedDocument {
  docId: string;
  projectId: string;
  title: string;
}

export interface DocumentDigest {
  add(document: PublishedDocument): Promise<void>;
}

export interface DocumentDigestDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'createDocument' | 'submitDocument'>;
  update: WorkbenchDocumentUpdater;
  now: () => Date;
}

function listedTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>]/g, '\\$&');
}

function digestContent(db: DatabaseSync): string {
  const rows = db.prepare('SELECT doc_id, project, title, published_at FROM published_documents ORDER BY published_at DESC, rowid DESC LIMIT ?').all(MAX_LISTED);
  const lines = rows.map((row) => `- ${String(row['published_at']).slice(0, 10)}: ${listedTitle(String(row['title']))} (${String(row['doc_id'])}, project ${String(row['project'])})`);
  return [
    `# ${DIGEST_TITLE}`,
    '',
    `Documents Bullpen published because they ask Kevin for no decision, newest first (at most ${MAX_LISTED}). A document that holds a decision is in the review queue instead.`,
    '',
    ...lines,
  ].join('\n');
}

function storedDigest(db: DatabaseSync): { id: string; version: number } | undefined {
  const row = db.prepare('SELECT doc_id, version FROM document_digest WHERE id = 1').get();
  return row === undefined ? undefined : { id: String(row['doc_id']), version: Number(row['version']) };
}

function storeDigest(db: DatabaseSync, ref: WorkbenchDocumentRef): void {
  db.prepare('INSERT INTO document_digest (id, doc_id, version) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET doc_id = excluded.doc_id, version = excluded.version')
    .run(ref.id, ref.version);
}

export function createDocumentDigest(deps: DocumentDigestDeps): DocumentDigest {
  const reportError = (error: unknown): void => {
    appendEvent(deps.db, deps.redactor, { actor: 'documents', kind: 'error', payload: { stage: 'document digest', message: errorMessage(error) } });
  };

  const updateInPlace = async (stored: { id: string; version: number }, content: string): Promise<WorkbenchDocumentRef | undefined> => {
    try {
      return await deps.update(stored.id, { version: stored.version, kind: DIGEST_KIND, title: DIGEST_TITLE, content });
    } catch (error) {
      if (!(error instanceof WorkbenchError) || !REPLACE_STATUSES.includes(error.status)) throw error;
      reportError(new Error(`digest ${stored.id} cannot be updated in place, starting a new one: ${error.message}`));
      return undefined;
    }
  };

  const write = async (content: string): Promise<WorkbenchDocumentRef> => {
    const stored = storedDigest(deps.db);
    const updated = stored === undefined ? undefined : await updateInPlace(stored, content);
    return updated ?? deps.workbench.createDocument({ projectId: DIGEST_PROJECT, kind: DIGEST_KIND, title: DIGEST_TITLE, content });
  };

  const publish = async (): Promise<void> => {
    try {
      const ref = await write(digestContent(deps.db));
      storeDigest(deps.db, ref);
      storeDigest(deps.db, await deps.workbench.submitDocument(ref.id, ref.version, ref.revision, { routine: true }));
    } catch (error) {
      reportError(error);
    }
  };

  let last: Promise<void> = Promise.resolve();
  return {
    add(document) {
      deps.db.prepare('INSERT OR IGNORE INTO published_documents (doc_id, project, title, published_at) VALUES (?, ?, ?, ?)')
        .run(document.docId, document.projectId, deps.redactor.redact(document.title), deps.now().toISOString());
      last = last.then(publish);
      return last;
    },
  };
}
