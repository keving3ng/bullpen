import type { DatabaseSync } from 'node:sqlite';
import type { CaptureHandler } from '../capture.js';
import type { ProjectConfig } from '../config.js';
import { confirmAnswer, rememberTurn } from '../message-router.js';
import type { Route } from '../message-router.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { answerOutcome, askNoticeRef, isStillOpen, reaskAfterComment, storedTicketAsk, unclearReply, wasPlainNo, withdrawUnsentAsk } from '../leon/ticket-decisions.js';
import type { KevinReply } from '../leon/ticket-decisions.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { isTopicGone } from '../telegram.js';
import type { GroupPlace, OwnerButtonTap, OwnerMessage, TelegramTarget } from '../telegram.js';
import { askButtons, askOptions, buttonTapText, isRepeatTap, markAskTapped, parseAskTap, reopenAskTap } from './ask-buttons.js';
import { isNoneOfTheseTap } from './image-ask.js';
import { askOfTopicMessage, BOARDROOM_TOPIC, GENERAL_TOPIC } from './notifier.js';
import type { Notice, NotifyResult } from './notifier.js';

const ACTOR = 'bullpen';
const USE_GROUP_COMMAND = /^\/usegroup(?:@\w+)?$/i;
const TOPIC_COMMAND = /^\/topic(?:@\w+)?\s+(\S+)$/i;
const BOARDROOM_COMMAND = /^\/boardroom(?:@\w+)?$/i;
const BOARDROOM_TOPIC_NAME = 'Boardroom';
const BOARDROOM_TEXT_REPLY = 'Nothing was approved: in this topic only the Approve button counts. To reject an Ask, use the Boardroom page. For anything else, write to me in General or in a project topic.';
const MAX_TOPIC_NAME = 128;

export function groupChatId(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT chat_id FROM telegram_group WHERE id = 1').get();
  return row === undefined ? undefined : Number(row['chat_id']);
}

function setGroup(db: DatabaseSync, chatId: number, now: Date): void {
  db.prepare('INSERT INTO telegram_group (id, chat_id, set_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, set_at = excluded.set_at').run(chatId, now.toISOString());
  db.prepare('DELETE FROM telegram_topics').run();
  db.prepare('UPDATE notices SET message_id = NULL WHERE topic IS NOT NULL').run();
}

function topicThread(db: DatabaseSync, project: string): number | undefined {
  const row = db.prepare('SELECT thread_id FROM telegram_topics WHERE project = ?').get(project);
  return row === undefined ? undefined : Number(row['thread_id']);
}

function projectOfThread(db: DatabaseSync, threadId: number): string | undefined {
  const row = db.prepare('SELECT project FROM telegram_topics WHERE thread_id = ?').get(threadId);
  return row === undefined ? undefined : String(row['project']);
}

function setTopic(db: DatabaseSync, project: string, threadId: number, now: Date): void {
  db.prepare('DELETE FROM telegram_topics WHERE thread_id = ? OR project = ?').run(threadId, project);
  db.prepare('INSERT INTO telegram_topics (project, thread_id, set_at) VALUES (?, ?, ?)').run(project, threadId, now.toISOString());
}

function logTopic(deps: Pick<TopicDeps, 'db' | 'redactor'>, actor: string, topic: string, payload: Record<string, unknown>): void {
  const about = topic === BOARDROOM_TOPIC ? { payload: { ...payload, topic } } : { project: topic, payload };
  appendEvent(deps.db, deps.redactor, { actor, kind: 'telegram_topic', ...about });
}

export function topicTarget(db: DatabaseSync, topic: string | undefined): TelegramTarget | undefined {
  const chatId = groupChatId(db);
  if (topic === undefined || chatId === undefined) return undefined;
  if (topic === GENERAL_TOPIC) return { chatId };
  const threadId = topicThread(db, topic);
  return threadId === undefined ? undefined : { chatId, threadId };
}

export interface TopicDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  projects: () => readonly ProjectConfig[];
  createTopic: (chatId: number, name: string) => Promise<number>;
}

export async function ensureTopic(deps: TopicDeps, topic: string): Promise<boolean> {
  const running = creating.get(topic);
  if (running !== undefined) return running;
  const work = ensureTopicNow(deps, topic).finally(() => creating.delete(topic));
  creating.set(topic, work);
  return work;
}

const creating = new Map<string, Promise<boolean>>();

async function ensureTopicNow(deps: TopicDeps, topic: string): Promise<boolean> {
  const chatId = groupChatId(deps.db);
  if (chatId === undefined) return false;
  if (topic === GENERAL_TOPIC || topicThread(deps.db, topic) !== undefined) return true;
  const boardroom = topic === BOARDROOM_TOPIC;
  if (!boardroom && !deps.projects().some((project) => project.name === topic)) return false;
  const threadId = await deps.createTopic(chatId, boardroom ? BOARDROOM_TOPIC_NAME : topic.slice(0, MAX_TOPIC_NAME));
  setTopic(deps.db, topic, threadId, deps.now());
  logTopic(deps, ACTOR, topic, { threadId, how: 'created' });
  return true;
}

export function forgetGoneTopic(deps: Pick<TopicDeps, 'db' | 'redactor'>, topic: string, error: unknown): boolean {
  if (!isTopicGone(error)) return false;
  deps.db.prepare('DELETE FROM telegram_topics WHERE project = ?').run(topic);
  logTopic(deps, ACTOR, topic, { how: 'gone' });
  return true;
}

export async function sendToTopic(deps: TopicDeps, topic: string, send: (target: TelegramTarget | undefined) => Promise<void>): Promise<void> {
  let target: TelegramTarget | undefined;
  try {
    target = (await ensureTopic(deps, topic)) ? topicTarget(deps.db, topic) : undefined;
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'warn', payload: { stage: 'topic_create', topic, message: error instanceof Error ? error.message : String(error) } });
  }
  if (target === undefined) return send(undefined);
  try {
    await send(target);
  } catch (error) {
    if (!forgetGoneTopic(deps, topic, error)) throw error;
    await send(undefined);
  }
}

export function projectOfPlace(db: DatabaseSync, place: GroupPlace): string | undefined {
  if (place.chatId !== groupChatId(db) || place.threadId === undefined) return undefined;
  return projectOfThread(db, place.threadId);
}

export function inAdoptedGroup(db: DatabaseSync, place: GroupPlace): boolean {
  return groupChatId(db) === place.chatId;
}

export interface GroupRouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  projects: () => readonly ProjectConfig[];
  notify: (notice: Notice) => Promise<NotifyResult>;
  ticketAnswers: (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined>;
  fileInProject?: (message: OwnerMessage, project: string) => Promise<void>;
  route: (message: OwnerMessage) => Promise<void>;
}

export function createGroupRouter(deps: GroupRouterDeps): (message: OwnerMessage) => Promise<void> {
  const say = async (text: string, topic: string): Promise<void> => {
    await deps.notify({ kind: 'command_reply', text, topic });
  };
  return async (message) => {
    const place = message.group;
    if (place === undefined) return;
    const text = message.text.trim();
    if (USE_GROUP_COMMAND.test(text) && message.forwarded !== true) {
      setGroup(deps.db, place.chatId, deps.now());
      appendEvent(deps.db, deps.redactor, { actor: 'kevin', kind: 'telegram_group', payload: { chatId: place.chatId } });
      await say("This is now Leon's project group. Each project gets its own topic the first time I have something for it; to bind a topic by hand, type /topic <project> in it.", GENERAL_TOPIC);
      return;
    }
    if (!inAdoptedGroup(deps.db, place)) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'telegram_rejected', payload: { stage: 'group_not_adopted', chatId: place.chatId } });
      return;
    }
    const bind = TOPIC_COMMAND.exec(text);
    if (bind !== null && message.forwarded !== true) {
      const project = deps.projects().find((candidate) => candidate.name.toLowerCase() === (bind[1] ?? '').toLowerCase());
      if (place.threadId === undefined) return say('Type /topic <project> inside the topic you want for that project.', GENERAL_TOPIC);
      if (project === undefined) return say(`I don't manage a project called ${(bind[1] ?? '').slice(0, 40)}.`, GENERAL_TOPIC);
      setTopic(deps.db, project.name, place.threadId, deps.now());
      logTopic(deps, 'kevin', project.name, { threadId: place.threadId, how: 'bound' });
      return say(`This topic is now ${project.name}'s.`, project.name);
    }
    if (BOARDROOM_COMMAND.test(text) && message.forwarded !== true) {
      if (place.threadId === undefined) return say('Type /boardroom inside the topic you want for approvals.', GENERAL_TOPIC);
      setTopic(deps.db, BOARDROOM_TOPIC, place.threadId, deps.now());
      logTopic(deps, 'kevin', BOARDROOM_TOPIC, { threadId: place.threadId, how: 'bound' });
      return say('Boardroom Asks now come to this topic.', BOARDROOM_TOPIC);
    }
    const project = projectOfPlace(deps.db, place);
    if (project === undefined) return deps.route(message);
    if (project === BOARDROOM_TOPIC) return say(BOARDROOM_TEXT_REPLY, BOARDROOM_TOPIC);
    const askEventId = place.replyTo === undefined || message.forwarded === true ? undefined : askOfTopicMessage(deps.db, project, place.replyTo);
    if (askEventId !== undefined) return storedTicketAsk(deps.db, askEventId) === undefined ? deps.route(message) : answerInTopic(deps, message, askEventId, project);
    if (deps.fileInProject === undefined) return deps.route(message);
    await deps.fileInProject(message, project);
  };
}

const NOT_OPEN = 'That question is no longer open, so nothing changed.';
const NOT_APPROVED = 'OK, not approved.';
const ONLY_ASKED = 'That reads as a question, so nothing changed. The question is still open.';
const WHICH_ONE = 'Which one do you mean? Nothing changed, and the question is still open.';
const SAVED_NOT_APPROVED = 'Saved as a comment, not approved: tap to approve.';
const TAP_NOT_SAVED = 'Not saved: I could not put your choice on the ticket. Tap again.';
const REPLY_NOT_SAVED = 'Not saved: I could not put your answer on the ticket. Reply to this message with it again.';
const NOT_SAVED_CLOSED = 'Not saved: I could not put your answer on the ticket, and that question is no longer open.';
const ONLY_A_COMMENT = 'Your answer is on the ticket as a comment, but it is not recorded as your decision.';
const NOT_PASSED_ON = 'Not saved: something went wrong before I could act on your choice. Tap again.';

function savedLine(deps: Pick<GroupRouterDeps, 'db' | 'now'>, askEventId: number, saved: string): string {
  const outcome = answerOutcome(deps.db, askEventId, deps.now());
  return outcome.kind === 'saved' && !outcome.isDecision ? ONLY_A_COMMENT : saved;
}

async function saidNotDone(deps: Pick<GroupRouterDeps, 'db' | 'now' | 'notify'>, askEventId: number, topic: string, notSaved: string): Promise<boolean> {
  const outcome = answerOutcome(deps.db, askEventId, deps.now());
  if (outcome.kind === 'saved') return false;
  if (outcome.kind === 'refused') await deps.notify({ kind: 'command_reply', text: `Your answer was not carried out: ${outcome.why}.`, topic });
  else if (outcome.options === undefined) await deps.notify({ kind: 'command_reply', text: NOT_SAVED_CLOSED, topic });
  else await deps.notify({ kind: 'command_reply', text: notSaved, topic, ref: askNoticeRef(askEventId), buttons: askButtons(askEventId, outcome.options) });
  return true;
}

async function answerInTopic(deps: GroupRouterDeps, message: OwnerMessage, askEventId: number, project: string): Promise<void> {
  const note = await deps.ticketAnswers({ text: message.text, askReply: { eventId: askEventId } }, { kind: 'kevin_telegram', messageId: message.messageId, text: message.text });
  const unclear = note === undefined ? unclearReply(deps.db, askEventId, message.text, deps.now()) : undefined;
  if (unclear !== undefined) {
    await deps.notify({ kind: 'command_reply', text: WHICH_ONE, topic: project, ref: askNoticeRef(askEventId), buttons: askButtons(askEventId, unclear.options) });
    return;
  }
  if (note === undefined) {
    const asked = message.text.includes('?') && isStillOpen(deps.db, askEventId, deps.now());
    await deps.notify({ kind: 'command_reply', text: asked ? ONLY_ASKED : NOT_OPEN, topic: project });
    return;
  }
  if (await saidNotDone(deps, askEventId, project, REPLY_NOT_SAVED)) return;
  if (wasPlainNo(deps.db, askEventId, message.text)) {
    await deps.notify({ kind: 'command_reply', text: NOT_APPROVED, topic: project });
    return;
  }
  const reask = reaskAfterComment(deps.db, deps.redactor, askEventId, deps.now());
  if (reask === undefined) {
    await deps.notify({ kind: 'command_reply', text: savedLine(deps, askEventId, 'Got it: your answer is on the ticket.'), topic: project });
    return;
  }
  const buttons = askButtons(reask.eventId, reask.options).filter((_button, index) => reask.approving.includes(index));
  let result: NotifyResult;
  try {
    result = await deps.notify({ kind: 'command_reply', text: SAVED_NOT_APPROVED, topic: project, ref: askNoticeRef(reask.eventId), buttons });
  } catch (error) {
    withdrawUnsentAsk(deps.db, deps.redactor, reask.eventId, reask.ticket, 'not_sent');
    throw error;
  }
  if (result !== 'sent' && result !== 'queued') withdrawUnsentAsk(deps.db, deps.redactor, reask.eventId, reask.ticket, result);
}

export interface TopicRoutingDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  route: Route;
  facts: (project: string) => Promise<string[]>;
  capture: Pick<CaptureHandler, 'fileIn'>;
  notify: (notice: Notice) => Promise<NotifyResult>;
  sendScreenshot: (project: string, caption: string) => Promise<boolean>;
}

const BARE_ANSWER_REPLY = 'I cannot tell what that answers, so nothing was filed. If a question is waiting here, tap its button or reply to that message. Otherwise say the change again.';
const NO_SCREENSHOT = 'I could not take a screenshot of it just now.';

async function screenshotSent(deps: TopicRoutingDeps, project: string, caption: string): Promise<boolean> {
  try {
    return await deps.sendScreenshot(project, caption);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'topic_screenshot', message: error instanceof Error ? error.message : String(error) } });
    return false;
  }
}

export function createTopicRouting(deps: TopicRoutingDeps): (message: OwnerMessage, project: string) => Promise<void> {
  return async (message, project) => {
    if (message.forwarded === true) return deps.capture.fileIn(message, project);
    if (confirmAnswer(message.text) !== undefined) {
      await deps.notify({ kind: 'command_reply', text: BARE_ANSWER_REPLY, topic: project });
      return;
    }
    const place = `topic:${project}`;
    let decision: Awaited<ReturnType<Route>>;
    try {
      decision = await deps.route({ place, project, facts: await deps.facts(project), text: message.text });
      rememberTurn(deps, place, 'kevin', message.text, deps.now());
      rememberTurn(deps, place, 'bot', decision.reply, deps.now());
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'topic_route', message: error instanceof Error ? error.message : String(error) } });
      return deps.capture.fileIn(message, project);
    }
    if (decision.action === 'file' || decision.action === 'confirm') {
      return deps.capture.fileIn(message, project, { action: decision.action, reply: decision.reply });
    }
    try {
      if (decision.screenshot === true && (await screenshotSent(deps, project, decision.reply))) return;
      const text = decision.screenshot === true ? NO_SCREENSHOT : decision.reply;
      await deps.notify({ kind: 'command_reply', text, topic: project, noLinkPreview: true });
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'topic_route_reply', message: error instanceof Error ? error.message : String(error) } });
    }
  };
}

export interface GroupTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  notify: (notice: Notice) => Promise<NotifyResult>;
  ticketAnswers: (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined>;
  captureTap: (data: string, messageId: number) => Promise<boolean>;
  approveTap?: (data: string) => Promise<string | undefined>;
  passOn: (tap: OwnerButtonTap, text: string) => Promise<void>;
}

function reachedLeon(db: DatabaseSync, messageId: number, afterEventId: number): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'message' AND actor = 'kevin' AND id > ? AND json_extract(payload, '$.messageId') = ? LIMIT 1").get(afterEventId, messageId) !== undefined;
}

async function passTapOn(deps: GroupTapDeps, tap: OwnerButtonTap, askTap: { eventId: number; optionIndex: number }, text: string, topic: string): Promise<void> {
  const tapEventId = markAskTapped(deps.db, deps.redactor, askTap);
  try {
    await deps.passOn(tap, text);
  } catch (error) {
    if (reachedLeon(deps.db, tap.messageId, tapEventId)) throw error;
    reopenAskTap(deps.db, deps.redactor, askTap.eventId);
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'telegram_group_tap', message: error instanceof Error ? error.message : String(error) } });
    await deps.notify({ kind: 'command_reply', text: NOT_PASSED_ON, topic, ref: askNoticeRef(askTap.eventId), buttons: askButtons(askTap.eventId, askOptions(deps.db, askTap.eventId)) });
  }
}

export function createGroupTapHandler(deps: GroupTapDeps): (tap: OwnerButtonTap, place: GroupPlace) => Promise<void> {
  return async (tap, place) => {
    if (!inAdoptedGroup(deps.db, place)) return;
    const topic = projectOfPlace(deps.db, place) ?? GENERAL_TOPIC;
    const approved = await deps.approveTap?.(tap.data);
    if (approved !== undefined) {
      await deps.notify({ kind: 'command_reply', text: approved, topic });
      return;
    }
    if (await deps.captureTap(tap.data, tap.messageId)) return;
    const askTap = parseAskTap(tap.data);
    if (askTap === undefined) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'telegram_group_button', message: 'unknown button' } });
      return;
    }
    if (isNoneOfTheseTap(deps.db, askTap.eventId, askTap.optionIndex)) {
      await deps.notify({ kind: 'command_reply', text: 'Reply to the question with what you would like instead, and I will put it on the ticket.', topic });
      return;
    }
    if (isRepeatTap(deps.db, deps.redactor, askTap)) return;
    const text = buttonTapText(deps.db, tap.data);
    if (text !== undefined && storedTicketAsk(deps.db, askTap.eventId) === undefined) return passTapOn(deps, tap, askTap, text, topic);
    const note = text === undefined ? undefined : await deps.ticketAnswers({ text, askTap }, { kind: 'kevin_telegram', messageId: tap.messageId, text, tapped: true });
    if (note === undefined) {
      await deps.notify({ kind: 'command_reply', text: NOT_OPEN, topic });
      return;
    }
    if (await saidNotDone(deps, askTap.eventId, topic, TAP_NOT_SAVED)) return;
    markAskTapped(deps.db, deps.redactor, askTap);
    await deps.notify({ kind: 'command_reply', text: savedLine(deps, askTap.eventId, 'Got it: your choice is on the ticket.'), topic });
  };
}
