import { WorkbenchError } from '../clients/workbench.js';
import type { TicketState } from '../clients/workbench.js';
import { refuseHeldTicket } from '../holds.js';
import type { KevinDecisionRecorder } from '../kevin-decision-record.js';
import { closeWithRecord, securityCloseRefusal } from '../leon/ticket-close.js';
import type { CloseDeps } from '../leon/ticket-close.js';
import type { TurnOrigin } from '../leon/turn-context.js';
import type { Notice } from '../messaging/notifier.js';
import { RELEASE_ACTOR } from '../scheduler/self-start-rule.js';
import { appendEvent } from '../store/events.js';
import { kevinSaid } from '../off-kevin-list.js';
import type { OffKevinList } from '../off-kevin-list.js';
import { readResult } from '../read-result.js';
import { isMarkedHeld } from '../kevin-hold.js';
import { openRelease, succeededReleasesFrom } from './store.js';
import { askButtons } from '../messaging/ask-buttons.js';

const CLOSE_THEM_OPTION = 'Close them';
export const LEFT_OPEN_OPTIONS: readonly string[] = [CLOSE_THEM_OPTION, 'Leave them open'];

interface ShippedQuestion {
  release: string;
  tickets: string[];
  asked: string;
}

export interface ShippedCloseDeps extends CloseDeps {
  liveCommit: () => Promise<string | null | undefined>;
  recordKevinDecision?: KevinDecisionRecorder;
  notify: (notice: Notice) => Promise<unknown>;
}

interface Tap {
  eventId: number;
  optionIndex: number;
}

interface Refusal {
  why: string;
  retry: boolean;
}

interface Refused extends Refusal {
  ticket: string;
}

type AnswerHandler<Reply> = (reply: Reply, origin: TurnOrigin) => Promise<string | undefined>;

function shippedQuestion(deps: CloseDeps, tap: Tap): ShippedQuestion | undefined {
  const row = deps.db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask' AND actor = ?").get(tap.eventId, RELEASE_ACTOR);
  if (row === undefined) return undefined;
  const payload = JSON.parse(String(row['payload'])) as { options?: string[]; tickets?: string[]; shippedIn?: string; question?: string };
  if (payload.shippedIn === undefined || payload.options?.[tap.optionIndex] !== CLOSE_THEM_OPTION) return undefined;
  return { release: payload.shippedIn, tickets: payload.tickets ?? [], asked: payload.question ?? `Close the work shipped in release ${payload.shippedIn}?` };
}

function liveRefusal(deps: CloseDeps, release: string, ticket: string, running: string | null | undefined): Refusal | undefined {
  if (openRelease(deps.db)?.state === 'submitted') return { why: 'a newer release is still going out, so wait until it has finished', retry: true };
  if (running === undefined) return { why: 'what is live could not be read', retry: true };
  if (running === null) return { why: "Keg's newest release records no commit, so what is live cannot be told until a release records one", retry: true };
  const since = succeededReleasesFrom(deps.db, release);
  const newestRunning = since.map((each) => each.head).lastIndexOf(running);
  if (newestRunning < 0) return { why: 'that release is no longer what is live', retry: false };
  let live = false;
  for (const each of since.slice(0, newestRunning + 1)) {
    if (each.reverted === undefined) return { why: 'what that release reverted was not recorded', retry: false };
    if (each.reverted.includes(ticket)) live = false;
    else if (each.tickets.includes(ticket)) live = true;
  }
  return live ? undefined : { why: 'its work is not in the live release', retry: false };
}

function closeRefusal(deps: CloseDeps, state: TicketState): string | undefined {
  if (state.ticket.status === 'cancelled') return 'it was cancelled';
  if (state.claimActive === true) return 'someone is working on it';
  const refusal = securityCloseRefusal(state.ticket) ?? refuseHeldTicket(deps.db, state.ticket.id, deps.now());
  if (refusal !== undefined) return refusal;
  return isMarkedHeld(state) ? 'it is held for you: a hold, a label or its blocker keeps it open' : undefined;
}

async function readRunning(deps: ShippedCloseDeps): Promise<string | null | undefined> {
  const running = await readResult(deps.liveCommit);
  if (running.read) return running.value;
  const message = running.error instanceof Error ? running.error.message : String(running.error);
  appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'error', payload: { stage: 'close_on_answer_live', message } });
  return undefined;
}

async function closeShipped(deps: ShippedCloseDeps, question: ShippedQuestion, id: string, tapped: OffKevinList, running: string | null | undefined): Promise<Refusal | undefined> {
  const { release } = question;
  const notLive = liveRefusal(deps, release, id, running);
  if (notLive !== undefined) return notLive;
  try {
    const state = await deps.workbench.getTicketState(id);
    if (state.ticket.status === 'done') return undefined;
    const refusal = closeRefusal(deps, state);
    if (refusal !== undefined) return { why: refusal, retry: false };
    const closure = { status: 'done', actor: 'kevin', reason: `Kevin tapped "${CLOSE_THEM_OPTION}" and its work is in live release ${release}`, ending: 'Its work shipped in a Bullpen release.', offKevinList: tapped } as const;
    await deps.recordKevinDecision?.(id, `${id}: ${question.asked}`, CLOSE_THEM_OPTION, true);
    await closeWithRecord(deps, state, closure, `Kevin tapped "${CLOSE_THEM_OPTION}".`);
    return undefined;
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'error', ticket: id, payload: { stage: 'close_on_answer', message: error.message } });
    return { why: `Workbench answered ${error.status}`, retry: true };
  }
}

async function askAgain(deps: ShippedCloseDeps, question: ShippedQuestion, waiting: readonly Refused[]): Promise<void> {
  const tickets = waiting.map((each) => each.ticket);
  const askId = appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'ask', payload: { question: question.asked, options: LEFT_OPEN_OPTIONS, tickets, shippedIn: question.release } });
  const why = [...new Set(waiting.map((each) => each.why))].join('; ');
  const ref = `shipped-close:${askId}`;
  const text = `Nothing was closed for ${tickets.join(', ')}: ${why}. Tap again to retry.\n\n${question.asked}`;
  await deps.notify({ kind: 'question', ref, text, buttons: askButtons(askId, LEFT_OPEN_OPTIONS), decision: { tickets, key: ref }, bypassQueue: 'conversation' });
}

async function closeNamed(deps: ShippedCloseDeps, question: ShippedQuestion, tapped: OffKevinList): Promise<string> {
  const closed: string[] = [];
  const refused: Refused[] = [];
  const running = await readRunning(deps);
  for (const id of question.tickets) {
    const refusal = await closeShipped(deps, question, id, tapped, running);
    if (refusal === undefined) closed.push(id);
    else refused.push({ ticket: id, ...refusal });
  }
  const open = refused.map((each) => `${each.ticket} (${each.why})`);
  const report = [...(closed.length === 0 ? [] : [`Closed as done: ${closed.join(', ')}.`]), ...(open.length === 0 ? [] : [`Not closed: ${open.join('; ')}.`])].join('\n');
  await deps.notify({ kind: 'command_reply', text: report });
  const waiting = refused.filter((each) => each.retry);
  if (waiting.length > 0) await askAgain(deps, question, waiting);
  return report;
}

export function createShippedCloseHandler<Reply extends { askTap?: Tap }>(deps: ShippedCloseDeps, next: AnswerHandler<Reply>): AnswerHandler<Reply> {
  return async (reply, origin) => {
    if (origin.kind !== 'kevin_telegram' || origin.tapped !== true || reply.askTap === undefined) return next(reply, origin);
    const question = shippedQuestion(deps, reply.askTap);
    if (question === undefined) return next(reply, origin);
    try {
      return `Bullpen (code, on Kevin's answer): ${await closeNamed(deps, question, kevinSaid(deps.redactor, origin.messageId, CLOSE_THEM_OPTION))}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'error', payload: { stage: 'close_on_answer', message } });
      return `Bullpen (code, on Kevin's answer): closing failed part way: ${message}`;
    }
  };
}
