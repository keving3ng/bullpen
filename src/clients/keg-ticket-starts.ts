import { servedUpTo } from './bounded.js';
import type { Bounded } from './bounded.js';
import { createKegRequester, KegError } from './keg.js';
import { isRecord } from '../errors.js';

export type TicketStartState = 'pending' | 'approved' | 'denied' | 'superseded';

export interface TicketStart {
  id: string;
  ticket: string;
  fingerprint: string;
  state: TicketStartState;
  decidedBy?: string;
}

export interface KegTicketStartsClient {
  request(ticket: string, fingerprint: string): Promise<TicketStart>;
  get(id: string): Promise<TicketStart>;
  list(): Promise<Bounded<TicketStart>>;
}

export interface KegTicketStartsOptions {
  baseUrl: string;
  agent: string;
  fetch: typeof fetch;
  getToken: () => Promise<string>;
}

const TICKET_STARTS_PATH = '/api/ticket-starts';
export const TICKET_STARTS_SERVED = 50;
const STATES: readonly TicketStartState[] = ['pending', 'approved', 'denied', 'superseded'];
const STATUS_BAD_RESPONSE = 502;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const PENDING_CODE = 'start_pending';
const NOT_FOUND_CODE = 'start_not_found';

function parseStart(payload: unknown): TicketStart {
  const raw = isRecord(payload) ? payload : {};
  const { id, task_id: ticket, fingerprint } = raw;
  const state = STATES.find((candidate) => candidate === raw['state']);
  if (typeof id !== 'string' || id === '' || typeof ticket !== 'string' || typeof fingerprint !== 'string' || state === undefined) {
    throw new KegError('keg returned a malformed ticket start', STATUS_BAD_RESPONSE);
  }
  const decidedBy = raw['decided_by'];
  return { id, ticket, fingerprint, state, ...(typeof decidedBy === 'string' && decidedBy !== '' ? { decidedBy } : {}) };
}

function requireMatch(matches: boolean): void {
  if (!matches) throw new KegError('keg answered about a different ticket start', STATUS_BAD_RESPONSE);
}

export function isStartPending(error: unknown): boolean {
  return error instanceof KegError && error.status === HTTP_CONFLICT && error.code === PENDING_CODE;
}

export function isStartNotFound(error: unknown): boolean {
  return error instanceof KegError && error.status === HTTP_NOT_FOUND && error.code === NOT_FOUND_CODE;
}

export function createKegTicketStartsClient(opts: KegTicketStartsOptions): KegTicketStartsClient {
  const send = createKegRequester(opts.baseUrl, opts.agent, opts.fetch);
  return {
    async request(ticket, fingerprint) {
      const body = { task_id: ticket, fingerprint };
      const start = parseStart(await send({ method: 'POST', path: TICKET_STARTS_PATH, token: await opts.getToken(), body }));
      requireMatch(start.ticket === ticket && start.fingerprint === fingerprint);
      return start;
    },
    async get(id) {
      const start = parseStart(await send({ method: 'GET', path: `${TICKET_STARTS_PATH}/${encodeURIComponent(id)}`, token: await opts.getToken() }));
      requireMatch(start.id === id);
      return start;
    },
    async list() {
      const payload = await send({ method: 'GET', path: TICKET_STARTS_PATH, token: await opts.getToken() });
      const items = isRecord(payload) ? payload['items'] : undefined;
      if (!Array.isArray(items)) throw new KegError('keg ticket start list has no items', STATUS_BAD_RESPONSE);
      return servedUpTo(items.map(parseStart), TICKET_STARTS_SERVED);
    },
  };
}
