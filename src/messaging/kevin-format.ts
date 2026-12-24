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
const MAX_WHY_CHARS = 300;

/** One line of plain text: line breaks and runs of spaces become one space, double quotes single ones, and it is capped. */
export function oneLine(text: string, max: number = MAX_LINE_CHARS): string {
  return flattenDirectiveText(text, max);
}

export interface ReleaseApproval {
  /** What changes for Kevin, in plain words. */
  change: string;
  /** True when `change` is a ticket title, someone else's words: it is shown labelled, inside quotes it cannot close. */
  changeIsTitle?: boolean;
  /** Why Kevin is asked, or the reviewer's concern. Omitted when none was recorded. */
  why?: string;
  /** The option Leon recommends, and why. Absent: no verified review result backs one, and the message says so. */
  recommendation?: string;
  /** Link to the full list, which is also where Kevin approves. */
  fullList: string;
  /** The name of the place behind the link, e.g. "@KegStampBot". */
  approveIn: string;
}

export const NO_VERIFIED_REVIEW = 'No verified review result is attached.';

/** A release approval: "Bullpen update ready: ...", why Kevin is asked, and the recommendation with the full list. */
export function releaseApproval(approval: ReleaseApproval): string {
  // oneLine turns every double quote into a single one, so the title cannot close the quotes added here.
  const change = approval.changeIsTitle === true ? `the ticket titled “${oneLine(approval.change)}”` : oneLine(approval.change);
  const lines = [`Bullpen update ready: ${change}`];
  if (approval.why !== undefined && approval.why.trim() !== '') lines.push(`Why it needs you: ${oneLine(approval.why, MAX_WHY_CHARS)}`);
  const advice = approval.recommendation === undefined ? NO_VERIFIED_REVIEW : `I recommend ${oneLine(approval.recommendation)}`;
  lines.push(`${advice} Full list and approve in ${oneLine(approval.approveIn)}: ${oneLine(approval.fullList)}`);
  return lines.slice(0, MAX_RELEASE_LINES).join('\n');
}

const NAMED_UNTRUSTED = 5;

/** The warning comes first and carries the count, so a long list of ids can never cut it off or hide how many there are. */
export function untrustedRecommendation(ids: readonly string[], where: string): string {
  const named = ids.slice(0, NAMED_UNTRUSTED).join(', ');
  const rest = ids.length > NAMED_UNTRUSTED ? ` and ${ids.length - NAMED_UNTRUSTED} more` : '';
  const count = `${ids.length} ticket${ids.length === 1 ? '' : 's'}`;
  return `checking ${count} not filed by a trusted creator in ${where} first: ${named}${rest}.`;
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
  /** The first thing only Kevin can do that is not a question, in plain words. */
  firstAction?: string;
  /** How many more such things there are. */
  otherActions: number;
  questions: number;
  /** True when the questions are sent right after this message. */
  questionsFollow: boolean;
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** "Waiting for you: a new token for X, and 1 question. It's next." */
function waitingLine(brief: DailyBrief): string | undefined {
  const questions = brief.questions > 0 ? counted(brief.questions, 'question') : undefined;
  const more = brief.otherActions > 0 ? counted(brief.otherActions, 'other thing') : undefined;
  const parts = [brief.firstAction === undefined ? undefined : oneLine(brief.firstAction), more, questions].filter((part) => part !== undefined);
  const last = parts.pop();
  if (last === undefined) return undefined;
  const listed = parts.length === 0 ? last : `${parts.join(', ')}, and ${last}`;
  const next = brief.questionsFollow && brief.firstAction === undefined ? (brief.questions === 1 ? " It's next." : ' The first is next.') : '';
  return `Waiting for you: ${listed}.${next}`;
}

/** The daily brief: at most five lines, and no bare ticket numbers. */
export function dailyBrief(brief: DailyBrief): string {
  const lines = [`Yesterday: ${oneLine(brief.finished)}.`];
  if (brief.problem !== undefined && brief.problem.trim() !== '') lines.push(`Problem: ${oneLine(brief.problem)}`);
  const waiting = waitingLine(brief);
  if (waiting !== undefined) lines.push(waiting);
  return lines.slice(0, MAX_BRIEF_LINES).join('\n');
}
