import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN_AUTO_ANSWER: a routine ask_kevin question is answered by Leon's own recommended option, not sent to Kevin.
 * Only a question with no ticket (so no blocker is recorded on it) and no word that makes it Kevin's to decide.
 * Anything not clearly routine is asked, as before. Every auto-answer is logged as an `auto_answer` event.
 */
const SENSITIVE_PATTERN =
  /\b(pay|paid|paying|money|price|cost|invoice|refund|buy|bought|purchase|charge|bank|transfer|charg|pric|releas|purchas|invoic|messag|logg?ed? ?in|log ?in|security|secret|token|password|credential|key|access|permission|auth|login|public|publish|post|blog|delet|remov|drop|release|deploy|ship|cancel|reject|send|sent|email|message|revok|shar|rotat|admin|push|reset|wip|grant|merg|renew|upgrad|tweet|domain|dns|visib|writ)/i;

export interface AutoAnswerRequest {
  question: string;
  options: readonly string[];
  recommended: string | undefined;
  routine: boolean;
  ticket: string | undefined;
}

/** Why the question must go to Kevin, or undefined when Leon may answer it with its recommendation. */
export function autoAnswerRefusal(enabled: boolean, request: AutoAnswerRequest): string | undefined {
  if (!enabled) return 'auto-answer is off';
  if (!request.routine) return 'not marked routine';
  if (request.ticket !== undefined) return 'a ticket question records Kevin\'s answer on the ticket, so it is asked';
  if (request.recommended === undefined || !request.options.includes(request.recommended)) return 'no recommended option among the choices';
  if (SENSITIVE_PATTERN.test(request.question) || request.options.some((option) => SENSITIVE_PATTERN.test(option))) return 'it touches money, security, access, or anything public or hard to undo';
  return undefined;
}

/** Logs one auto-answer: the question, the choice Leon made, and why it needed no tap. */
export function recordAutoAnswer(db: DatabaseSync, redactor: Redactor, request: AutoAnswerRequest & { recommended: string }): void {
  appendEvent(db, redactor, {
    actor: 'leon',
    kind: 'auto_answer',
    payload: { question: request.question, option: request.recommended, options: [...request.options], reason: 'routine: no ticket, no money, security, access or public terms' },
  });
}
