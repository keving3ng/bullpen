import type { TaskEvent } from './records.js';

const STATUS_KINDS = new Set(['created', 'updated']);
const REVIEW_DECIDED = 'review_decided';
export const AUTO_DONE = 'auto_done';

export function statusSetBy(event: TaskEvent): string | undefined {
  if (event.kind === AUTO_DONE) return 'done';
  const value = event.kind === REVIEW_DECIDED ? event.data['to'] : STATUS_KINDS.has(event.kind) ? event.data['status'] : undefined;
  return typeof value === 'string' ? value : undefined;
}

export interface Finish {
  shippedAt: number;
  doneAt: number;
}

export function finishOf(events: TaskEvent[]): Finish | undefined {
  let done: { event: TaskEvent; handedIn: TaskEvent | undefined } | undefined;
  let handedIn: TaskEvent | undefined;
  for (const event of events) {
    const status = statusSetBy(event);
    if (status === undefined) continue;
    if (status === 'review') handedIn = event;
    else if (status === 'done') done ??= { event, handedIn };
    else {
      done = undefined;
      handedIn = undefined;
    }
  }
  if (done === undefined || done.event.kind === 'created') return undefined;
  const approved = done.handedIn !== undefined && done.event.kind === REVIEW_DECIDED;
  return { shippedAt: approved && done.handedIn !== undefined ? done.handedIn.at : done.event.at, doneAt: done.event.at };
}
