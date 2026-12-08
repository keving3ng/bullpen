/** POST /api/projects: creates a prototype's Workbench project, or updates it when the id exists. */
import { WorkbenchError } from './workbench.js';

const REQUEST_TIMEOUT_MS = 15_000;

export type WorkbenchProjectSaver = (project: { id: string; name: string; description: string; repoUrl: string }) => Promise<void>;

export function createWorkbenchProjectSaver(opts: { baseUrl: string; agent: string; fetch: typeof fetch; token: string | undefined }): WorkbenchProjectSaver {
  return async (project) => {
    const response = await opts.fetch(`${opts.baseUrl.replace(/\/+$/, '')}/api/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent': opts.agent,
        ...(opts.token === undefined ? {} : { Authorization: `Bearer ${opts.token}` }),
      },
      body: JSON.stringify({ id: project.id, name: project.name, description: project.description, repo_url: project.repoUrl }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new WorkbenchError(`workbench could not save project ${project.id}: HTTP ${response.status}`, response.status);
  };
}
