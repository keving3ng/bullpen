import type { DatabaseSync } from 'node:sqlite';
import { approveBlogPost } from './blog/publish.js';
import type { PublishOutcome } from './blog/publish.js';
import { flattenDirectiveText } from './directive-notice.js';
import { getDirective, setDirectiveActive, setDirectiveUrgent } from './directives.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's directive commands, handled in app code before Leon sees the message. Only exact
 * `/approve <id>`, `/revoke <id>`, `/urgent <id>` and `/urgent <id> off` act; anything else that
 * starts like one gets the syntax and never reaches Leon. The Telegram owner gate already limits
 * callers to Kevin. `/revoke 0` is Kevin's kill switch for the Ready-queue authority; `/approve 0`
 * restores it. `/urgent` lets a directive's runs use the overflow API key while usage is paused.
 * `/publish <id>` approves blog draft #id (bound to its body hash) and, when publishing is configured,
 * publishes it through code (Task B15).
 */
const APPROVE_PATTERN = /^\/approve (\d+)$/;
const REVOKE_PATTERN = /^\/revoke (\d+)$/;
const URGENT_PATTERN = /^\/urgent (\d+)$/;
const URGENT_OFF_PATTERN = /^\/urgent (\d+) off$/;
const PUBLISH_PATTERN = /^\/publish (\d+)$/;
const NEAR_MISS_PATTERN = /^\s*\/(approve|revoke|urgent|publish)/i;
const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';
const URGENT_SYNTAX_REPLY = 'Use exactly /urgent <id> or /urgent <id> off, for example /urgent 3.';
const PUBLISH_SYNTAX_REPLY = 'Use exactly /publish <id>, for example /publish 3.';
const URGENT_COMMAND_WORD = 'urgent';
const PUBLISH_COMMAND_WORD = 'publish';
const KEVIN_ACTOR = 'kevin';
/** #0 is the standing Ready-queue authority: Leon dispatches under it, so it can never be urgent. */
const DIRECTIVE_ZERO_ID = 0;
const DIRECTIVE_ZERO_URGENT_REPLY = 'Directive #0 cannot be urgent: it covers the whole Ready queue. Mark the specific directive instead.';

type Command = 'approve' | 'revoke' | 'urgent' | 'urgent_off' | 'publish';
type DirectiveCommand = Exclude<Command, 'publish'>;

/** Publishes an approved blog post (publishApproved with its deps bound); absent while BULLPEN_BLOG_PUBLISH_URL is unset. */
export type BlogPublisher = (id: number) => Promise<PublishOutcome>;

const COMMAND_PATTERNS: { command: Command; pattern: RegExp }[] = [
  { command: 'approve', pattern: APPROVE_PATTERN },
  { command: 'revoke', pattern: REVOKE_PATTERN },
  { command: 'urgent', pattern: URGENT_PATTERN },
  { command: 'urgent_off', pattern: URGENT_OFF_PATTERN },
  { command: 'publish', pattern: PUBLISH_PATTERN },
];

function parseCommand(text: string): { command: Command; digits: string } | undefined {
  for (const { command, pattern } of COMMAND_PATTERNS) {
    const digits = pattern.exec(text)?.[1];
    if (digits !== undefined) return { command, digits };
  }
  return undefined;
}

/** The syntax reply for a near miss, or undefined when `text` does not start like a command. */
function nearMissReply(text: string): string | undefined {
  const word = NEAR_MISS_PATTERN.exec(text)?.[1];
  if (word === undefined) return undefined;
  const lower = word.toLowerCase();
  if (lower === URGENT_COMMAND_WORD) return URGENT_SYNTAX_REPLY;
  if (lower === PUBLISH_COMMAND_WORD) return PUBLISH_SYNTAX_REPLY;
  return SYNTAX_REPLY;
}

function logAnswer(db: DatabaseSync, redactor: Redactor, command: DirectiveCommand, directiveId: number): void {
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', directive: directiveId, payload: { command, directiveId } });
}

function approve(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (directive.active) return `Directive #${id} is already active.`;
  setDirectiveActive(db, id, true);
  logAnswer(db, redactor, 'approve', id);
  const label = directive.kind === 'standing' ? 'Standing rule' : 'Directive';
  return `${label} #${id} is active: "${flattenDirectiveText(directive.text)}"`;
}

function revoke(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is already inactive.`;
  setDirectiveActive(db, id, false);
  logAnswer(db, redactor, 'revoke', id);
  return `Directive #${id} is revoked. Reply /approve ${id} to restore it.`;
}

/** Only an active directive other than #0 can be marked urgent. */
function markUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is not active, so it cannot be urgent. Reply /approve ${id} first.`;
  setDirectiveUrgent(db, id, true);
  logAnswer(db, redactor, 'urgent', id);
  return `Directive #${id} is urgent: it may use the overflow API key when the subscription window is exhausted.`;
}

/** Clearing works on an inactive directive too (/revoke leaves the flag; a later /approve would restore it). */
function clearUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  setDirectiveUrgent(db, id, false);
  logAnswer(db, redactor, 'urgent_off', id);
  return `Directive #${id} is no longer urgent: it will not use the overflow API key.`;
}

const SITE_31_WAIT = 'Publishing waits on the kgeng.dev CMS endpoint (SITE-31); nothing was sent.';

const PUBLISH_OUTCOME_REPLIES: Record<PublishOutcome, (id: number) => string> = {
  published: (id) => `Blog post #${id} is published on kgeng.dev.`,
  refused: (id) => `Blog post #${id} was not published: it failed the publish checks (see the event log).`,
  failed: (id) => `Blog post #${id} is approved but publishing failed (see the event log).`,
};

/** Only a `draft` with a filed review document can be approved; then it is published if a publisher is configured. */
async function publish(db: DatabaseSync, redactor: Redactor, id: number, publisher: BlogPublisher | undefined): Promise<string> {
  const approval = approveBlogPost(db, redactor, id, new Date());
  if (approval.kind === 'missing') return `No blog draft #${id}.`;
  if (approval.kind === 'not_draft') return `Blog post #${id} is ${approval.status}, not a draft; nothing was done.`;
  if (approval.kind === 'no_document') return `Blog draft #${id} has no review document, so it cannot be approved.`;
  if (publisher === undefined) return `Blog draft #${id} is approved. ${SITE_31_WAIT}`;
  return PUBLISH_OUTCOME_REPLIES[await publisher(id)](id);
}

const HANDLERS: Record<DirectiveCommand, (db: DatabaseSync, redactor: Redactor, id: number) => string> = {
  approve,
  revoke,
  urgent: markUrgent,
  urgent_off: clearUrgent,
};

/**
 * Returns the reply to send Kevin when `text` is (or looks like) an owner command, or undefined to pass
 * it to Leon. `publisher` is undefined while blog publishing is not configured: `/publish` then only approves.
 */
export async function handleOwnerCommand(
  db: DatabaseSync,
  redactor: Redactor,
  text: string,
  publisher?: BlogPublisher,
): Promise<string | undefined> {
  const parsed = parseCommand(text);
  if (parsed === undefined) return nearMissReply(text);
  const id = Number(parsed.digits);
  if (parsed.command === 'publish') {
    if (!Number.isSafeInteger(id)) return `No blog draft #${parsed.digits}.`;
    return publish(db, redactor, id, publisher);
  }
  if (!Number.isSafeInteger(id)) return `No directive #${parsed.digits}.`;
  return HANDLERS[parsed.command](db, redactor, id);
}
