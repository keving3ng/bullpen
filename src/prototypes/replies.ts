import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { clearPendingChange, confirmAnswer, forgetTurns, pendingChange, rememberTurn, savePendingChange, titleFromText } from '../message-router.js';
import type { Route } from '../message-router.js';
import { findPrototype, isReplyHandled, newestPrototypeMessage, queuePrototypeMessage, recordPrototypeChange, recordReplyHandled } from '../store/prototypes.js';
import type { Prototype } from '../store/prototypes.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';

export const PROTOTYPE_PRIORITY = 3;
export const PROTOTYPE_LABEL = 'prototype';
const ACTOR = 'prototype-replies';
const ACKNOWLEDGEMENTS: readonly string[] = ['thanks', 'thank you', 'ok', 'okay', 'cool', 'nice', 'great', 'looks good', 'lgtm', '👍'];

export interface PrototypeReply {
  id: string;
  prototype: string;
  text: string;
  from?: number;
}

export interface PrototypeReplyDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'createTicket'>;
  keep: (name: string) => Promise<void>;
  drop: (name: string) => Promise<void>;
  now: () => Date;
  ownerId: number;
  route: Route;
  facts: (prototype: Prototype) => Promise<string[]>;
}

export type ReplyOutcome = { kind: 'done' } | { kind: 'busy' } | { kind: 'refused'; reason: string };

type Command = 'keep' | 'drop' | 'acknowledge' | 'change';

function commandOf(text: string, name: string): Command {
  const words = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (words === 'keep' || words === 'keep it' || words === `keep ${name}`) return 'keep';
  if (words === 'drop' || words === 'drop it' || words === `drop ${name}`) return 'drop';
  if (ACKNOWLEDGEMENTS.includes(words)) return 'acknowledge';
  return 'change';
}

const CLOSED_QUESTION_REPLY = 'That yes or no question is closed, so nothing was filed or started. Tell me what to change, or ask Leon to start a step.';
const NO_QUESTION_REPLY = 'I have no open question for that answer, so nothing was filed. Say the change again, or ask Leon to start a step.';
const CONFIRM_BUTTONS = [{ label: 'Yes, file it', reply: 'yes' }, { label: 'No', reply: 'no' }];

const DROP_BUTTONS = [{ label: 'Yes, drop it', reply: 'yes' }, { label: 'No', reply: 'no' }];
const DROP_KEY_PREFIX = 'prototype-drop-';

function isDropChange(change: { key: string }): boolean {
  return change.key.startsWith(DROP_KEY_PREFIX);
}

function isConfirmStillLast(db: DatabaseSync, name: string, pending: { key: string }): boolean {
  const newest = newestPrototypeMessage(db, name);
  const asked = isDropChange(pending) ? DROP_BUTTONS : CONFIRM_BUTTONS;
  return newest !== undefined && JSON.stringify(newest.buttons) === JSON.stringify(asked);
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

function changeText(deps: PrototypeReplyDeps, place: string, text: string): string {
  const earlier = deps.db.prepare("SELECT text FROM router_turns WHERE place = ? AND who = 'kevin' ORDER BY id DESC LIMIT 3").all(place)
    .map((row) => String(row['text'])).reverse();
  return earlier.length === 0 ? text : `${text}\n\nEarlier: ${earlier.join(' / ')}`;
}

type Answer = { text: string; buttons?: typeof CONFIRM_BUTTONS } | undefined;

function askToDrop(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Answer {
  savePendingChange(deps.db, `proto:${prototype.name}`, { title: `Drop ${prototype.name}`, text: reply.text, key: `${DROP_KEY_PREFIX}${reply.id}` }, deps.now());
  return { text: `Drop ${prototype.name}? (yes or no)`, buttons: DROP_BUTTONS };
}

async function runCommand(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<Answer> {
  const command = commandOf(reply.text, prototype.name);
  if (command === 'acknowledge') return undefined;
  if (command === 'keep') {
    await deps.keep(prototype.name);
    clearPendingChange(deps.db, `proto:${prototype.name}`);
    return { text: 'Keeping it. I will stop asking whether to drop it.' };
  }
  if (command === 'drop') return askToDrop(deps, prototype, reply);
  return routeChange(deps, prototype, reply);
}

async function answerClosedQuestion(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<Answer> {
  const place = `proto:${prototype.name}`;
  const latest = newestPrototypeMessage(deps.db, prototype.name)?.text ?? '';
  const facts = [...await deps.facts(prototype), `Your latest message to him, sent after your yes or no question closed it: ${latest}`];
  clearPendingChange(deps.db, place);
  forgetTurns(deps.db, place);
  const { action, title, reply: routed } = await deps.route({ place, project: `${prototype.name} (a prototype)`, facts, text: reply.text });
  const named = (action === 'file' || action === 'confirm') && title !== titleFromText(reply.text) && confirmAnswer(title) === undefined;
  if (named) savePendingChange(deps.db, place, { title, text: `${title}\n\nHis message: ${reply.text}`, key: `prototype-reply-${reply.id}` }, deps.now());
  const informs = action === 'answer' || action === 'status';
  const answer = named ? { text: `File this change: ${title}? (yes or no)`, buttons: CONFIRM_BUTTONS } : { text: informs ? `${routed}\n\n${CLOSED_QUESTION_REPLY}` : CLOSED_QUESTION_REPLY };
  rememberTurn(deps, place, 'kevin', reply.text, deps.now());
  rememberTurn(deps, place, 'bot', answer.text, deps.now());
  return answer;
}

async function routeChange(deps: PrototypeReplyDeps, prototype: Prototype, reply: PrototypeReply): Promise<Answer> {
  const place = `proto:${prototype.name}`;
  const pending = pendingChange(deps.db, place, deps.now());
  const isOpen = pending !== undefined && isConfirmStillLast(deps.db, prototype.name, pending);
  const yesNo = isOpen ? confirmAnswer(reply.text) : undefined;
  const answersDrop = isOpen && yesNo !== undefined && isDropChange(pending);
  if (prototype.state === 'stopped' && !answersDrop) {
    clearPendingChange(deps.db, place);
    return { text: `${prototype.name} is stopped, so nothing was filed. Send the change again once it is running, or say drop.` };
  }
  if (pending !== undefined && !isOpen) return answerClosedQuestion(deps, prototype, reply);
  if (answersDrop) {
    if (yesNo === 'yes') await deps.drop(prototype.name);
    clearPendingChange(deps.db, place);
    return { text: yesNo === 'no' ? 'OK, keeping it for now.' : 'Dropped. The data is kept for a while, so you can still bring it back.' };
  }
  if (pending !== undefined && yesNo !== undefined) {
    if (yesNo === 'yes') await fileChange(deps, prototype, pending);
    clearPendingChange(deps.db, place);
    return { text: yesNo === 'no' ? 'OK, nothing filed.' : 'Filed it. I will message you when that change is live.' };
  }
  if (confirmAnswer(reply.text) !== undefined) {
    clearPendingChange(deps.db, place);
    return { text: NO_QUESTION_REPLY };
  }
  const decision = await deps.route({ place, project: `${prototype.name} (a prototype)`, facts: await deps.facts(prototype), text: reply.text });
  const change = { title: titleFromText(reply.text), text: changeText(deps, place, reply.text), key: `prototype-reply-${reply.id}` };
  let answer: Answer;
  if (decision.action === 'file') {
    await fileChange(deps, prototype, change);
    answer = { text: `Filed a change: ${decision.reply} I will message you when it is live.` };
  } else if (decision.action === 'confirm') {
    savePendingChange(deps.db, place, change, deps.now());
    answer = { text: `${decision.reply} (yes or no)`, buttons: CONFIRM_BUTTONS };
  } else {
    answer = { text: decision.reply };
  }
  if (decision.action !== 'confirm') clearPendingChange(deps.db, place);
  rememberTurn(deps, place, 'kevin', reply.text, deps.now());
  rememberTurn(deps, place, 'bot', answer.text, deps.now());
  return answer;
}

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
  if (reply.from !== deps.ownerId) {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'telegram_rejected', payload: { stage: 'prototype_reply_sender', prototype: reply.prototype } });
    return reply.from === undefined ? { kind: 'refused', reason: 'the reply names no sender' } : { kind: 'done' };
  }
  const prototype = findPrototype(deps.db, reply.prototype);
  if (prototype === undefined || (prototype.state !== 'active' && prototype.state !== 'stopped')) return { kind: 'refused', reason: 'no active prototype by that name' };
  if (reply.text.trim() === '') return { kind: 'refused', reason: 'empty message' };
  const answer = await runCommand(deps, prototype, reply);
  recordReplyHandled(deps.db, reply.id, prototype.name, deps.now());
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'prototype_reply', payload: { prototype: prototype.name, text: reply.text } });
  if (answer !== undefined) queuePrototypeMessage(deps.db, prototype.name, answer.text, deps.now(), answer.buttons);
  return { kind: 'done' };
}
