import type { DatabaseSync } from 'node:sqlite';
import type { CaptureHandler } from '../capture.js';
import type { ProjectConfig } from '../config.js';
import { rememberTurn } from '../message-router.js';
import type { Route } from '../message-router.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { askNoticeRef, reaskAfterComment, wasPlainNo, withdrawUnsentAsk } from '../leon/ticket-decisions.js';
import type { KevinReply } from '../leon/ticket-decisions.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import { isTopicGone } from '../telegram.js';
import type { GroupPlace, OwnerButtonTap, OwnerMessage, TelegramTarget } from '../telegram.js';
import { askButtons, buttonTapText, parseAskTap, recordAskTap } from './ask-buttons.js';
import { isNoneOfTheseTap } from './image-ask.js';
import { askOfTopicMessage, BOARDROOM_TOPIC, GENERAL_TOPIC } from './notifier.js';
import type { Notice, NotifyResult } from './notifier.js';

/**
 * BULLPEN-122: Leon's project group. One Telegram supergroup with forum topics, one topic per project plus General,
 * and Leon as the only bot. Questions and notices about one project go to its topic; everything else stays in Kevin's
 * private chat.
 *
 * - Kevin adopts the group by typing /usegroup in it; Bullpen reads the chat id from that update, so he never pastes ids.
 * - A project's topic is created on first use (createForumTopic) or bound by Kevin's /topic <project> typed in a topic.
 * - Only Kevin's own messages and taps pass the Telegram gate (telegram.ts); here, only those in the adopted group count.
 * - In a project topic, Kevin's reply to a question Bullpen asked there answers it; for any other message the message
 *   router (BULLPEN-179) answers, gives the status, files a ticket in that project (capture.ts) or asks first. In
 *   General he talks to Leon as in his chat.
 * - BULLPEN-221: Boardroom Asks go to the Boardroom topic and are approved only by Kevin's tap there. It is created on
 *   first use or bound by his /boardroom typed in a topic; text written in it approves nothing.
 */

const ACTOR = 'bullpen';
const USE_GROUP_COMMAND = /^\/usegroup(?:@\w+)?$/i;
const TOPIC_COMMAND = /^\/topic(?:@\w+)?\s+(\S+)$/i;
const BOARDROOM_COMMAND = /^\/boardroom(?:@\w+)?$/i;
const BOARDROOM_TOPIC_NAME = 'Boardroom';
const BOARDROOM_TEXT_REPLY = 'Nothing was approved: in this topic only the Approve button counts. To reject an Ask, use the Boardroom page. For anything else, write to me in General or in a project topic.';
/** Telegram's limit on a topic name. */
const MAX_TOPIC_NAME = 128;

export function groupChatId(db: DatabaseSync): number | undefined {
  const row = db.prepare('SELECT chat_id FROM telegram_group WHERE id = 1').get();
  return row === undefined ? undefined : Number(row['chat_id']);
}

function setGroup(db: DatabaseSync, chatId: number, now: Date): void {
  db.prepare('INSERT INTO telegram_group (id, chat_id, set_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET chat_id = excluded.chat_id, set_at = excluded.set_at').run(chatId, now.toISOString());
  // A new group has new topics: the old map pointed into the old group, and the old group's message ids mean nothing here.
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

/** What a topic event is about: its project, or for the Boardroom topic (no project) a payload field. */
function logTopic(deps: Pick<TopicDeps, 'db' | 'redactor'>, actor: string, topic: string, payload: Record<string, unknown>): void {
  const about = topic === BOARDROOM_TOPIC ? { payload: { ...payload, topic } } : { project: topic, payload };
  appendEvent(deps.db, deps.redactor, { actor, kind: 'telegram_topic', ...about });
}

/** Where a send for `topic` goes: the group topic when it exists, else undefined (Kevin's private chat). */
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
  /** Read at each use: prototypes come and go. */
  projects: () => readonly ProjectConfig[];
  createTopic: (chatId: number, name: string) => Promise<number>;
}

/**
 * The notifier's topicReady: true when a notice for `topic` can go to the group, creating a managed project's topic (or
 * the Boardroom topic) on first use. False with no group, or for a name that is no managed project.
 */
export async function ensureTopic(deps: TopicDeps, topic: string): Promise<boolean> {
  // Two notices for a new project at once share one createForumTopic call.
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

/**
 * The notifier's topicGone: when `error` says the topic no longer exists, forgets the project's topic (the next use
 * creates a new one) and returns true.
 */
export function forgetGoneTopic(deps: Pick<TopicDeps, 'db' | 'redactor'>, topic: string, error: unknown): boolean {
  if (!isTopicGone(error)) return false;
  deps.db.prepare('DELETE FROM telegram_topics WHERE project = ?').run(topic);
  logTopic(deps, ACTOR, topic, { how: 'gone' });
  return true;
}

/**
 * BULLPEN-122: sends to `topic` in the group (creating it on first use), else to Kevin's private chat: when there is no
 * group, the topic cannot be created, or it is gone (then it is forgotten). Used for albums, which bypass the notifier.
 */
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

/** The project whose topic this group place is in (BOARDROOM_TOPIC in that topic); undefined in General, an unbound topic or another chat. */
export function projectOfPlace(db: DatabaseSync, place: GroupPlace): string | undefined {
  if (place.chatId !== groupChatId(db) || place.threadId === undefined) return undefined;
  return projectOfThread(db, place.threadId);
}

/** True when the place is in the adopted group. */
export function inAdoptedGroup(db: DatabaseSync, place: GroupPlace): boolean {
  return groupChatId(db) === place.chatId;
}

export interface GroupRouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  projects: () => readonly ProjectConfig[];
  notify: (notice: Notice) => Promise<NotifyResult>;
  /** createTicketAnswerHandler: records Kevin's reply to a question on its ticket; undefined when it is not open. */
  ticketAnswers: (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined>;
  /**
   * Files Kevin's message as a ticket in `project` (asking first when unclear); replies in the project's topic. Absent
   * while captures are off: the message is then a normal conversation (`route`).
   */
  fileInProject?: (message: OwnerMessage, project: string) => Promise<void>;
  /** A message in General (or an unbound topic): the normal router; Leon answers in Kevin's private chat. */
  route: (message: OwnerMessage) => Promise<void>;
}

/** Routes one of Kevin's messages from a supergroup (already past the Telegram owner gate). */
export function createGroupRouter(deps: GroupRouterDeps): (message: OwnerMessage) => Promise<void> {
  const say = async (text: string, topic: string): Promise<void> => {
    await deps.notify({ kind: 'command_reply', text, topic });
  };
  return async (message) => {
    const place = message.group;
    if (place === undefined) return;
    const text = message.text.trim();
    // Typed by Kevin in the group itself: the chat id comes from this update, never from pasted text.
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
    if (askEventId !== undefined) return answerInTopic(deps, message, askEventId, project);
    if (deps.fileInProject === undefined) return deps.route(message);
    await deps.fileInProject(message, project);
  };
}

const NOT_OPEN = 'That question is no longer open, so nothing changed.';
const NOT_APPROVED = 'OK, not approved.';
const SAVED_NOT_APPROVED = 'Saved as a comment, not approved: tap to approve.';

/**
 * Kevin's reply to a ticket question in its topic. BULLPEN-361: a reply saved only as a comment is told so in one line,
 * with the question's approving options as buttons again.
 */
async function answerInTopic(deps: GroupRouterDeps, message: OwnerMessage, askEventId: number, project: string): Promise<void> {
  const note = await deps.ticketAnswers({ text: message.text, askReply: { eventId: askEventId } }, { kind: 'kevin_telegram', messageId: message.messageId, text: message.text });
  if (note === undefined) {
    await deps.notify({ kind: 'command_reply', text: NOT_OPEN, topic: project });
    return;
  }
  if (wasPlainNo(deps.db, askEventId, message.text)) {
    await deps.notify({ kind: 'command_reply', text: NOT_APPROVED, topic: project });
    return;
  }
  const reask = reaskAfterComment(deps.db, deps.redactor, askEventId, deps.now());
  if (reask === undefined) {
    await deps.notify({ kind: 'command_reply', text: 'Got it: your answer is on the ticket.', topic: project });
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
  /** What the router may answer from for this project (router-facts.ts). */
  facts: (project: string) => Promise<string[]>;
  capture: Pick<CaptureHandler, 'fileIn'>;
  notify: (notice: Notice) => Promise<NotifyResult>;
}

/**
 * BULLPEN-179: the group router's fileInProject. The message router reads Kevin's own words and answers in the topic,
 * or hands a change to capture (filed now, or asked about first, with the Undo and File buttons as before). Someone
 * else's words (forwarded) are not his request: they are filed as a capture as before, never routed.
 */
export function createTopicRouting(deps: TopicRoutingDeps): (message: OwnerMessage, project: string) => Promise<void> {
  return async (message, project) => {
    if (message.forwarded === true) return deps.capture.fileIn(message, project);
    const place = `topic:${project}`;
    let decision: Awaited<ReturnType<Route>>;
    try {
      decision = await deps.route({ place, project, facts: await deps.facts(project), text: message.text });
      rememberTurn(deps, place, 'kevin', message.text, deps.now());
      rememberTurn(deps, place, 'bot', decision.reply, deps.now());
    } catch (error) {
      // Kevin always gets an answer: without the router, the message takes the capture path as before BULLPEN-179.
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'topic_route', message: error instanceof Error ? error.message : String(error) } });
      return deps.capture.fileIn(message, project);
    }
    if (decision.action === 'file' || decision.action === 'confirm') {
      return deps.capture.fileIn(message, project, { action: decision.action, reply: decision.reply });
    }
    try {
      await deps.notify({ kind: 'command_reply', text: decision.reply, topic: project, noLinkPreview: true });
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'topic_route_reply', message: error instanceof Error ? error.message : String(error) } });
    }
  };
}

export interface GroupTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  notify: (notice: Notice) => Promise<NotifyResult>;
  /** createTicketAnswerHandler: records Kevin's answer on the ticket; undefined when the question is not open. */
  ticketAnswers: (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined>;
  /** A capture button (capture.ts): handled there, returns true. False for any other button. */
  captureTap: (data: string) => Promise<boolean>;
  /** BULLPEN-221: an Approve button on a Boardroom Ask (approveTapReply): the reply, or undefined for any other button. */
  approveTap?: (data: string) => Promise<string | undefined>;
}

/**
 * Kevin's tap on a button in the group (already past the owner gate). Only taps in the adopted group count. A tap on a
 * ticket question is recorded on its ticket in code, with no Leon turn; "None of these" on an image question asks for
 * his own words as a reply to the question instead.
 */
export function createGroupTapHandler(deps: GroupTapDeps): (tap: OwnerButtonTap, place: GroupPlace) => Promise<void> {
  return async (tap, place) => {
    if (!inAdoptedGroup(deps.db, place)) return;
    const topic = projectOfPlace(deps.db, place) ?? GENERAL_TOPIC;
    const approved = await deps.approveTap?.(tap.data);
    if (approved !== undefined) {
      await deps.notify({ kind: 'command_reply', text: approved, topic });
      return;
    }
    if (await deps.captureTap(tap.data)) return;
    const askTap = parseAskTap(tap.data);
    if (askTap === undefined) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'telegram_group_button', message: 'unknown button' } });
      return;
    }
    if (isNoneOfTheseTap(deps.db, askTap.eventId, askTap.optionIndex)) {
      await deps.notify({ kind: 'command_reply', text: 'Reply to the question with what you would like instead, and I will put it on the ticket.', topic });
      return;
    }
    if (recordAskTap(deps.db, deps.redactor, tap.data) === 'repeat') return;
    const text = buttonTapText(deps.db, tap.data) ?? '';
    const note = await deps.ticketAnswers({ text, askTap }, { kind: 'kevin_telegram', messageId: tap.messageId, text, tapped: true });
    await deps.notify({ kind: 'command_reply', text: note === undefined ? NOT_OPEN : 'Got it: your choice is on the ticket.', topic });
  };
}
