import { finishOf } from './finish.js';
import { byTask } from './shipped.js';
import type { DoneTask, TaskEvent } from './records.js';

const CLAIM_BY_ACTOR_KINDS: ReadonlySet<string> = new Set(['claim', 'claim_recovered', 'claim_resumed']);
const CLAIM_TRANSFERRED = 'claim_transferred';

export interface Subject {
  title: string | null;
  built_by: string | null;
}

function claimantOf(event: TaskEvent): string | undefined {
  if (CLAIM_BY_ACTOR_KINDS.has(event.kind)) return event.actor || undefined;
  const newOwner = event.kind === CLAIM_TRANSFERRED ? event.data['new_owner'] : undefined;
  return typeof newOwner === 'string' && newOwner !== '' ? newOwner : undefined;
}

function builderOf(events: TaskEvent[]): string | null {
  const doneAt = finishOf(events)?.doneAt;
  if (doneAt === undefined) return null;
  const claimants = events.filter((event) => event.at <= doneAt).flatMap((event) => claimantOf(event) ?? []);
  return claimants.at(-1) ?? null;
}

export function subjectsOf(tasks: DoneTask[], events: TaskEvent[]): ReadonlyMap<string, Subject> {
  const grouped = byTask(events);
  return new Map(tasks.map((task) => [task.id, { title: task.title || null, built_by: builderOf(grouped.get(task.id) ?? []) }]));
}
