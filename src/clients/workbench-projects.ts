import { WorkbenchError } from './workbench.js';

const REQUEST_TIMEOUT_MS = 15_000;
const HTTP_CONFLICT = 409;

export type WorkbenchProjectSaver = (project: { id: string; name: string; description: string; repoUrl: string }) => Promise<void>;

export function createWorkbenchProjectSaver(opts: { baseUrl: string; agent: string; fetch: typeof fetch; token: string | undefined }): WorkbenchProjectSaver {
  return async (project) => {
    const projectsUrl = `${opts.baseUrl.replace(/\/+$/, '')}/api/projects`;
    const fields = { name: project.name, description: project.description, repo_url: project.repoUrl };
    const send = (method: 'POST' | 'PATCH', url: string, body: object): Promise<Response> => opts.fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Agent': opts.agent,
        ...(opts.token === undefined ? {} : { Authorization: `Bearer ${opts.token}` }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let response = await send('POST', projectsUrl, { id: project.id, ...fields });
    if (response.status === HTTP_CONFLICT) response = await send('PATCH', `${projectsUrl}/${encodeURIComponent(project.id)}`, fields);
    if (!response.ok) throw new WorkbenchError(`workbench could not save project ${project.id}: HTTP ${response.status}`, response.status);
  };
}
