/**
 * BULLPEN-95: POST /api/artifacts, attaching a file held in memory to a ticket. BULLPEN-182: also a project's own
 * picture (no ticket), whose id a document or result shows as `![alt](artifact:ART-…)` (Workbench BENCH-152).
 */
import { WorkbenchError } from './workbench.js';

const REQUEST_TIMEOUT_MS = 30_000;
const ARTIFACT_ID = /^ART-[0-9A-Za-z]{1,40}$/;

export interface ArtifactUpload {
  projectId: string;
  /** The ticket the file is attached to; absent: the project's own (no claim needed). */
  taskId?: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Provenance; default: outside content captured by Bullpen. */
  source?: Record<string, string | boolean>;
  /** Workbench returns the stored artifact for a repeated key with the same bytes, so a retry stores no copy. */
  sourceKey?: string;
}

export type ArtifactUploader = (artifact: ArtifactUpload) => Promise<{ id: string }>;

/** BULLPEN-182: how a document or ticket result shows a stored picture (Workbench BENCH-152). */
export function artifactPicture(alt: string, id: string): string {
  return `![${alt.replace(/[[\]\n\r]/g, ' ').trim()}](artifact:${id})`;
}

/** The picture type by its first bytes, never by a name or what a sender claims: the types Workbench shows inline. */
export function pictureType(bytes: Uint8Array): { mime: string; extension: string } | undefined {
  const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return { mime: 'image/jpeg', extension: 'jpg' };
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return { mime: 'image/png', extension: 'png' };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return { mime: 'image/webp', extension: 'webp' };
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return { mime: 'image/gif', extension: 'gif' };
  return undefined;
}

export function createWorkbenchArtifactUploader(opts: { baseUrl: string; agent: string; fetch: typeof fetch; token: string | undefined }): ArtifactUploader {
  return async (artifact) => {
    const response = await opts.fetch(`${opts.baseUrl.replace(/\/+$/, '')}/api/artifacts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent': opts.agent,
        ...(opts.token === undefined || opts.token === '' ? {} : { Authorization: `Bearer ${opts.token}` }),
      },
      body: JSON.stringify({
        project_id: artifact.projectId,
        ...(artifact.taskId === undefined ? {} : { task_id: artifact.taskId }),
        filename: artifact.filename,
        mime_type: artifact.mimeType,
        // A captured picture is outside content.
        source: artifact.source ?? { external: true, source: 'bullpen-capture' },
        ...(artifact.sourceKey === undefined ? {} : { source_key: artifact.sourceKey }),
        content_base64: Buffer.from(artifact.bytes).toString('base64'),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new WorkbenchError(`workbench could not save the attachment: HTTP ${response.status}`, response.status);
    const body: unknown = await response.json().catch(() => undefined);
    const id = typeof body === 'object' && body !== null ? (body as { id?: unknown }).id : undefined;
    if (typeof id !== 'string' || !ARTIFACT_ID.test(id)) throw new WorkbenchError('workbench saved the attachment but returned no artifact id', response.status);
    return { id };
  };
}
