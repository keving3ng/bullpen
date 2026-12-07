import type { Directive } from '../directives.js';
import { proposeStandingDirective } from '../directives.js';
import { plainMessage } from '../messaging/plain-refs.js';
import { MAX_QUOTED_DIRECTIVE_LENGTH, standingRuleNotice } from '../directive-notice.js';
import { approveButton } from '../messaging/ask-buttons.js';
import { appendEvent } from '../store/events.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** Bullpen (not Leon) asks Kevin to /approve a proposed standing rule; Leon is told whether that send worked. */
export async function announceStandingRule(deps: LeonToolDeps, directive: Directive, subject: string): Promise<string> {
  const pending = `${subject} #${directive.id} is proposed and inactive. It takes effect only when Kevin replies /approve ${directive.id}.`;
  try {
    await deps.notify({ kind: 'approval_request', text: standingRuleNotice(directive.id, directive.text), buttons: [approveButton(directive.id)] });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', directive: directive.id, payload: { stage: 'standing_notice', message } });
    return `${pending} Bullpen could not send Kevin the approval request; tell him to reply /approve ${directive.id}.`;
  }
  return `${pending} Bullpen has sent Kevin the approval request with an Approve button: tell him plainly that he must tap it (or reply /approve ${directive.id}).`;
}

/**
 * BULLPEN-79: messages to Kevin lose file names, paths, hashes and "Details:" sections, and a long rule is
 * cut. That would hide part of what Kevin approves, so such a rule is refused: what Kevin reads is exactly what becomes active.
 */
export function hiddenRuleTextProblem(deps: Pick<LeonToolDeps, 'redactor'>, text: string): string | undefined {
  const stored = deps.redactor.redact(text);
  if (stored.length > MAX_QUOTED_DIRECTIVE_LENGTH) {
    return `Kevin would not see all of this rule: it is ${stored.length} characters and he sees at most ${MAX_QUOTED_DIRECTIVE_LENGTH}. Shorten it.`;
  }
  const notice = standingRuleNotice(0, stored);
  if (plainMessage(notice) === notice) return undefined;
  return 'Kevin would not see all of this rule: messages to him drop file names, paths, commit hashes and "Details:" sections. Say it in plain words without them.';
}

/** Stores a standing rule inactive and asks Kevin to approve it. */
export async function proposeStanding(deps: LeonToolDeps, text: string): Promise<string> {
  const problem = hiddenRuleTextProblem(deps, text);
  if (problem !== undefined) return `refused: ${problem}`;
  const directive = proposeStandingDirective(deps.db, deps.redactor, text);
  return announceStandingRule(deps, directive, 'Standing rule');
}
