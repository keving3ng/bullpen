import type { ServerResponse } from 'node:http';

export const MODEL_STATS_PATH = '/api/model-stats';
const OWN_LABEL = 'bullpen.';
const READER_LABEL = 'boardroom.';

export function statsReaderOrigin(publicUrl: string): string | undefined {
  const { protocol, host } = new URL(publicUrl);
  return host.startsWith(OWN_LABEL) ? `${protocol}//${READER_LABEL}${host.slice(OWN_LABEL.length)}` : undefined;
}

export function allowStatsReader(res: ServerResponse, path: string, readerOrigin: string | undefined): void {
  if (path === MODEL_STATS_PATH && readerOrigin !== undefined) res.setHeader('access-control-allow-origin', readerOrigin);
}
