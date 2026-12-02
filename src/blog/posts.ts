import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * The `blog_posts` table (Task B15). Status moves only forward: `draft` -> `approved` (Kevin's exact
 * `/publish <id>`) -> `published` (code, after a hash-bound re-check). Each transition is one guarded
 * UPDATE, so a stale or concurrent caller changes nothing.
 */

export type BlogStatus = 'draft' | 'approved' | 'published' | 'rejected';

export interface BlogPost {
  id: number;
  title: string;
  slug: string;
  body: string;
  bodySha256: string;
  status: BlogStatus;
  docId: string | undefined;
  approvedSha256: string | undefined;
  createdAt: string;
  approvedAt: string | undefined;
  publishedAt: string | undefined;
}

export interface NewDraft {
  title: string;
  slug: string;
  body: string;
}

/** Slugs the agent may submit and publish may put in a URL path. */
export const BLOG_SLUG_PATTERN = /^[a-z0-9-]{3,80}$/;

const STATUSES: readonly BlogStatus[] = ['draft', 'approved', 'published', 'rejected'];
const ONE_ROW = 1;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function optionalText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function toStatus(value: unknown): BlogStatus {
  const status = STATUSES.find((candidate) => candidate === value);
  if (status === undefined) throw new Error(`blog post has unknown status ${String(value)}`);
  return status;
}

function toBlogPost(row: Record<string, unknown>): BlogPost {
  return {
    id: Number(row['id']),
    title: String(row['title']),
    slug: String(row['slug']),
    body: String(row['body']),
    bodySha256: String(row['body_sha256']),
    status: toStatus(row['status']),
    docId: optionalText(row['doc_id']),
    approvedSha256: optionalText(row['approved_sha256']),
    createdAt: String(row['created_at']),
    approvedAt: optionalText(row['approved_at']),
    publishedAt: optionalText(row['published_at']),
  };
}

export function getBlogPost(db: DatabaseSync, id: number): BlogPost | undefined {
  const row = db.prepare('SELECT * FROM blog_posts WHERE id = ?').get(id);
  return row === undefined ? undefined : toBlogPost(row);
}

export function isSlugTaken(db: DatabaseSync, slug: string): boolean {
  return db.prepare('SELECT 1 FROM blog_posts WHERE slug = ?').get(slug) !== undefined;
}

/** Recent posts, newest first, for the blog agent to avoid repeating itself. */
export function listRecentBlogPosts(db: DatabaseSync, limit: number): Array<Pick<BlogPost, 'id' | 'title' | 'slug' | 'status' | 'createdAt'>> {
  const rows = db.prepare('SELECT id, title, slug, status, created_at FROM blog_posts ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((row) => ({
    id: Number(row['id']),
    title: String(row['title']),
    slug: String(row['slug']),
    status: toStatus(row['status']),
    createdAt: String(row['created_at']),
  }));
}

/** Stores a checked draft (status `draft`, no document yet) and returns its id. */
export function insertDraft(db: DatabaseSync, draft: NewDraft, now: Date): number {
  const result = db
    .prepare("INSERT INTO blog_posts (title, slug, body, body_sha256, status, created_at) VALUES (?, ?, ?, ?, 'draft', ?)")
    .run(draft.title, draft.slug, draft.body, sha256Hex(draft.body), now.toISOString());
  return Number(result.lastInsertRowid);
}

export function setDraftDocId(db: DatabaseSync, id: number, docId: string): void {
  db.prepare("UPDATE blog_posts SET doc_id = ? WHERE id = ? AND status = 'draft'").run(docId, id);
}

/** draft -> approved, binding the approval to the body hash. False when the row was not an approvable draft. */
export function markApproved(db: DatabaseSync, id: number, now: Date): boolean {
  const result = db
    .prepare(
      "UPDATE blog_posts SET status = 'approved', approved_sha256 = body_sha256, approved_at = ? "
        + "WHERE id = ? AND status = 'draft' AND doc_id IS NOT NULL",
    )
    .run(now.toISOString(), id);
  return Number(result.changes) === ONE_ROW;
}

/** approved -> published, only while the approval still names `approvedSha256`. */
export function markPublished(db: DatabaseSync, id: number, approvedSha256: string, now: Date): boolean {
  const result = db
    .prepare("UPDATE blog_posts SET status = 'published', published_at = ? WHERE id = ? AND status = 'approved' AND approved_sha256 = ?")
    .run(now.toISOString(), id, approvedSha256);
  return Number(result.changes) === ONE_ROW;
}
