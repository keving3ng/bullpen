/**
 * Leon's messages to Kevin, in the shapes he approved on 24 Dec 2026: a release approval of at most three short lines,
 * one question at a time with the recommendation first, and a daily brief of at most five lines with no bare ticket
 * numbers. Every line is flattened to one line and capped, so a long input cannot grow a message.
 */

export const MAX_RELEASE_LINES = 3;
export const MAX_BRIEF_LINES = 5;
const MAX_LINE_CHARS = 200;
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]+/g;

/** One line of plain text: line breaks become spaces, runs of spaces collapse, and the result is capped. */
export function oneLine(text: string): string {
  const flat = text.replace(LINE_BREAK, ' ').replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_LINE_CHARS ? flat : `${flat.slice(0, MAX_LINE_CHARS - 1)}…`;
}

export interface ReleaseApproval {
  /** What changes for Kevin, in plain words. */
  change: string;
  /** A rule that gets looser. Omitted when nothing does. */
  loosens?: string;
  /** The option Leon recommends, and why. */
  recommendation: string;
  /** Link to the full list. */
  fullList: string;
}

/** A release approval: "Bullpen update ready: ...", an optional "Loosens: ...", and the recommendation with the full list. */
export function releaseApproval(approval: ReleaseApproval): string {
  const lines = [`Bullpen update ready: ${oneLine(approval.change)}`];
  if (approval.loosens !== undefined && approval.loosens.trim() !== '') lines.push(`Loosens: ${oneLine(approval.loosens)}`);
  lines.push(`I recommend ${oneLine(approval.recommendation)} [Full list](${oneLine(approval.fullList)})`);
  return lines.slice(0, MAX_RELEASE_LINES).join('\n');
}

export interface SingleQuestion {
  question: string;
  /** The recommended option and the short reason, e.g. "waiting, because a stop can't be undone". */
  recommended: string;
}

/** One question: the question, then the recommendation first. The buttons are added by the caller. */
export function singleQuestion(input: SingleQuestion): string {
  return `${oneLine(input.question)}\nI recommend ${oneLine(input.recommended)}.`;
}

export interface DailyBrief {
  finished: string;
  problem?: string;
  waitingForYou: number;
  next?: string;
}

/** The daily brief: at most five lines, and no bare ticket numbers. Nothing worth saying gives no brief at all. */
export function dailyBrief(brief: DailyBrief): string | undefined {
  const lines = [`Yesterday: ${oneLine(brief.finished)}.`];
  if (brief.problem !== undefined && brief.problem.trim() !== '') lines.push(`Problem: ${oneLine(brief.problem)}`);
  if (brief.waitingForYou > 0) {
    const count = brief.waitingForYou === 1 ? '1 question' : `${brief.waitingForYou} questions`;
    lines.push(`Waiting for you: ${count}.${brief.next === undefined ? '' : ` It's next.`}`);
  }
  return lines.length === 1 && brief.waitingForYou === 0 ? undefined : lines.slice(0, MAX_BRIEF_LINES).join('\n');
}
