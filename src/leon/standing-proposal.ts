import type { Directive } from '../directives.js';
import { proposeStandingDirective } from '../directives.js';
import { standingRuleNotice } from '../directive-notice.js';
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

/** Stores a standing rule inactive and asks Kevin to approve it. */
export async function proposeStanding(deps: LeonToolDeps, text: string): Promise<string> {
  const directive = proposeStandingDirective(deps.db, deps.redactor, text);
  return announceStandingRule(deps, directive, 'Standing rule');
}
