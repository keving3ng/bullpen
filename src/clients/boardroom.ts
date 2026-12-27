const SETTINGS_PATH = '/model-settings';
const FETCH_TIMEOUT_MS = 10_000;

export interface BoardroomReader {
  fetch: typeof fetch;
  baseUrl: string;
  token: () => Promise<string>;
}

export async function readModelSettings(reader: BoardroomReader, signal: AbortSignal): Promise<unknown> {
  const response = await reader.fetch(new URL(SETTINGS_PATH, reader.baseUrl), {
    headers: { authorization: `Bearer ${await reader.token()}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
  });
  if (!response.ok) throw new Error(`Boardroom answered ${response.status}`);
  return response.json();
}
