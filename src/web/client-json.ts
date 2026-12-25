import type { ServerResponse } from 'node:http';
import type { Redactor } from '../store/redact.js';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const NO_STORE = 'no-store';
const NOSNIFF = 'nosniff';
const REDACTED_MARKER = '[redacted]';
const CREDENTIAL_SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bhv[sbr]\.[A-Za-z0-9_-]{20,}/g,
  /(?<!\d)\d{8,12}:[A-Za-z0-9_-]{35}/g,
  /\btskey-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\/login\?t=[0-9a-f]{64}/g,
];

export function cutCredentialShapes(text: string): string {
  return CREDENTIAL_SHAPES.reduce((cut, shape) => cut.replace(shape, REDACTED_MARKER), text);
}

function cutStringsAndKeys(value: unknown): unknown {
  if (typeof value === 'string') return cutCredentialShapes(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [cutCredentialShapes(key), entry]));
}

export function serializeForClient(redactor: Redactor, body: unknown): string {
  return redactor.redact(JSON.stringify(body, (_key, value: unknown) => cutStringsAndKeys(value)));
}

export function sendClientJson(res: ServerResponse, redactor: Redactor, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE, 'cache-control': NO_STORE, 'x-content-type-options': NOSNIFF });
  res.end(serializeForClient(redactor, body));
}
