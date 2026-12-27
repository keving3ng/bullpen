const SETTINGS_PATH = '/model-settings';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 65_536;

export interface BoardroomReader {
  fetch: typeof fetch;
  baseUrl: string;
  token: () => Promise<string>;
}

async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error('Boardroom sent more than 64 KB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readModelSettings(reader: BoardroomReader, signal: AbortSignal): Promise<unknown> {
  const response = await reader.fetch(new URL(SETTINGS_PATH, reader.baseUrl), {
    headers: { authorization: `Bearer ${await reader.token()}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
  });
  if (!response.ok) throw new Error(`Boardroom answered ${response.status}`);
  return JSON.parse(await boundedText(response)) as unknown;
}
