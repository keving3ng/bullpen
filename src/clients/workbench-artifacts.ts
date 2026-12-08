/** BULLPEN-95: POST /api/artifacts, attaching a file held in memory to a ticket. */
import { WorkbenchError } from './workbench.js';

const REQUEST_TIMEOUT_MS = 30_000;

export type ArtifactUploader = (artifact: { projectId: string; taskId: string; filename: string; mimeType: string; bytes: Uint8Array }) => Promise<void>;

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
        task_id: artifact.taskId,
        filename: artifact.filename,
        mime_type: artifact.mimeType,
        // A captured picture is outside content.
        source: { external: true, source: 'bullpen-capture' },
        content_base64: Buffer.from(artifact.bytes).toString('base64'),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new WorkbenchError(`workbench could not save the attachment: HTTP ${response.status}`, response.status);
  };
}
