/**
 * A message Kevin typed to a prototype's own bot. The prototype comes from which bot received it, never from the
 * text. Code handles keep, drop and thanks; for anything else (BULLPEN-179) a small model (message-router.ts) picks
 * one of four actions: answer, status, file a change, or ask a one-line confirm first (filed only on Kevin's yes).
 * Whatever it picks, the only write it can cause is one change ticket in that prototype's project. So a reply can
 * never approve anything, reach another project or use the usage override.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { clearPendingChange, confirmAnswer, pendingChange, rememberTurn, savePendingChange, titleFromText } from '../message-router.js';
import type { Route } from '../message-router.js';
import { findPrototype, isReplyHandled, newestPrototypeMessage, queuePrototypeMessage, recordPrototypeChange, recordReplyHandled } from '../store/prototypes.js';
import type { Prototype } from '../store/prototypes.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';

/** Prototype tickets are P3, so the weekly pacer holds them before Kevin's real projects. */
export const PROTOTYPE_PRIORITY = 3;
export const PROTOTYPE_LABEL = 'prototype';
const ACTOR = 'prototype-replies';
/** Replies that ask for nothing. */
const ACKNOWLEDGEMENTS: readonly string[] = ['thanks', 'thank you', 'ok', 'okay', 'cool', 'nice', 'great', 'looks good', 'lgtm', '👍'];

export interface PrototypeReply {
  /** Botkit's id for the Telegram message; a repeat does nothing. */
  id: string;
  prototype: string;
  text: string;
  /** BULLPEN-179: the Telegram user id of the sender, when botkit sends it: anyone but Kevin is refused. */
  from?: number;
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
  /** Kevin's Telegram user id (TELEGRAM_OWNER_ID): a reply from any other sender is refused. */
  ownerId: number;
  /** BULLPEN-179: the message router (createMessageRouter). */
  route: Route;
  /** What the router may answer from: the prototype's brief, link, health, tickets and runs. Never throws. */
  facts: (prototype: Prototype) => Promise<string[]>;
}

/** `refused`: botkit must not retry, and tells Kevin it could not pass the message on. */
export type ReplyOutcome = { kind: 'done' } | { kind: 'busy' } | { kind: 'refused'; reason: string };

type Command = 'keep' | 'drop' | 'acknowledge' | 'change';

function commandOf(text: string, name: string): Command {
  const words = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (words === 'keep' || words === 'keep it' || words === `keep ${name}`) return 'keep';
  if (words === 'drop' || words === 'drop it' || words === `drop ${name}`) return 'drop';
  if (ACKNOWLEDGEMENTS.includes(words)) return 'acknowledge';
  return 'change';
}

const STALE_CONFIRM_REPLY = 'That yes or no question is no longer open, so nothing was filed.';
const CONFIRM_BUTTONS = [{ label: 'Yes, file it', reply: 'yes' }, { label: 'No', reply: 'no' }];

function isConfirmStillLast(db: DatabaseSync, name: string): boolean {
  const newest = newestPrototypeMessage(db, name);
  return newest !== undefined && JSON.stringify(newest.buttons) === JSON.stringify(CONFIRM_BUTTONS);
}

async function fileChange(deps: PrototypeReplyDeps, prototype: Prototype, change: { title: string; text: string; key: string }): Promise<void> {
  const ticket = await deps.workbench.createTicket({
    projectId: prototype.workbenchProject,
    title: change.title,
    description: [
      `Kevin asked for this change in the ${prototype.name} prototype's own Telegram bot. Change only this prototype.`,
      'His words (with what he said just before, when he refers back to it):',
      fenceUntrusted('telegram', change.text),
    ].join('\n\n'),
    acceptance: '- The change Kevin asked for works.\n- Tests pass and the prototype is deployed.',
    labels: [PROTOTYPE_LABEL],
    status: 'ready',
    priority: PROTOTYPE_PRIORITY,
    idempotencyKey: change.key,
  });
  recordPrototypeChange(deps.db, ticket.id, prototype.name, deps.now());
}

/** Kevin's words for the ticket: his message, plus his last few before it, so "make that bigger" still reads. */
function changeText(deps: PrototypeReplyDeps, place: string, text: string): string {
  const earlier = deps.db.prepare("SELECT text FROM router_turns WHERE place = ? AND who = 'kevin' ORDER BY id DESC LIMIT 3").all(place)
    .map((row) => String(row['text'])).reverse();
  return earlier.length === 0 ? text : `${text}\n\nEarlier: ${earlier.join(' / ')}`;
}

type Answer = { text: string; buttons?: typeof CONFIRM_BUTTONS } | undefined;

async function runCommand(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<Answer> {
  const command = commandOf(reply.text, prototype.name);
  if (command === 'acknowledge') return undefined;
  if (command === 'keep') {
    await deps.keep(prototype.name);
    return { text: 'Keeping it. I will stop asking whether to drop it.' };
  }
  if (command === 'drop') {
    await deps.drop(prototype.name);
    return { text: 'Dropped. The data is kept for a while, so you can still bring it back.' };
  }
  return routeChange(deps, prototype, reply);
}

async function routeChange(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<Answer> {
  const place = `proto:${prototype.name}`;
  const pending = pendingChange(deps.db, place, deps.now());
  const yesNo = pending === undefined ? undefined : confirmAnswer(reply.text);
  if (pending !== undefined && yesNo !== undefined) {
    if (!isConfirmStillLast(deps.db, prototype.name)) {
      clearPendingChange(deps.db, place);
      return { text: STALE_CONFIRM_REPLY };
    }
    // Filed before the question is cleared: if filing fails, botkit's retry of the same yes files it then.
    if (yesNo === 'yes') await fileChange(deps, prototype, pending);
    clearPendingChange(deps.db, place);
    return { text: yesNo === 'no' ? 'OK, nothing filed.' : 'Filed it. I will message you when that change is live.' };
  }
  const decision = await deps.route({ place, project: `${prototype.name} (a prototype)`, facts: await deps.facts(prototype), text: reply.text });
  // The title is Kevin's own words: it is not fenced, and the model has read untrusted facts.
  const change = { title: titleFromText(reply.text), text: changeText(deps, place, reply.text), key: `prototype-reply-${reply.id}` };
  let answer: Answer;
  if (decision.action === 'file') {
    await fileChange(deps, prototype, change);
    answer = { text: `Filed a change: ${decision.reply} I will message you when it is live.` };
  } else if (decision.action === 'confirm') {
    savePendingChange(deps.db, place, change, deps.now());
    // Botkit shows the buttons; without them, a typed yes or no works the same.
    answer = { text: `${decision.reply} (yes or no)`, buttons: CONFIRM_BUTTONS };
  } else {
    answer = { text: decision.reply };
  }
  // Any message other than a yes or no moves the conversation on: an older question no longer waits for a yes.
  if (decision.action !== 'confirm') clearPendingChange(deps.db, place);
  // Remembered only once the action has worked, so a retried reply adds no duplicate turns.
  rememberTurn(deps, place, 'kevin', reply.text, deps.now());
  rememberTurn(deps, place, 'bot', answer.text, deps.now());
  return answer;
}

/** Replies being handled now: a concurrent retry of one is answered busy, so botkit keeps it (LEON-RETRY-2). */
const inFlight = new Set<string>();

export async function handlePrototypeReply(deps: PrototypeReplyDeps, reply: PrototypeReply): Promise<ReplyOutcome> {
  if (inFlight.has(reply.id)) return { kind: 'busy' };
  inFlight.add(reply.id);
  try {
    return await handleOnce(deps, reply);
  } finally {
    inFlight.delete(reply.id);
  }
}

async function handleOnce(deps: PrototypeReplyDeps, reply: PrototypeReply): Promise<ReplyOutcome> {
  if (isReplyHandled(deps.db, reply.id)) return { kind: 'done' };
  // BULLPEN-179: botkit limits each bot to Kevin; when it names the sender, Bullpen checks too, before anything else.
  if (reply.from !== undefined && reply.from !== deps.ownerId) {
    // Ignored, not refused: a refusal makes botkit tell the sender it could not pass the message on.
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'telegram_rejected', payload: { stage: 'prototype_reply_sender', prototype: reply.prototype } });
    return { kind: 'done' };
  }
  const prototype = findPrototype(deps.db, reply.prototype);
  if (prototype === undefined || prototype.state !== 'active') return { kind: 'refused', reason: 'no active prototype by that name' };
  if (reply.text.trim() === '') return { kind: 'refused', reason: 'empty message' };
  const answer = await runCommand(deps, prototype, reply);
  recordReplyHandled(deps.db, reply.id, prototype.name, deps.now());
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'prototype_reply', payload: { prototype: prototype.name, text: reply.text } });
  if (answer !== undefined) queuePrototypeMessage(deps.db, prototype.name, answer.text, deps.now(), answer.buttons);
  return { kind: 'done' };
}
