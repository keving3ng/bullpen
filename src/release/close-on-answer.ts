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
import { succeededReleasesFrom } from './store.js';

const CLOSE_THEM_OPTION = 'Close them';
export const LEFT_OPEN_OPTIONS: readonly string[] = [CLOSE_THEM_OPTION, 'Leave them open'];

interface ShippedQuestion {
  release: string;
  tickets: string[];
  asked: string;
}

export interface ShippedCloseDeps extends CloseDeps {
  liveCommit: () => Promise<string | undefined>;
  recordKevinDecision?: KevinDecisionRecorder;
  notify: (notice: Notice) => Promise<unknown>;
}

interface Tap {
  eventId: number;
  optionIndex: number;
}

type AnswerHandler<Reply> = (reply: Reply, origin: TurnOrigin) => Promise<string | undefined>;

function shippedQuestion(deps: CloseDeps, tap: Tap): ShippedQuestion | undefined {
  const row = deps.db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask' AND actor = ?").get(tap.eventId, RELEASE_ACTOR);
  if (row === undefined) return undefined;
  const payload = JSON.parse(String(row['payload'])) as { options?: string[]; tickets?: string[]; shippedIn?: string; question?: string };
  if (payload.shippedIn === undefined || payload.options?.[tap.optionIndex] !== CLOSE_THEM_OPTION) return undefined;
  return { release: payload.shippedIn, tickets: payload.tickets ?? [], asked: payload.question ?? `Close the work shipped in release ${payload.shippedIn}?` };
}

function liveRefusal(deps: CloseDeps, release: string, ticket: string, running: string | undefined): string | undefined {
  if (running === undefined) return 'what is live could not be read';
  const since = succeededReleasesFrom(deps.db, release);
  const newestRunning = since.map((each) => each.head).lastIndexOf(running);
  if (newestRunning < 0) return 'that release is no longer what is live';
  let live = false;
  for (const each of since.slice(0, newestRunning + 1)) {
    if (each.reverted === undefined) return 'what that release reverted was not recorded';
    if (each.reverted.includes(ticket)) live = false;
    else if (each.tickets.includes(ticket)) live = true;
  }
  return live ? undefined : 'its work is not in the live release';
}

function closeRefusal(deps: CloseDeps, state: TicketState): string | undefined {
  if (state.ticket.status === 'cancelled') return 'it was cancelled';
  if (state.claimActive === true) return 'someone is working on it';
  const refusal = securityCloseRefusal(state.ticket) ?? refuseHeldTicket(deps.db, state.ticket.id, deps.now());
  if (refusal !== undefined) return refusal;
  return isMarkedHeld(state) ? 'it is held for you: a hold, a label or its blocker keeps it open' : undefined;
}

async function readRunning(deps: ShippedCloseDeps): Promise<string | undefined> {
  const running = await readResult(deps.liveCommit);
  if (running.read) return running.value;
  const message = running.error instanceof Error ? running.error.message : String(running.error);
  appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'error', payload: { stage: 'close_on_answer_live', message } });
  return undefined;
}

async function closeShipped(deps: ShippedCloseDeps, question: ShippedQuestion, id: string, tapped: OffKevinList, running: string | undefined): Promise<string | undefined> {
  const { release } = question;
  const notLive = liveRefusal(deps, release, id, running);
  if (notLive !== undefined) return notLive;
  try {
    const state = await deps.workbench.getTicketState(id);
    if (state.ticket.status === 'done') return undefined;
    const refusal = closeRefusal(deps, state);
    if (refusal !== undefined) return refusal;
    const closure = { status: 'done', actor: 'kevin', reason: `Kevin tapped "${CLOSE_THEM_OPTION}" and its work is in live release ${release}`, ending: 'Its work shipped in a Bullpen release.', offKevinList: tapped } as const;
    await deps.recordKevinDecision?.(id, `${id}: ${question.asked}`, CLOSE_THEM_OPTION, true);
    await closeWithRecord(deps, state, closure, `Kevin tapped "${CLOSE_THEM_OPTION}".`);
    return undefined;
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    appendEvent(deps.db, deps.redactor, { actor: RELEASE_ACTOR, kind: 'error', ticket: id, payload: { stage: 'close_on_answer', message: error.message } });
    return `Workbench answered ${error.status}`;
  }
}

async function closeNamed(deps: ShippedCloseDeps, question: ShippedQuestion, tapped: OffKevinList): Promise<string> {
  const closed: string[] = [];
  const open: string[] = [];
  const running = await readRunning(deps);
  for (const id of question.tickets) {
    const why = await closeShipped(deps, question, id, tapped, running);
    if (why === undefined) closed.push(id);
    else open.push(`${id} (${why})`);
  }
  const report = [...(closed.length === 0 ? [] : [`Closed as done: ${closed.join(', ')}.`]), ...(open.length === 0 ? [] : [`Not closed: ${open.join('; ')}.`])].join('\n');
  await deps.notify({ kind: 'command_reply', text: report });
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
