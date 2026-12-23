/**
 * The internal endpoints botkit calls for its bots (/internal/botkit/*). One bearer secret, accepted here and
 * nowhere else; without it every request is refused. Nothing here reaches Leon. A reply reaches only the message
 * router's small model (BULLPEN-179), which can answer, file a change in that prototype, or ask Kevin to confirm one.
 * An outbox message may carry `buttons` ({label, reply}): botkit sends a tap back as a reply whose text is `reply`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { handlePrototypeReply } from '../prototypes/replies.js';
import type { PrototypeReplyDeps } from '../prototypes/replies.js';
import { ackBotProposals, listUnackedBotProposals } from '../store/bot-proposals.js';
import { ackPrototypeMessages, findPrototype, listPrototypes, listUnackedMessages, setPrototypeBotStatus, setPrototypeState } from '../store/prototypes.js';
import type { Redactor } from '../store/redact.js';
import { logWebError } from './log-error.js';
import { sendClientJson } from './client-json.js';

export const BOTKIT_PREFIX = '/internal/botkit/';
/** Every botkit route: all another container may reach (health.ts). */
export const BOTKIT_ROUTES: readonly string[] = ['outbox', 'ack', 'bot', 'replies'].map((name) => `${BOTKIT_PREFIX}${name}`);
const MAX_BODY_BYTES = 32_768;
const MAX_MESSAGES_PER_PROTOTYPE = 20;
const MAX_BOT_PROPOSALS = 3;
const BEARER_PREFIX = 'Bearer ';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;
const HTTP_UNAVAILABLE = 503;

const nameSchema = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const idsSchema = z.array(z.string().regex(/^\d{1,15}$/)).max(500).default([]);
const ackSchema = z.object({ messages: idsSchema, bot_proposals: idsSchema });
const botSchema = z.object({ prototype: nameSchema, status: z.enum(['connected', 'released']) });
// BULLPEN-179: `from` is the sender's Telegram user id, when botkit sends it (a number or a digit string).
const replySchema = z.object({
  id: z.string().min(1).max(100),
  prototype: nameSchema,
  text: z.string().max(4000),
  from: z.union([z.number().int().refine(Number.isSafeInteger), z.string().regex(/^-?\d{1,15}$/).transform(Number)]).optional(),
});

export interface BotkitRouteDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** The shared secret, or undefined while Kevin has not stored it (every request is then refused). */
  token: () => Promise<string | undefined>;
  replies: PrototypeReplyDeps;
  now: () => Date;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

async function isAuthorized(req: IncomingMessage, deps: BotkitRouteDeps): Promise<boolean> {
  const header = req.headers.authorization;
  if (header === undefined || !header.startsWith(BEARER_PREFIX)) return false;
  const token = await deps.token();
  if (token === undefined || token === '') return false;
  return timingSafeEqual(digest(header.slice(BEARER_PREFIX.length)), digest(token));
}

/** The request body as JSON, or undefined when it is too large or not JSON. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function outbox(deps: BotkitRouteDeps): Record<string, unknown> {
  const prototypes = listPrototypes(deps.db)
    .filter((prototype) => prototype.state !== 'released')
    .map((prototype) => ({
      name: prototype.name,
      state: prototype.state,
      messages: prototype.botStatus === 'connected' ? listUnackedMessages(deps.db, prototype.name, MAX_MESSAGES_PER_PROTOTYPE) : [],
    }));
  const botProposals = listUnackedBotProposals(deps.db, MAX_BOT_PROPOSALS)
    .map(({ id, specYaml, persona }) => ({ id, spec_yaml: specYaml, persona }));
  return { prototypes, bot_proposals: botProposals };
}

function recordBot(deps: BotkitRouteDeps, name: string, status: 'connected' | 'released'): boolean {
  const prototype = findPrototype(deps.db, name);
  if (prototype === undefined) return false;
  setPrototypeBotStatus(deps.db, name, status);
  // A dropped prototype leaves the outbox once botkit has let its bot go.
  if (status === 'released' && prototype.state === 'dropped') setPrototypeState(deps.db, name, 'released');
  return true;
}

type PostResult = { status: number; body: Record<string, unknown> };
const OK: PostResult = { status: HTTP_OK, body: { ok: true } };
const BAD_REQUEST: PostResult = { status: HTTP_BAD_REQUEST, body: { error: 'bad_request' } };

async function post(path: string, body: unknown, deps: BotkitRouteDeps): Promise<PostResult> {
  if (path === `${BOTKIT_PREFIX}ack`) {
    const parsed = ackSchema.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    ackPrototypeMessages(deps.db, parsed.data.messages, deps.now());
    ackBotProposals(deps.db, parsed.data.bot_proposals, deps.now());
    return OK;
  }
  if (path === `${BOTKIT_PREFIX}bot`) {
    const parsed = botSchema.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    return recordBot(deps, parsed.data.prototype, parsed.data.status) ? OK : { status: HTTP_UNPROCESSABLE, body: { error: 'unknown_prototype' } };
  }
  if (path === `${BOTKIT_PREFIX}replies`) {
    const parsed = replySchema.safeParse(body);
    if (!parsed.success) return BAD_REQUEST;
    const outcome = await handlePrototypeReply(deps.replies, parsed.data);
    if (outcome.kind === 'busy') return { status: HTTP_UNAVAILABLE, body: { error: 'busy' } };
    return outcome.kind === 'done' ? OK : { status: HTTP_UNPROCESSABLE, body: { error: outcome.reason } };
  }
  return { status: HTTP_NOT_FOUND, body: { error: 'not_found' } };
}

async function serve(req: IncomingMessage, res: ServerResponse, path: string, deps: BotkitRouteDeps): Promise<void> {
  // botkit is not a browser: a request with an Origin comes from a page (a prototype's is same-site), so it is refused.
  if (req.headers.origin !== undefined) return sendClientJson(res, deps.redactor, HTTP_FORBIDDEN, { error: 'forbidden' });
  if (!(await isAuthorized(req, deps))) return sendClientJson(res, deps.redactor, HTTP_UNAUTHORIZED, { error: 'unauthorized' });
  if (req.method === 'GET' && path === `${BOTKIT_PREFIX}outbox`) return sendClientJson(res, deps.redactor, HTTP_OK, outbox(deps));
  if (req.method !== 'POST') return sendClientJson(res, deps.redactor, HTTP_NOT_FOUND, { error: 'not_found' });
  const result = await post(path, await readJson(req), deps);
  sendClientJson(res, deps.redactor, result.status, result.body);
}

/** Handles one /internal/botkit/* request. A failure answers 503, which botkit retries. */
export function handleBotkitRequest(req: IncomingMessage, res: ServerResponse, path: string, deps: BotkitRouteDeps): void {
  serve(req, res, path, deps).catch((error: unknown) => {
    logWebError(deps.db, deps.redactor, 'botkit_route', error);
    if (!res.headersSent) sendClientJson(res, deps.redactor, HTTP_UNAVAILABLE, { error: 'unavailable' });
  });
}
