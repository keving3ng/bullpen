import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { checkDraft, publicText } from './check.js';
import { BLOG_SLUG_PATTERN, getBlogPost, markApproved, markPublished, sha256Hex } from './posts.js';
import type { BlogPost, BlogStatus } from './posts.js';

/**
 * Approval and publishing of Leon's blog posts (Task B15). Code, never an agent: only Kevin's exact
 * `/publish <id>` approves (owner-commands.ts), and publishApproved sends a post only while its body is
 * byte-for-byte what was approved and still passes checkDraft. Every refusal and failure is logged by
 * category and status code only.
 */

export type PublishOutcome = 'published' | 'refused' | 'failed';

/** kgeng.dev's scoped publish secret (its BULLPEN_PUBLISH_SECRET; the vault name is historical). The only credential publishing uses. */
export const CMS_SECRET_NAME = 'kgeng-cms-admin-secret';
const PUBLISH_TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
/** First status past the 2xx range. */
const HTTP_SUCCESS_END = 300;
const BLOG_SOURCE = 'bullpen';
const BLOG_ACTOR = 'blog';
const KEVIN_ACTOR = 'kevin';

export interface PublishDeps {
  db: DatabaseSync;
  redactor: Redactor;
  privateTerms: readonly string[];
  /** Origin of kgeng.dev (BULLPEN_BLOG_PUBLISH_URL); paths are appended to it. */
  baseUrl: string;
  fetch: typeof fetch;
  getSecret: (name: typeof CMS_SECRET_NAME) => Promise<string>;
  now: () => Date;
}

export type ApproveResult =
  | { kind: 'approved'; post: BlogPost }
  | { kind: 'missing' }
  | { kind: 'not_draft'; status: BlogStatus }
  | { kind: 'no_document' };

/**
 * draft -> approved for Kevin's `/publish <id>`: binds approved_sha256 to body_sha256. A draft whose
 * review document was never filed cannot be approved (Kevin has not seen it).
 */
export function approveBlogPost(db: DatabaseSync, redactor: Redactor, id: number, now: Date): ApproveResult {
  const post = getBlogPost(db, id);
  if (post === undefined) return { kind: 'missing' };
  if (post.status !== 'draft') return { kind: 'not_draft', status: post.status };
  if (post.docId === undefined || !markApproved(db, id, now)) return { kind: 'no_document' };
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: 'publish', blogPostId: id } });
  const approved = getBlogPost(db, id);
  if (approved === undefined) return { kind: 'missing' };
  return { kind: 'approved', post: approved };
}

function refuse(deps: PublishDeps, id: number, reasons: string[]): 'refused' {
  appendEvent(deps.db, deps.redactor, { actor: BLOG_ACTOR, kind: 'refused', payload: { blogPostId: id, stage: 'publish', reasons } });
  return 'refused';
}

function fail(deps: PublishDeps, id: number, detail: Record<string, unknown>): 'failed' {
  appendEvent(deps.db, deps.redactor, { actor: BLOG_ACTOR, kind: 'error', payload: { blogPostId: id, stage: 'blog_publish', ...detail } });
  return 'failed';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why `post` may not be published now, or an empty list. Hashes the body itself, never trusting body_sha256. */
function refusalReasons(post: BlogPost | undefined): string[] {
  if (post === undefined) return ['no such post'];
  if (post.status !== 'approved') return [`status is ${post.status}, not approved`];
  if (post.approvedSha256 === undefined || sha256Hex(post.body) !== post.approvedSha256) return ['body changed since approval'];
  if (!BLOG_SLUG_PATTERN.test(post.slug)) return ['invalid slug'];
  return [];
}

function cmsPostUrl(deps: PublishDeps, slug: string): string {
  return `${deps.baseUrl}/api/cms/posts/${encodeURIComponent(slug)}`;
}

function publicPostUrl(deps: PublishDeps, slug: string): string {
  return `${deps.baseUrl}/api/posts/${encodeURIComponent(slug)}`;
}

async function putPost(deps: PublishDeps, post: BlogPost, secret: string): Promise<number> {
  const response = await deps.fetch(cmsPostUrl(deps, post.slug), {
    method: 'PUT',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: post.title, markdown: post.body, source: BLOG_SOURCE, published: true }),
    redirect: 'error',
    signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
  });
  return response.status;
}

/** Unauthenticated, so a 200 proves the post is publicly visible. */
async function getPublicStatus(deps: PublishDeps, slug: string): Promise<number> {
  const response = await deps.fetch(publicPostUrl(deps, slug), {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
  });
  return response.status;
}

async function sendAndVerify(deps: PublishDeps, post: BlogPost, secret: string): Promise<PublishOutcome> {
  let putStatus: number;
  try {
    putStatus = await putPost(deps, post, secret);
  } catch (error) {
    return fail(deps, post.id, { step: 'put', message: messageOf(error) });
  }
  if (putStatus < HTTP_OK || putStatus >= HTTP_SUCCESS_END) return fail(deps, post.id, { step: 'put', status: putStatus });
  let getStatus: number;
  try {
    getStatus = await getPublicStatus(deps, post.slug);
  } catch (error) {
    return fail(deps, post.id, { step: 'verify', putLanded: true, message: messageOf(error) });
  }
  if (getStatus !== HTTP_OK) return fail(deps, post.id, { step: 'verify', putLanded: true, status: getStatus });
  return 'published';
}

/**
 * Publishes an approved post: refuses unless the status is `approved`, the current body hashes to
 * approved_sha256 and checkDraft passes again (after the CMS secret is read, so it is registered too).
 * Then PUT /api/cms/posts/<slug> and GET /api/posts/<slug> must answer 200. Only then is it `published`.
 */
export async function publishApproved(deps: PublishDeps, id: number): Promise<PublishOutcome> {
  const post = getBlogPost(deps.db, id);
  const reasons = refusalReasons(post);
  if (post === undefined || reasons.length > 0) return refuse(deps, id, reasons);
  const approvedSha256 = sha256Hex(post.body);
  let secret: string;
  try {
    secret = await deps.getSecret(CMS_SECRET_NAME);
  } catch (error) {
    return fail(deps, id, { step: 'secret', message: messageOf(error) });
  }
  const check = checkDraft(publicText({ title: post.title, slug: post.slug, markdown: post.body }), deps.redactor, deps.privateTerms);
  if (!check.ok) return refuse(deps, id, check.reasons);
  const outcome = await sendAndVerify(deps, post, secret);
  if (outcome !== 'published') return outcome;
  if (!markPublished(deps.db, id, approvedSha256, deps.now())) return fail(deps, id, { step: 'mark', putLanded: true });
  appendEvent(deps.db, deps.redactor, { actor: BLOG_ACTOR, kind: 'blog_published', payload: { blogPostId: id, slug: post.slug } });
  return 'published';
}
