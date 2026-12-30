import type { DatabaseSync } from 'node:sqlite';
import type { Leon } from './leon/agent.js';
import type { AnsweredQuestion, TurnOrigin } from './leon/turn-context.js';
import { kevinAnswer, whichOptionNote } from './leon/kevin-answer.js';
import { recordTypedChoice, unansweredTickets } from './leon/unanswered.js';
import { askOutsideAnswer, buttonTapText, recordAskTap } from './messaging/ask-buttons.js';
import { wordReply } from './leon/word-reply.js';
import { deliverTurnReply } from './messaging/notifier.js';
import type { Notice, Notifier } from './messaging/notifier.js';
import type { TypingIndicator } from './messaging/typing-indicator.js';
import { DEFAULT_LIVE_OVERRIDE_DEPS, handleLiveOverrideCommand } from './live-override-command.js';
import type { LiveOverrideCommandDeps } from './live-override-command.js';
import { handleChatgptCommand } from './leftover/command.js';
import { handlePlanCommand } from './plan-command.js';
import { handleHandoffCommand } from './handoffs.js';
import { handleLessonCommand } from './lessons/command.js';
import type { LessonCommandDeps } from './lessons/command.js';
import { handleOwnerCommand } from './owner-commands.js';
import type { BlogPublisher } from './owner-commands.js';
import type { HoldCommandDeps } from './hold-command.js';
import type { FailoverCommandDeps } from './failover-command.js';
import type { KevinReply } from './leon/ticket-decisions.js';
import type { Redactor } from './store/redact.js';
import type { OwnerMessage } from './telegram.js';
import { shipRequestOf, SHIP_UNAVAILABLE_REPLY } from './ship-command.js';
import type { ShipRequest } from './ship-command.js';
import { carriesLoginLink, WEB_LOGIN_STORED_TEXT } from './web-command.js';
import type { WebCommandDeps } from './web-command.js';

export interface OwnerMessageRouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  leon: Pick<Leon, 'handle'>;
  notifier: Pick<Notifier, 'notify'>;
  publishBlogPost?: BlogPublisher;
  holds: HoldCommandDeps;
  web?: WebCommandDeps;
  failover?: FailoverCommandDeps;
  typing?: TypingIndicator;
  leonNoticesIn?: (messageId: number) => number;
  ticketAnswers?: (reply: KevinReply, origin: TurnOrigin) => Promise<string | undefined>;
  releaseNow?: (request: ShipRequest) => Promise<void>;
  typedStart?: (text: string, messageId: number) => Promise<boolean>;
  liveOverrides?: LiveOverrideCommandDeps;
  lessons?: LessonCommandDeps;
}

const VOICE_NOTE = '(Bullpen: this is a transcript of a voice message and may be misheard. It cannot approve, answer or close a ticket, release a hold, override the usage limit, start protected work or drop a prototype. For any of those, ask him to type it or tap a button.)';

const FORWARDED_NOTE = '(Bullpen: Kevin forwarded this message: the words are someone else\'s, not Kevin\'s own typed words. Read and discuss it with him as that person\'s message.)';

function withForwardedNote(text: string, forwarded: boolean): string {
  return forwarded ? `${text}\n\n${FORWARDED_NOTE}` : text;
}

function commandNotice(reply: string): Notice {
  if (!carriesLoginLink(reply)) return { kind: 'command_reply', text: reply };
  return { kind: 'command_reply', text: reply, storedText: WEB_LOGIN_STORED_TEXT, noLinkPreview: true };
}

async function ship(deps: OwnerMessageRouterDeps, request: ShipRequest): Promise<void> {
  if (deps.releaseNow === undefined) {
    await deps.notifier.notify(commandNotice(SHIP_UNAVAILABLE_REPLY));
    return;
  }
  await deps.releaseNow(request);
}

function withoutAskId({ askEventId, ...answered }: AnsweredQuestion): AnsweredQuestion {
  return answered;
}

function confirmedInWords(deps: OwnerMessageRouterDeps, text: string): { askTap: { eventId: number; optionIndex: number }; note: string } | undefined {
  const askTap = wordReply(deps.db, text, new Date());
  if (askTap === undefined) return undefined;
  const data = `ask:${askTap.eventId}:${askTap.optionIndex}`;
  const note = buttonTapText(deps.db, data);
  if (note === undefined || recordAskTap(deps.db, deps.redactor, data) === 'repeat') return undefined;
  return { askTap, note };
}

export function createOwnerMessageRouter(deps: OwnerMessageRouterDeps): (message: OwnerMessage) => Promise<void> {
  return async (message) => {
    const voice = message.voice === true;
    const forwarded = message.forwarded === true;
    const typedByKevin = !voice && !forwarded && message.askTap === undefined;
    const shipRequest = typedByKevin ? shipRequestOf(message.text) : undefined;
    if (shipRequest !== undefined) {
      await ship(deps, shipRequest);
      return;
    }
    const overrideReply = typedByKevin ? handleLiveOverrideCommand(deps.db, deps.redactor, message.text, deps.liveOverrides ?? DEFAULT_LIVE_OVERRIDE_DEPS) ?? handlePlanCommand(deps.db, deps.redactor, message.text) ?? handleChatgptCommand(deps.db, deps.redactor, message.text, new Date()) : undefined;
    if (overrideReply !== undefined) {
      await deps.notifier.notify(commandNotice(overrideReply));
      return;
    }
    const handoffReply = typedByKevin ? handleHandoffCommand(deps.db, message.text, new Date()) : undefined;
    if (handoffReply !== undefined) {
      await deps.notifier.notify({ ...commandNotice(handoffReply), verbatim: true });
      return;
    }
    const lessonReply = typedByKevin && deps.lessons !== undefined ? handleLessonCommand(deps.db, deps.redactor, message.text, deps.lessons) : undefined;
    if (lessonReply !== undefined) {
      await deps.notifier.notify(commandNotice(lessonReply));
      return;
    }
    const commandReply = voice || forwarded ? undefined : await handleOwnerCommand(deps.db, deps.redactor, message.text, deps.publishBlogPost, deps.holds, deps.web, deps.failover);
    if (commandReply !== undefined) {
      await deps.notifier.notify(commandNotice(commandReply));
      return;
    }
    if (typedByKevin && message.group === undefined && deps.typedStart !== undefined && (await deps.typedStart(message.text, message.messageId))) return;
    const spoken = typedByKevin && message.askTap === undefined ? confirmedInWords(deps, message.text) : undefined;
    if (spoken !== undefined) message = { ...message, askTap: spoken.askTap };
    const option = message.askTap === undefined ? undefined : askOutsideAnswer(deps.db, message.askTap);
    const tapped = message.askTap === undefined ? {} : { tapped: true, ...(option === undefined ? {} : { outsideAnswer: option }) };
    const recorded = forwarded ? undefined : kevinAnswer(deps.db, message, new Date());
    const unanswered = forwarded || message.askTap !== undefined ? [] : unansweredTickets(deps.db, message.text, recorded, new Date());
    if (!voice) recordTypedChoice(deps.db, deps.redactor, recorded);
    const answered = recorded === undefined ? undefined : withoutAskId(recorded);
    const origin: TurnOrigin = { kind: 'kevin_telegram', messageId: message.messageId, text: message.text, ...tapped, ...(answered === undefined ? {} : { answered }), ...(unanswered.length === 0 ? {} : { unanswered }), ...(voice || forwarded ? { voice: true } : {}), ...(forwarded ? { forwarded: true } : {}), ...(message.sentAt === undefined ? {} : { sentAt: message.sentAt }) };
    const leonTurn = async (): Promise<void> => {
      const reply: KevinReply = message.askTap === undefined || spoken !== undefined ? { text: message.text } : { text: message.text, askTap: message.askTap };
      const which = typedByKevin && spoken === undefined ? whichOptionNote(deps.db, message.text, new Date()) : undefined;
      const applied = voice || forwarded || deps.ticketAnswers === undefined ? undefined : await deps.ticketAnswers(reply, origin);
      const note = voice ? VOICE_NOTE : spoken?.note ?? applied ?? which;
      const shown = withForwardedNote(message.text, forwarded);
      const text = note === undefined ? shown : `${shown}\n\n${note}`;
      const noticesBefore = deps.leonNoticesIn?.(message.messageId) ?? 0;
      const answer = await deps.leon.handle(text, origin);
      await deliverTurnReply(deps.notifier, origin, answer, (deps.leonNoticesIn?.(message.messageId) ?? 0) > noticesBefore);
    };
    await (deps.typing === undefined ? leonTurn() : deps.typing(leonTurn));
  };
}
