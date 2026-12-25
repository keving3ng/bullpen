import type { Directive } from '../directives.js';
import { proposeStandingDirective } from '../directives.js';
import { plainMessage } from '../messaging/plain-refs.js';
import { MAX_QUOTED_DIRECTIVE_LENGTH, standingRuleNotice } from '../directive-notice.js';
import { approveButton } from '../messaging/ask-buttons.js';
import { appendEvent } from '../store/events.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

export async function announceStandingRule(deps: LeonToolDeps, directive: Directive, subject: string): Promise<string> {
  const pending = `${subject} #${directive.id} is proposed and inactive. It takes effect only when Kevin replies /approve ${directive.id}.`;
  try {
    const bypass = deps.turn.current().kind === 'kevin_telegram' ? { bypassQueue: 'conversation' as const } : {};
    await deps.notify({ kind: 'approval_request', text: standingRuleNotice(directive.id, directive.text), buttons: [approveButton(directive.id)], ...bypass });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'error', directive: directive.id, payload: { stage: 'standing_notice', message } });
    return `${pending} Bullpen could not send Kevin the approval request; tell him to reply /approve ${directive.id}.`;
  }
  return `${pending} Bullpen has sent Kevin the approval request with an Approve button: tell him plainly that he must tap it (or reply /approve ${directive.id}).`;
}

export function hiddenRuleTextProblem(deps: Pick<LeonToolDeps, 'redactor'>, text: string): string | undefined {
  const stored = deps.redactor.redact(text);
  if (stored.length > MAX_QUOTED_DIRECTIVE_LENGTH) {
    return `Kevin would not see all of this rule: it is ${stored.length} characters and he sees at most ${MAX_QUOTED_DIRECTIVE_LENGTH}. Shorten it.`;
  }
  const notice = standingRuleNotice(0, stored);
  if (plainMessage(notice) === notice) return undefined;
  return 'Kevin would not see all of this rule: messages to him drop file names, paths, commit hashes and "Details:" sections. Say it in plain words without them.';
}

export async function proposeStanding(deps: LeonToolDeps, text: string): Promise<string> {
  const problem = hiddenRuleTextProblem(deps, text);
  if (problem !== undefined) return `refused: ${problem}`;
  const directive = proposeStandingDirective(deps.db, deps.redactor, text);
  return announceStandingRule(deps, directive, 'Standing rule');
}
