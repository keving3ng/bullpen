/** GETs one read-API path as JSON. Throws an Error on any failure. */
export async function getJson(path: string): Promise<unknown> {
  const response = await fetch(path, { credentials: 'omit', headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const body: unknown = await response.json();
  return body;
}
