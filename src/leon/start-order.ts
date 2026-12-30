const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const THIS_TICKET = "#this";
const OTHER_TICKET = "#other";
const COUNT = /^\d+$/;
const PRAISE_EMOJI = /(?:👍|👌|🙏|🚀|✅|🙂|😊|🎉|💪)[\u{1F3FB}-\u{1F3FF}\uFE0F]*/gu;
const SEPARATORS = /[\s.,;:!?()[\]{}"“”`*_~&+@/\-–—…]+/u;
const ANYTHING_BUT_PLAIN_LETTERS = /[^a-z0-9#]+/;

export const ASKING_OPENERS = "can you, could you, lets";
export const THANKS = "thanks, thank you";

function phrases(list: string): ReadonlyArray<readonly string[]> {
	return list
		.split(",")
		.map((phrase) => phrase.trim().split(" "))
		.sort((a, b) => b.length - a.length);
}

const LEADING_GO_AHEAD = phrases("go ahead and, and go ahead and");
const JOINERS = phrases("and, then, and then, also");
const OPENERS = phrases(
	`first, asap, yes, yep, yeah, ok, okay, sure, great, good, nice, cool, perfect, alright, so, hey, leon, ${THANKS}, looks good, sounds good, lgtm, approved, ship it, please, pls, now, just, ${ASKING_OPENERS}, i want you to, i need you to, id like you to, i would like you to`,
);
const CLOSERS = phrases(
	`first, asap, please, pls, now, right now, today, immediately, again, too, as well, for me, ${THANKS}`,
);
const VERBS = phrases(
	"start, start work, start on, start work on, start working on, run, rerun, re run, dispatch, begin, begin work on, retry, resume, launch, kick off, pick up, work on, go ahead with, go ahead, go for it",
);
const VERBS_NEEDING_AN_OBJECT = phrases("do");
const VERBS_AFTER_A_TICKET = phrases("go");
const SPLIT_VERBS = phrases("get, kick, pick");
const SPLIT_VERB_ENDS = phrases("going, started, off, up");
const OVERRIDES = phrases(
	"anyway, regardless, despite, ignore, ignoring, override",
);
const OVERRIDDEN = new Set([
	"of",
	"the",
	"usage",
	"limit",
	"limits",
	"warning",
	"warnings",
	"weekly",
	"daily",
	"cap",
	"pace",
]);
const PRONOUNS = phrases(
	"it, this, that, this ticket, that ticket, them, them all, all of them",
);
const REFERRED_BACK = phrases("those, these, all those, all these");
const UNNAMED_WORK = phrases(
	"the next one, the next ticket, the next few, the next job, next one, the ready ones, the ready tickets, the first one, the first ticket",
);
const BEFORE_IDS = phrases("both, the ticket, ticket");

type Target = "ticket" | "implied" | "other";

interface Step {
	end: number;
	kind: "filler" | "topic" | "order";
	target?: Target;
}

interface Seen {
	ordered: boolean;
	topic: boolean;
	afterTopic: boolean;
}

function endOf(
	words: readonly string[],
	at: number,
	list: ReadonlyArray<readonly string[]>,
): number | undefined {
	const match = list.find((phrase) =>
		phrase.every((word, offset) => words[at + offset] === word),
	);
	return match === undefined ? undefined : at + match.length;
}

function isId(word: string | undefined): boolean {
	return word === THIS_TICKET || word === OTHER_TICKET;
}

function idList(words: readonly string[], start: number): Step | undefined {
	let at = endOf(words, start, BEFORE_IDS) ?? start;
	if (!isId(words[at])) return undefined;
	let target: Target = "other";
	while (isId(words[at])) {
		if (words[at] === THIS_TICKET) target = "ticket";
		const next = endOf(words, at + 1, JOINERS);
		at = next !== undefined && isId(words[next]) ? next : at + 1;
	}
	return { end: at, kind: "order", target };
}

function referredBack(
	words: readonly string[],
	start: number,
): number | undefined {
	const at = endOf(words, start, REFERRED_BACK);
	if (at === undefined) return undefined;
	const counted = COUNT.test(words[at] ?? "") ? at + 1 : at;
	return words[counted] === "tickets" ? counted + 1 : counted;
}

function namedThing(words: readonly string[], at: number): Step | undefined {
  const isLastTwoWords = words[at] === 'the' && at + 2 === words.length && !isId(words[at + 1]);
  return isLastTwoWords ? { end: words.length, kind: 'order', target: 'other' } : undefined;
}

function objectAt(words: readonly string[], at: number): Step | undefined {
	const listed = idList(words, at);
	if (listed !== undefined) return listed;
	const unnamed = endOf(words, at, UNNAMED_WORK);
	if (unnamed !== undefined)
		return { end: unnamed, kind: "order", target: "other" };
	const pointed = referredBack(words, at) ?? endOf(words, at, PRONOUNS);
	return pointed === undefined
		? namedThing(words, at)
		: { end: pointed, kind: "order", target: "implied" };
}

function splitOrder(words: readonly string[], at: number): Step | undefined {
	const verbEnd = endOf(words, at, SPLIT_VERBS);
	const object = verbEnd === undefined ? undefined : objectAt(words, verbEnd);
	const end =
		object === undefined
			? undefined
			: endOf(words, object.end, SPLIT_VERB_ENDS);
	return object === undefined || end === undefined
		? undefined
		: { ...object, end };
}

function plainOrder(
	words: readonly string[],
	at: number,
	seen: Seen,
): Step | undefined {
	const verbEnd =
		endOf(words, at, VERBS) ??
		(seen.afterTopic ? endOf(words, at, VERBS_AFTER_A_TICKET) : undefined);
	if (verbEnd !== undefined)
		return (
			objectAt(words, verbEnd) ?? {
				end: verbEnd,
				kind: "order",
				target: "implied",
			}
		);
	const needing = endOf(words, at, VERBS_NEEDING_AN_OBJECT);
	return needing === undefined ? undefined : objectAt(words, needing);
}

function overrideAt(
	words: readonly string[],
	at: number,
	seen: Seen,
): Step | undefined {
	let end = endOf(words, at, OVERRIDES);
	if (end === undefined) return undefined;
	while (OVERRIDDEN.has(words[end] ?? "")) end += 1;
	return seen.afterTopic
		? { end, kind: "order", target: "implied" }
		: { end, kind: "filler" };
}

function fillerAt(
	words: readonly string[],
	at: number,
	seen: Seen,
): Step | undefined {
	const end =
		endOf(words, at, JOINERS) ??
		endOf(words, at, seen.ordered ? CLOSERS : OPENERS);
	if (end !== undefined) return { end, kind: "filler" };
	return !seen.ordered && isId(words[at])
		? { end: at + 1, kind: "topic" }
		: undefined;
}

function stepAt(
	words: readonly string[],
	at: number,
	seen: Seen,
): Step | undefined {
	const goAhead = endOf(words, at, LEADING_GO_AHEAD);
	if (goAhead !== undefined) return { end: goAhead, kind: "filler" };
	return (
		splitOrder(words, at) ??
		plainOrder(words, at, seen) ??
		overrideAt(words, at, seen) ??
		fillerAt(words, at, seen)
	);
}

function wordsOf(text: string, ticket: string, separators: RegExp): string[] {
	const marked = text.replace(
		TICKET_ID,
		(id) => ` ${id.toUpperCase() === ticket ? THIS_TICKET : OTHER_TICKET} `,
	);
	return marked
		.toLowerCase()
		.replace(/['’‘]/g, "")
		.replace(PRAISE_EMOJI, " ")
		.split(separators)
		.filter((word) => word !== "");
}

export function parsesAsStartOrder(text: string, ticket: string): boolean {
	const words = wordsOf(text, ticket.toUpperCase(), SEPARATORS);
	const named = new Set(
		(text.match(TICKET_ID) ?? []).map((id) => id.toUpperCase()),
	);
	const seen: Seen = { ordered: false, topic: false, afterTopic: false };
	let aimed = false;
	for (let at = 0; at < words.length; ) {
		const step = stepAt(words, at, seen);
		if (step === undefined) return false;
		seen.ordered ||= step.kind === "order";
		seen.topic ||= step.kind === "topic" && words[at] === THIS_TICKET;
		seen.afterTopic = step.kind === "topic";
		aimed ||=
			step.target === "ticket" ||
			(step.target === "implied" && seen.topic && named.size === 1);
		at = step.end;
	}
	return named.size === 0 ? seen.ordered : aimed;
}

export function carriesStartOrder(text: string, ticket: string): boolean {
	const words = wordsOf(text, ticket.toUpperCase(), ANYTHING_BUT_PLAIN_LETTERS);
	return words.some((_word, at) => {
		const seen = { ordered: false, topic: false, afterTopic: isId(words[at - 1]) };
		return (splitOrder(words, at) ?? plainOrder(words, at, seen)) !== undefined;
	});
}
