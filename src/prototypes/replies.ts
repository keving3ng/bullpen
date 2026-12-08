/**
 * A message Kevin typed to a prototype's own bot. The prototype comes from which bot received it, never from the
 * text, and no model reads it here: code does exactly one of keep, drop or "file a change ticket in that
 * prototype's project". So a reply can never approve anything, reach another project or use the usage override.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { findPrototype, isReplyHandled, queuePrototypeMessage, recordPrototypeChange, recordReplyHandled } from '../store/prototypes.js';
import type { Prototype } from '../store/prototypes.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';

/** Prototype tickets are P3, so the weekly pacer holds them before Kevin's real projects. */
export const PROTOTYPE_PRIORITY = 3;
export const PROTOTYPE_LABEL = 'prototype';
const CHANGE_TITLE_CHARS = 80;
const ACTOR = 'prototype-replies';
/** Replies that ask for nothing. */
const ACKNOWLEDGEMENTS: readonly string[] = ['thanks', 'thank you', 'ok', 'okay', 'cool', 'nice', 'great', 'looks good', 'lgtm', '👍'];

export interface PrototypeReply {
  /** Botkit's id for the Telegram message; a repeat does nothing. */
  id: string;
  prototype: string;
  text: string;
}

export interface PrototypeReplyDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'createTicket'>;
  /** Marks the prototype kept (no stale reminders). */
  keep: (name: string) => Promise<void>;
  /** Retires the prototype through Keg (reversible there). */
  drop: (name: string) => Promise<void>;
  now: () => Date;
}

/** `refused`: botkit must not retry, and tells Kevin it could not pass the message on. */
export type ReplyOutcome = { kind: 'done' } | { kind: 'refused'; reason: string };

type Command = 'keep' | 'drop' | 'acknowledge' | 'change';

function commandOf(text: string, name: string): Command {
  const words = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (words === 'keep' || words === 'keep it' || words === `keep ${name}`) return 'keep';
  if (words === 'drop' || words === 'drop it' || words === `drop ${name}`) return 'drop';
  if (ACKNOWLEDGEMENTS.includes(words)) return 'acknowledge';
  return 'change';
}

function changeTitle(text: string): string {
  const firstLine = text.trim().split('\n', 1)[0] ?? '';
  return firstLine.length <= CHANGE_TITLE_CHARS ? firstLine : `${firstLine.slice(0, CHANGE_TITLE_CHARS - 1)}…`;
}

async function fileChange(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<void> {
  const ticket = await deps.workbench.createTicket({
    projectId: prototype.workbenchProject,
    title: changeTitle(reply.text),
    description: [
      `Kevin asked for this change in the ${prototype.name} prototype's own Telegram bot. Change only this prototype.`,
      'His words:',
      fenceUntrusted('telegram', reply.text),
    ].join('\n\n'),
    acceptance: '- The change Kevin asked for works.\n- Tests pass and the prototype is deployed.',
    labels: [PROTOTYPE_LABEL],
    status: 'ready',
    priority: PROTOTYPE_PRIORITY,
    idempotencyKey: `prototype-reply-${reply.id}`,
  });
  recordPrototypeChange(deps.db, ticket.id, prototype.name, deps.now());
}

async function runCommand(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<string | undefined> {
  const command = commandOf(reply.text, prototype.name);
  if (command === 'acknowledge') return undefined;
  if (command === 'keep') {
    await deps.keep(prototype.name);
    return 'Keeping it. I will stop asking whether to drop it.';
  }
  if (command === 'drop') {
    await deps.drop(prototype.name);
    return 'Dropped. The data is kept for a while, so you can still bring it back.';
  }
  await fileChange(deps, prototype, reply);
  return 'Got it. I will message you when that change is live.';
}

/** Replies being handled now: a concurrent retry of one does nothing. */
const inFlight = new Set<string>();

export async function handlePrototypeReply(deps: PrototypeReplyDeps, reply: PrototypeReply): Promise<ReplyOutcome> {
  if (inFlight.has(reply.id)) return { kind: 'done' };
  inFlight.add(reply.id);
  try {
    return await handleOnce(deps, reply);
  } finally {
    inFlight.delete(reply.id);
  }
}

async function handleOnce(deps: PrototypeReplyDeps, reply: PrototypeReply): Promise<ReplyOutcome> {
  if (isReplyHandled(deps.db, reply.id)) return { kind: 'done' };
  const prototype = findPrototype(deps.db, reply.prototype);
  if (prototype === undefined || prototype.state !== 'active') return { kind: 'refused', reason: 'no active prototype by that name' };
  if (reply.text.trim() === '') return { kind: 'refused', reason: 'empty message' };
  const answer = await runCommand(deps, prototype, reply);
  recordReplyHandled(deps.db, reply.id, prototype.name, deps.now());
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'prototype_reply', payload: { prototype: prototype.name, text: reply.text } });
  if (answer !== undefined) queuePrototypeMessage(deps.db, prototype.name, answer, deps.now());
  return { kind: 'done' };
}
