/**
 * Leon's messages to Kevin, in the short shapes asked for on 24 Dec 2026: a release approval of at most three short lines,
 * one question at a time with the recommendation first, and a daily brief of at most five lines with no bare ticket
 * numbers. Every line is flattened to one line and capped, so a long input cannot grow a message.
 */
import { flattenDirectiveText } from '../directive-notice.js';

export const MAX_RELEASE_LINES = 3;
export const MAX_BRIEF_LINES = 5;
const MAX_LINE_CHARS = 200;
/** A question is never cut short: this only bounds a runaway input, above every question schema's limit. */
const MAX_QUESTION_LINE_CHARS = 2000;
const MAX_REASON_CHARS = 160;

/** One line of plain text: line breaks and runs of spaces become one space, double quotes single ones, and it is capped. */
export function oneLine(text: string, max: number = MAX_LINE_CHARS): string {
  return flattenDirectiveText(text, max);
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
  /** The option Leon recommends. */
  option: string;
  /** One short line saying why. */
  reason: string;
}

/** One question: the question, then the recommendation first. The buttons are added by the caller. */
export function singleQuestion(input: SingleQuestion): string {
  return `${oneLine(input.question, MAX_QUESTION_LINE_CHARS)}\nI recommend ${oneLine(input.option)}. ${oneLine(input.reason, MAX_REASON_CHARS)}`;
}

export interface DailyBrief {
  finished: string;
  problem?: string;
  waitingForYou: number;
  /** What "it" is when something waits: questions that follow this message, else things listed in the details. */
  questionsFollow: boolean;
}

/** The daily brief: at most five lines, and no bare ticket numbers. */
export function dailyBrief(brief: DailyBrief): string {
  const lines = [`Yesterday: ${oneLine(brief.finished)}.`];
  if (brief.problem !== undefined && brief.problem.trim() !== '') lines.push(`Problem: ${oneLine(brief.problem)}`);
  if (brief.waitingForYou > 0) {
    const noun = brief.questionsFollow ? 'question' : 'thing';
    const count = `${brief.waitingForYou} ${noun}${brief.waitingForYou === 1 ? '' : 's'}`;
    lines.push(`Waiting for you: ${count}. ${brief.questionsFollow ? "It's next." : 'Ask for details to see the list.'}`);
  }
  return lines.slice(0, MAX_BRIEF_LINES).join('\n');
}
