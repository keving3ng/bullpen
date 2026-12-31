import { ADD_TO_QUEUE_OPTION, START_NOW_OPTION } from '../outside-answers.js';
import type { AnsweredQuestion, OrderedAction, TurnOrigin } from './turn-context.js';
import { carriesRefusalSignal } from './refusal-signal.js';
import { ASKING_OPENERS, carriesStartOrder, parsesAsStartOrder, THANKS } from './start-order.js';
import type { WordAction } from './word-reply.js';

const NEGATION = /\b(?:not|no|nope|never|cannot|nothing|nah|dont|wont|cant|isnt|arent|doesnt|didnt|shouldnt|wouldnt|couldnt|hold\s+off)\b|\b[a-z]+n['’]t\b/i;
const DEFERRAL = /\b(?:after|afterwards|later|once|when|whenever|until|till|tomorrow|tonight|before|wait|waiting|eventually|soon|next)\b/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const ID_TOKEN = '#ticket';
const OPENS_AS_QUOTE = /^\s*["'“”‘’«>`]/;

export function negatesOrDefers(text: string): boolean {
  return NEGATION.test(text) || DEFERRAL.test(text);
}

const CANNOT = /\b(?:do not|don['’]?t|cannot|can['’]?t|will not|won['’]?t)\b/i;
const NOT_HOLDING_ORDER = /\b(?:do not|don['’]?t|cannot|can['’]?t|will not|won['’]?t)\b(?:\s+\w+)?\s+(?:hold|pause|park|wait)\b/i;

const SPENT = /\bno (?:longer|more)\b/gi;

function speaksAgainst(text: string): boolean {
  return NEGATION.test(text.replace(SPENT, ' '));
}

export function saysCannot(text: string): boolean {
  return CANNOT.test(text);
}

export function asksOrQuotes(text: string): boolean {
  return OPENS_AS_QUOTE.test(text) || text.includes('?');
}

export function ticketIds(text: string): Set<string> {
  return new Set((text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()));
}

function plain(text: string): string {
  return text.toLowerCase().replace(/[\s"'“”‘’,]+/g, ' ').replace(/[.!\s]+$/, '').trim();
}

export function idsAsTokens(text: string): string {
  return plain(text.replace(TICKET_ID, ID_TOKEN));
}

const LEAD = String.raw`(?:(?:yes|yep|yeah|ok|okay|sure) )?(?:please )?(?:go ahead and )?`;
const PLAIN_START_VERB = String.raw`start|run|dispatch|begin|kick off|pick up|work on`;
const START_VERB = String.raw`(?:${PLAIN_START_VERB}|go ahead with)(?: (?:on|work on))?`;
const NOW = String.raw`(?: (?:now|right now|immediately|today))?(?: please)?`;
const USAGE = String.raw`(?: (?:anyway|regardless|despite|ignore|ignoring|override)(?: (?:of|the|usage|limits?|warnings?|weekly|daily|cap|pace))*)?`;
const oneOf = (list: string): string => `(?:${list.replaceAll(', ', '|')})`;
const POLITE_LEAD = String.raw`(?:(?:yes|yep|yeah|ok|okay|sure) )?(?:${oneOf(ASKING_OPENERS)} )?(?:please )?(?:go ahead and )?`;
const SIGN_OFF = new RegExp(String.raw`(?:(?:[.!\s]+${oneOf(THANKS)}|[.!\s]*👍[\u{1F3FB}-\u{1F3FF}\uFE0F]*))+[.!\s]*$`, 'u');
const START_INSTRUCTION = new RegExp(
  `^(?:${POLITE_LEAD}${START_VERB} ${ID_TOKEN}${NOW}${USAGE}${NOW}|${ID_TOKEN}:? (?:start|run|go)(?: it)?${NOW}${USAGE})$`,
);

const ORDERS: ReadonlyArray<readonly [OrderedAction, readonly string[]]> = [
  ['start', [String.raw`(?:${PLAIN_START_VERB})(?: (?:on|work on))? ${ID_TOKEN}`]],
  ['queue', [`queue ${ID_TOKEN}`, `add ${ID_TOKEN} to (?:the )?queue`]],
  ['release', [`(?:release|unblock) ${ID_TOKEN}`, `(?:release|lift) (?:the )?hold on ${ID_TOKEN}`]],
];
const ID_LIST = new RegExp(`${ID_TOKEN}(?: (?:and |& )?${ID_TOKEN})+`, 'g');
const TRAILING_START = new RegExp(`^${ID_TOKEN}:? (?:start|run)(?: it)?${NOW}${USAGE}$`);

const RELEASE_ORDER = new RegExp(`^${LEAD}(?:release|unblock) ${ID_TOKEN}${NOW}$`);

export function withHyphens(text: string, prefixes: readonly string[]): string {
  return prefixes.reduce((words, prefix) => words.replace(new RegExp(String.raw`(?<![A-Za-z0-9-])${prefix}[ -]?(?=\d+(?![A-Za-z0-9-]))`, 'gi'), `${prefix}-`), text);
}

export function isStartInstruction(said: string, ticket: string, prefixes: readonly string[] = []): boolean {
  const text = withHyphens(said, prefixes);
  if (asksOrQuotes(text) || negatesOrDefers(text)) return false;
  const ids = ticketIds(text);
  if (ids.size !== 1 || !ids.has(ticket.toUpperCase())) return false;
  const words = plain(text.replace(TICKET_ID, ID_TOKEN).replace(/\blet['’]s\b/gi, 'lets'));
  return START_INSTRUCTION.test(words.replace(SIGN_OFF, ''));
}

const NEXT_ITEM = /\bnext\s+(?:one|ticket|job|few)\b/gi;

export function asksForStart(said: string, ticket: string): boolean {
  if (asksOrQuotes(said) || carriesRefusalSignal(said) || negatesOrDefers(said.replace(NEXT_ITEM, ' '))) return false;
  return parsesAsStartOrder(said, ticket);
}

function typedMeansStart(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram') return false;
  const id = ticket.toUpperCase();
  return asksForStart(withHyphens(origin.text, [id.replace(/-\d+$/, '')]), id);
}

export function startCarriesRefusal(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || answeredOf(origin)?.option !== undefined) return false;
  const id = ticket.toUpperCase();
  const said = withHyphens(origin.text, [id.replace(/-\d+$/, '')]);
  const named = ticketIds(said);
  if (named.size > 0 && !named.has(id)) return false;
  return carriesStartOrder(said, id) && carriesRefusalSignal(said);
}

export function explicitOrder(said: string, ticket: string): OrderedAction | undefined {
  if (OPENS_AS_QUOTE.test(said) || said.includes('?') || negatesOrDefers(said)) return undefined;
  if (!ticketIds(said).has(ticket.toUpperCase())) return undefined;
  const words = idsAsTokens(said).replace(ID_LIST, ID_TOKEN);
  if (TRAILING_START.test(words)) return 'start';
  return ORDERS.find(([, forms]) => new RegExp(`^${LEAD}(?:${forms.join('|')})${NOW}${USAGE}${NOW}$`).test(words))?.[0];
}

export function isReleaseOrder(quote: string, message: string, ticket: string): boolean {
  return explicitOrder(message, ticket) === 'release' && [quote, message].every((words) => RELEASE_ORDER.test(plain(words.replace(TICKET_ID, ID_TOKEN))));
}

const CLOSE_WORDS: Record<'done' | 'cancelled', string> = {
  cancelled: String.raw`(?:cancel|drop|close) ${ID_TOKEN}`,
  done: String.raw`(?:(?:complete|close) ${ID_TOKEN}(?: as done)?|mark ${ID_TOKEN} (?:as )?done)`,
};

function isCloseInstruction(said: string, status: 'done' | 'cancelled', ticket: string): boolean {
  if (asksOrQuotes(said) || negatesOrDefers(said)) return false;
  const ids = ticketIds(said);
  if (ids.size !== 1 || !ids.has(ticket.toUpperCase())) return false;
  return new RegExp(`^${LEAD}${CLOSE_WORDS[status]}${NOW}$`).test(plain(said.replace(TICKET_ID, ID_TOKEN)));
}

export function kevinCloses(origin: TurnOrigin, status: 'done' | 'cancelled', ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.voice === true) return false;
  if (origin.tapped === true) return answerAllows(origin, status === 'done' ? 'complete' : 'cancel', ticket);
  return isCloseInstruction(origin.text, status, ticket);
}

export function answeredOf(origin: TurnOrigin): AnsweredQuestion | undefined {
  if (origin.kind !== 'kevin_telegram') return undefined;
  const answered = origin.answered ?? (origin.tapped === true ? { tickets: [] } : undefined);
  if (answered === undefined) return undefined;
  const option = answered.option ?? origin.outsideAnswer;
  return option === undefined ? answered : { ...answered, option };
}

export function answerNames(origin: TurnOrigin, ticket: string): boolean {
  const answered = answeredOf(origin);
  return answered === undefined || answered.tickets.includes(ticket.toUpperCase());
}

export type KevinAction = 'start' | 'queue' | 'release' | 'cancel' | 'complete';

function isClear(origin: TurnOrigin, refuses: (text: string) => boolean): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.answered?.old === true || origin.answered?.word !== undefined) return false;
  if (origin.tapped === true) return origin.answered?.declined !== true && origin.answered?.no !== true;
  return origin.voice !== true && origin.forwarded !== true && !asksOrQuotes(origin.text) && !refuses(origin.text);
}

export function isClearWord(origin: TurnOrigin): boolean {
  return isClear(origin, saysCannot);
}

export function isClearHold(origin: TurnOrigin): boolean {
  return isClear(origin, (text) => NOT_HOLDING_ORDER.test(text));
}

const CLOSE_VERB = /\b(?:cancel|drop|close|complete|done|finish(?:ed)?|delete|remove|kill|scrap|bin)\b/i;

const CLOSE_ASKED = /\b(?:cancel(?:l?ed)?|drop(?:ped)?|closed?|completed?|done|finish(?:ed)?|deleted?|removed?|kill|scrap(?:ped)?|bin(?:ned)?)\b/i;
const CONDITION = /\b(?:once|when|after|until|till)\b[^,;:.!\n]*?\b(?:done|finished|completed?|closed|cancell?ed)\b/gi;
const JOINED_IDS = /(\b[A-Z][A-Z0-9]*-\d+)\s*(?:and|&)\s*(?=[A-Z][A-Z0-9]*-\d+\b)/gi;
const CLAUSE_END = /[,;:.!\n]+|\b(?:and|but|then)\b/i;

function asksToClose(text: string, ticket: string): boolean {
  let isAboutTicket = false;
  let saysClose = false;
  for (const clause of text.replace(CONDITION, ' ').replace(JOINED_IDS, '$1 ').split(CLAUSE_END)) {
    const named = ticketIds(clause);
    if (named.size > 0) isAboutTicket = named.has(ticket);
    if (/[a-z]/i.test(clause.replace(TICKET_ID, ' '))) saysClose = CLOSE_ASKED.test(clause);
    if (isAboutTicket && saysClose) return true;
  }
  return false;
}

export function mayBeClose(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true || !isClearWord(origin) || speaksAgainst(origin.text)) return false;
  return ticketIds(origin.text).size > 0 ? asksToClose(origin.text, ticket.toUpperCase()) : CLOSE_VERB.test(origin.text);
}

export function speaksAgainstClose(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true) return false;
  const named = ticketIds(origin.text);
  const namesIt = named.has(ticket.toUpperCase());
  if (speaksAgainst(origin.text)) return namesIt || named.size === 0 || CLOSE_VERB.test(origin.text);
  return asksOrQuotes(origin.text) && (namesIt || CLOSE_VERB.test(origin.text));
}

const WORD_GRANTS: Partial<Record<WordAction, KevinAction>> = {
  release_hold: 'release', close_done: 'complete', close_cancelled: 'cancel',
};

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
  complete: (_option, answered) => answered.closes === 'done',
};

const NEEDS_AN_ANSWER: ReadonlySet<KevinAction> = new Set(['start', 'queue', 'release']);

export function leftUnanswered(origin: TurnOrigin, action: KevinAction, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram') return false;
  if (origin.forwarded === true) return true;
  const open = origin.unanswered?.find((each) => each.ticket === ticket.toUpperCase());
  return open !== undefined && open.ordered !== action;
}

export function answerAllows(origin: TurnOrigin, action: KevinAction, ticket: string): boolean {
  if (NEEDS_AN_ANSWER.has(action) && leftUnanswered(origin, action, ticket)) return false;
  if (action !== 'start' && isUnaskedCasualYes(origin, action, ticket)) return false;
  const answered = answeredOf(origin);
  if (answered === undefined) return action !== 'start' || typedMeansStart(origin, ticket);
  if (answered.old === true || (answered.word !== undefined && WORD_GRANTS[answered.word.action] !== action)) return false;
  if (answered.word !== undefined) return answerNames(origin, ticket);
  if (!answerNames(origin, ticket)) return false;
  if (answered.grant === true && action === 'start') return true;
  if (answered.unasked === true) return action === 'queue' || action === 'release';
  if (answered.option === undefined) return false;
  const named = ticketIds(answered.option);
  return (named.size === 0 || named.has(ticket.toUpperCase())) && OPTION_ALLOWS[action](answered.option, answered);
}

export function tapStarts(origin: TurnOrigin, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped !== true) return true;
  return answerNames(origin, ticket) && answeredOf(origin)?.tickets.length === 1;
}

const YES_WORDS = new Set(['yes', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'fine', 'approve', 'approved', 'lgtm', 'proceed', 'go', 'do', 'ship', 'accept', 'good', '👍']);
const OTHER_ANSWER_WORDS = new Set(['no', 'nope', 'nah', 'please', 'thanks', 'thank', 'you', 'i', 'it', 'this', 'that', 'is', 'as', 'its', 'thats', 'ahead', 'with', 'for', 'carry', 'on', 'looks', 'sounds', 'to', '👎']);
const ASKING_YES_WORDS = new Set([...YES_WORDS, 'ya', '👌']);
const ASKING_OTHER_WORDS = new Set([...OTHER_ANSWER_WORDS, 'sir', 'then', 'lets']);

function answerWords(message: string, pattern = /\p{L}+|👍|👎/gu): string[] {
  return message.replace(TICKET_ID, ' ').toLowerCase().replace(/['’]/g, '').match(pattern) ?? [];
}

export function isBareAnswer(message: string): boolean {
  const words = answerWords(message);
  return words.length > 0 && words.every((word) => YES_WORDS.has(word) || OTHER_ANSWER_WORDS.has(word));
}

export function isBareYes(message: string): boolean {
  if (message.includes('?') || negatesOrDefers(message) || message.includes('👎')) return false;
  return isBareAnswer(message) && answerWords(message).some((word) => YES_WORDS.has(word));
}

export function isReleaseWording(message: string): boolean {
  const ids = [...ticketIds(message)];
  return /\b(?:accept|release|unblock)\b/i.test(message) && ids.length === 1 && isReleaseYes(message, message, ids[0] ?? '');
}

export function kevinStartsProtected(origin: TurnOrigin, ticket: string, prefixes: readonly string[]): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.voice === true) return false;
  if (origin.tapped === true) return tapStarts(origin, ticket) && origin.outsideAnswer === START_NOW_OPTION && origin.answered?.offer?.ticket === ticket.toUpperCase();
  return isStartInstruction(origin.text, ticket, prefixes);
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

function isReleasePhrase(words: string): boolean {
  return RELEASE_YES.test(plain(words.replace(TICKET_ID, ' ')).replace(/^: ?| ?:$/g, ''));
}

const YES_PATTERN = /\p{L}+|👍|👌|👎/gu;

function isCasualYes(message: string): boolean {
  const words = answerWords(message, YES_PATTERN);
  return words.every((word) => ASKING_YES_WORDS.has(word) || ASKING_OTHER_WORDS.has(word)) && words.some((word) => ASKING_YES_WORDS.has(word));
}

const UNASKED_YES_WORDS = new Set([...ASKING_YES_WORDS, 'yea', 'k', 'kk', 'alright', 'absolutely', 'definitely', 'cool', 'great', 'perfect', 'nice']);
const UNASKED_OTHER_WORDS = new Set([...ASKING_OTHER_WORDS, 'and', 'now', 'both', 'too', 'thing', 'of', 'course', 'just']);
const ACCEPTS = /\b(?:accept|approved?)\b/i;

function isUnaskedCasualYes(origin: TurnOrigin, action: Exclude<KevinAction, 'start'>, ticket: string): boolean {
  if (origin.kind !== 'kevin_telegram' || origin.tapped === true) return false;
  if (origin.answered !== undefined && origin.answered.unasked !== true) return false;
  const id = ticket.toUpperCase();
  const prefixes = [id.replace(/-\d+$/, '')];
  const said = withHyphens(origin.text, prefixes);
  if (!ticketIds(said).has(id)) return false;
  const orders = (action === 'queue' || action === 'release') && (ACCEPTS.test(said) || isStartInstruction(said, id, prefixes));
  const words = answerWords(said, YES_PATTERN);
  return !orders && words.some((word) => UNASKED_YES_WORDS.has(word)) && words.every((word) => UNASKED_YES_WORDS.has(word) || UNASKED_OTHER_WORDS.has(word));
}

export function isGoAhead(message: string): boolean {
  if (message.includes('?') || negatesOrDefers(message) || message.includes('👎')) return false;
  return isCasualYes(message) || isReleasePhrase(message);
}

export function isReleaseYes(quote: string, message: string, ticket: string): boolean {
  if (message.includes('?') || negatesOrDefers(message)) return false;
  const ids = ticketIds(message);
  if (ids.size !== 1 || !ids.has(ticket.toUpperCase())) return false;
  return [quote, message].every(isReleasePhrase);
}
