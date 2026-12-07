import { createKegRequester, KegError } from './keg.js';

/**
 * Keg's ticket-start requests (INFRA-91): Keg asks Kevin in keg-stamper whether a protected project's ticket may start.
 * Bullpen can only ask and read; no HTTP route approves or denies.
 */

export type TicketStartState = 'pending' | 'approved' | 'denied' | 'superseded';

export interface TicketStart {
  id: string;
  ticket: string;
  fingerprint: string;
  state: TicketStartState;
}

export interface KegTicketStartsClient {
  /** The open or approved request for this ticket and text, or a new one. Rejects when another ticket's is open: see isStartPending. */
  request(ticket: string, fingerprint: string): Promise<TicketStart>;
  get(id: string): Promise<TicketStart>;
  /** Keg's latest requests, newest first. */
  list(): Promise<TicketStart[]>;
}

export interface KegTicketStartsOptions {
  baseUrl: string;
  agent: string;
  fetch: typeof fetch;
  /** Bullpen's Keg identity (the minter token); read for each call, never held. */
  getToken: () => Promise<string>;
}

const TICKET_STARTS_PATH = '/api/ticket-starts';
const STATES: readonly TicketStartState[] = ['pending', 'approved', 'denied', 'superseded'];
const STATUS_BAD_RESPONSE = 502;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const PENDING_CODE = 'start_pending';
const NOT_FOUND_CODE = 'start_not_found';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStart(payload: unknown): TicketStart {
  const raw = isRecord(payload) ? payload : {};
  const { id, task_id: ticket, fingerprint } = raw;
  const state = STATES.find((candidate) => candidate === raw['state']);
  if (typeof id !== 'string' || id === '' || typeof ticket !== 'string' || typeof fingerprint !== 'string' || state === undefined) {
    throw new KegError('keg returned a malformed ticket start', STATUS_BAD_RESPONSE);
  }
  return { id, ticket, fingerprint, state };
}

/** Keg's answer must be about what was asked, so one ticket's approval can never be read as another's. */
function requireMatch(matches: boolean): void {
  if (!matches) throw new KegError('keg answered about a different ticket start', STATUS_BAD_RESPONSE);
}

/** 409: another ticket of the project is waiting for Kevin's answer. */
export function isStartPending(error: unknown): boolean {
  return error instanceof KegError && error.status === HTTP_CONFLICT && error.code === PENDING_CODE;
}

/** Keg has the API but not this request. A 404 without the code is a Keg without the API. */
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
      return items.map(parseStart);
    },
  };
}
