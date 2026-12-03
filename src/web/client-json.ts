import type { ServerResponse } from 'node:http';
import type { Redactor } from '../store/redact.js';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const NO_STORE = 'no-store';
const NOSNIFF = 'nosniff';

/** The one way web data leaves Bullpen: JSON, passed through the redactor again (events are redacted at write too). */
export function serializeForClient(redactor: Redactor, body: unknown): string {
  return redactor.redact(JSON.stringify(body));
}

/** Writes a redacted JSON response that is never cached or content-sniffed. */
export function sendClientJson(res: ServerResponse, redactor: Redactor, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE, 'cache-control': NO_STORE, 'x-content-type-options': NOSNIFF });
  res.end(serializeForClient(redactor, body));
}
