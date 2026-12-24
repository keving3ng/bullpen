import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import type { AnsweredQuestion, TurnOrigin } from './turn-context.js';

/**
 * BULLPEN-422: what Kevin's own words let code do, read in code, never from Leon's paraphrase.
 * - A negation covers its contractions ("won't", "isn't", "can't", with or without the apostrophe), not only "not".
 * - A deferral ("after the release is live", "later", "once", "tomorrow") is not an instruction to act now.
 * - A protected ticket starts on Kevin's typed instruction only when the whole message says to start exactly that
 *   ticket ("start BULLPEN-62", "yes, start BULLPEN-62 now"); "start explaining BULLPEN-62" does not.
 * - A tap is decided from the option stored for its button (TurnOrigin.outsideAnswer), never from the tap's text,
 *   which is a code-written lead and a JSON fence: only "Start now" starts a protected ticket.
 * - A quote that releases a blocked ticket must itself be a yes ("accept it as is", "go ahead").
 */

const NEGATION = /\b(?:not|no|nope|never|cannot|nothing|nah|dont|wont|cant|isnt|arent|doesnt|didnt|shouldnt|wouldnt|couldnt|hold\s+off)\b|\b[a-z]+n['’]t\b/i;
const DEFERRAL = /\b(?:after|afterwards|later|once|when|whenever|until|till|tomorrow|tonight|before|wait|waiting|eventually|soon|next)\b/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const ID_TOKEN = '#ticket';

/** True when the text negates or defers anything: "won't", "isn't", "can't", "not", "after the release". */
export function negatesOrDefers(text: string): boolean {
  return NEGATION.test(text) || DEFERRAL.test(text);
}

function ticketIds(text: string): Set<string> {
  return new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()));
}

function plain(text: string): string {
  return text.toLowerCase().replace(/[\s"'“”‘’,]+/g, ' ').replace(/[.!\s]+$/, '').trim();
}

const LEAD = String.raw`(?:(?:yes|yep|yeah|ok|okay|sure) )?(?:please )?(?:go ahead and )?`;
const START_VERB = String.raw`(?:start|run|dispatch|begin|kick off|pick up|work on|go ahead with)(?: (?:on|work on))?`;
const NOW = String.raw`(?: (?:now|right now|immediately|today))?(?: please)?`;
/** BULLPEN-77's override words may follow, so "start BENCH-95 regardless of usage" still names a plain start. */
const USAGE = String.raw`(?: (?:anyway|regardless|despite|ignore|ignoring|override)(?: (?:of|the|usage|limits?|warnings?|weekly|daily|cap|pace))*)?`;
const START_INSTRUCTION = new RegExp(
  `^(?:${LEAD}${START_VERB} ${ID_TOKEN}${NOW}${USAGE}${NOW}|${ID_TOKEN}:? (?:start|run|go)(?: it)?${NOW}${USAGE})$`,
);

/** Kevin's typed message is an instruction to start exactly `ticket` now, with no other ticket, question, negation or deferral. */
export function isStartInstruction(text: string, ticket: string): boolean {
  if (text.includes('?') || negatesOrDefers(text)) return false;
  const ids = ticketIds(text);
  if (ids.size !== 1 || !ids.has(ticket.toUpperCase())) return false;
  return START_INSTRUCTION.test(plain(text.replace(TICKET_ID, ID_TOKEN)));
}

/**
 * BULLPEN-456: the answer this turn is limited to, or undefined when Kevin's message is not an answer. A tap with no
 * resolved question allows nothing.
 */
export function answeredOf(origin: TurnOrigin): AnsweredQuestion | undefined {
  if (origin.kind !== 'kevin_telegram') return undefined;
  const answered = origin.answered ?? (origin.tapped === true ? { tickets: [] } : undefined);
  if (answered === undefined) return undefined;
  const option = answered.option ?? origin.outsideAnswer;
  return option === undefined ? answered : { ...answered, option };
}

/** False when this turn answers a question that was not about `ticket`. */
export function answerNames(origin: TurnOrigin, ticket: string): boolean {
  const answered = answeredOf(origin);
  return answered === undefined || answered.tickets.includes(ticket.toUpperCase());
}

export type KevinAction = 'start' | 'queue' | 'release' | 'cancel';

const START_OPTION = /^(?:yes )?(?:start|run|dispatch)(?: (?:it|this))?(?: now)?$/;
const RELEASE_OPTION = /^(?:yes )?(?:release|lift|unblock)(?: (?:it|this|the hold))?(?: now)?$/;

function optionWords(option: string): string {
  return plain(option.replace(TICKET_ID, ' ')).replace(/:/g, '').trim();
}

const OPTION_ALLOWS: Record<KevinAction, (option: string, answered: AnsweredQuestion) => boolean> = {
  start: (option) => START_OPTION.test(optionWords(option)),
  queue: (option) => option === ADD_TO_QUEUE_OPTION || option === START_NOW_OPTION,
  release: (option) => option === START_NOW_OPTION || RELEASE_OPTION.test(optionWords(option)),
  cancel: (_option, answered) => answered.closes === 'cancelled',
};

/** BULLPEN-456: whether this turn's answer allows `action` on `ticket`. True when the message is not an answer. */
export function answerAllows(origin: TurnOrigin, action: KevinAction, ticket: string): boolean {
  const answered = answeredOf(origin);
  if (answered === undefined) return true;
  if (!answerNames(origin, ticket)) return false;
  if (answered.grant === true && action === 'start') return true;
  if (answered.unasked === true) return action === 'queue' || action === 'release';
  if (answered.option === undefined) return false;
  // An option that names tickets ("Release POUR-21") says nothing about any other.
  const named = ticketIds(answered.option);
  return (named.size === 0 || named.has(ticket.toUpperCase())) && OPTION_ALLOWS[action](answered.option, answered);
}

/** BULLPEN-456: a tap can start `ticket` only when its question was about that ticket and no other. */
export function tapStarts(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped !== true) return true;
  return answerNames(origin, ticket) && answeredOf(origin)?.tickets.length === 1;
}

const YES_WORDS = new Set(['yes', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'fine', 'approve', 'approved', 'lgtm', 'proceed', 'go', 'do', 'ship', 'accept', 'good', '👍']);
const OTHER_ANSWER_WORDS = new Set(['no', 'nope', 'nah', 'please', 'thanks', 'thank', 'you', 'i', 'it', 'this', 'that', 'is', 'as', 'its', 'thats', 'ahead', 'with', 'for', 'carry', 'on', 'looks', 'sounds', 'to', '👎']);

function answerWords(message: string): string[] {
  return message.replace(TICKET_ID, ' ').toLowerCase().replace(/['’]/g, '').match(/\p{L}+|👍|👎/gu) ?? [];
}

/** BULLPEN-456: the message is only a yes or a no, ticket ids aside. Deliberately broader than what grants anything. */
export function isBareAnswer(message: string): boolean {
  const words = answerWords(message);
  return words.length > 0 && words.every((word) => YES_WORDS.has(word) || OTHER_ANSWER_WORDS.has(word));
}

/** BULLPEN-456: a bare answer that goes ahead: it has a yes word, and no "no", deferral or question. */
export function isBareYes(message: string): boolean {
  if (message.includes('?') || negatesOrDefers(message) || message.includes('👎')) return false;
  return isBareAnswer(message) && answerWords(message).some((word) => YES_WORDS.has(word));
}

/** BULLPEN-456: the message plainly says to release or accept ("BENCH-1: accept it as is"). */
export function isReleaseWording(message: string): boolean {
  const ids = [...ticketIds(message)];
  return /\b(?:accept|release|unblock)\b/i.test(message) && ids.length === 1 && isReleaseYes(message, message, ids[0] ?? '');
}

/**
 * Kevin's own turn starts this protected ticket: his tap on "Start now" (the stored option, never the tap's text), or
 * his typed instruction naming exactly this ticket. Voice, forwards, other taps and other turns never do.
 */
export function kevinStartsProtected(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.voice === true) return false;
  if (origin.tapped === true) return tapStarts(origin, ticket) && origin.outsideAnswer === START_NOW_OPTION;
  return isStartInstruction(origin.text, ticket);
}

const RELEASE_YES = new RegExp(
  '^(?:(?:yes|yep|yeah|ok|okay|sure|fine) )?(?:please )?(?:' +
    [
      'accept (?:it|this|that)(?: as (?:it )?is)?',
      'approved?(?: (?:it|this|that))?',
      '(?:release|unblock) (?:it|this|that)',
      'move (?:it|this|that) (?:back )?to ready',
      'go ahead(?: with (?:it|this|that))?',
      'go for it',
      'do it',
      'proceed',
      'carry on',
      'ship it',
      'lgtm',
      '(?:looks|sounds) good',
      'good to go',
      '(?:it ?s|that ?s|this is|its) (?:fine|ok|okay)(?: as (?:it )?is)?',
      'fine(?: as (?:it )?is)?',
      'yes|yep|yeah|ok|okay|sure',
    ].join('|') +
    ')(?: please)?$',
);

/**
 * The quote releases `ticket`: the quote is a yes, and so is Kevin's whole message, which names this ticket and no
 * other. A yes found inside a longer message ("yesterday", "look at it") or about another ticket releases nothing.
 */
export function isReleaseYes(quote: string, message: string, ticket: string): boolean {
  if (message.includes('?') || negatesOrDefers(message)) return false;
  const ids = ticketIds(message);
  if (ids.size !== 1 || !ids.has(ticket.toUpperCase())) return false;
  return [quote, message].every((words) => RELEASE_YES.test(plain(words.replace(TICKET_ID, ' ')).replace(/^: ?| ?:$/g, '')));
}
