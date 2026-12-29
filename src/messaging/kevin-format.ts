import { flattenDirectiveText } from '../directive-notice.js';

export const MAX_RELEASE_LINES = 3;
export const MAX_BRIEF_LINES = 10;
const MAX_LINE_CHARS = 200;
const MAX_QUESTION_LINE_CHARS = 2000;
const MAX_REASON_CHARS = 160;
const MAX_WHY_CHARS = 300;
const NEVER_CUT = Number.POSITIVE_INFINITY;

export function oneLine(text: string, max: number = MAX_LINE_CHARS): string {
  return flattenDirectiveText(text, max);
}

export interface ReleaseApproval {
  change: string;
  changeIsTitle?: boolean;
  why?: string;
  recommendation?: string;
  fullList: string;
  approveIn: string;
}

export const NO_VERIFIED_REVIEW = 'No verified review result is attached.';

export function releaseApproval(approval: ReleaseApproval): string {
  const change = approval.changeIsTitle === true ? `the ticket titled “${oneLine(approval.change)}”` : oneLine(approval.change);
  const lines = [`Bullpen update ready: ${change}`];
  if (approval.why !== undefined && approval.why.trim() !== '') lines.push(`Why it needs you, from the AI release review: ${oneLine(approval.why, MAX_WHY_CHARS)}`);
  const advice = approval.recommendation === undefined ? NO_VERIFIED_REVIEW : `I recommend ${oneLine(approval.recommendation)}`;
  lines.push(`${advice} Full list and approve in ${oneLine(approval.approveIn)}: ${oneLine(approval.fullList)}`);
  return lines.slice(0, MAX_RELEASE_LINES).join('\n');
}

const NAMED_UNTRUSTED = 5;

export function untrustedRecommendation(ids: readonly string[], where: string, reviewWarning?: string): string {
  const named = ids.slice(0, NAMED_UNTRUSTED).join(', ');
  const rest = ids.length > NAMED_UNTRUSTED ? ` and ${ids.length - NAMED_UNTRUSTED} more` : '';
  const count = `${ids.length} ticket${ids.length === 1 ? '' : 's'}`;
  const warning = reviewWarning === undefined ? '' : ` (${reviewWarning})`;
  return `checking ${count} not filed by a trusted creator in ${where} first${warning}: ${named}${rest}.`;
}

export interface SingleQuestion {
  question: string;
  option: string;
  reason: string;
}

export function singleQuestion(input: SingleQuestion): string {
  return `${oneLine(input.question, MAX_QUESTION_LINE_CHARS)}\nI recommend ${oneLine(input.option)}. ${oneLine(input.reason, MAX_REASON_CHARS)}`;
}

export interface DailyBrief {
  finished: string;
  problem?: string;
  published?: string;
  exceptions?: string;
  unread?: string;
  stuck?: string;
  firstAction?: string;
  otherActions: number;
  questions: number;
  questionsFollow: boolean;
  updates?: readonly string[];
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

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

export function dailyBrief(brief: DailyBrief): string {
  const lines = [`Yesterday: ${oneLine(brief.finished)}.`];
  if (brief.problem !== undefined && brief.problem.trim() !== '') lines.push(`Problem: ${oneLine(brief.problem, NEVER_CUT)}`);
  if (brief.exceptions !== undefined) lines.push(`Broke: ${oneLine(brief.exceptions)}`);
  if (brief.unread !== undefined) lines.push(`Could not check: ${oneLine(brief.unread)}`);
  if (brief.stuck !== undefined) lines.push(oneLine(brief.stuck, NEVER_CUT));
  if (brief.published !== undefined) lines.push(`Published since yesterday: ${oneLine(brief.published)}`);
  const waiting = waitingLine(brief);
  if (waiting !== undefined) lines.push(waiting);
  lines.push(...(brief.updates ?? []).map((update) => `• ${oneLine(update)}`));
  return lines.slice(0, MAX_BRIEF_LINES).join('\n');
}
