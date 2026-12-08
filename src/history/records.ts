import { epochSecondsField } from '../clients/workbench.js';
import { isRecord } from '../errors.js';

/** BULLPEN-96: the parts of Workbench's done tasks and event log the history reads. No text is kept but `title`. */
export interface DoneTask {
  id: string;
  projectId: string;
  /** Read only to leave read-only audits out; never copied into the feed. */
  title: string;
  labels: string[];
  workType: string;
  parentId: string | undefined;
  /** Epoch seconds; undefined when missing. */
  createdAt: number | undefined;
  completedAt: number | undefined;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  kind: string;
  actor: string;
  /** Epoch seconds. */
  at: number;
  /** The event body when it is a JSON object, else empty. */
  data: Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function doneTaskFromJson(raw: unknown): DoneTask | undefined {
  if (!isRecord(raw) || text(raw['id']) === '') return undefined;
  const labels = Array.isArray(raw['labels']) ? raw['labels'] : [];
  return {
    id: text(raw['id']),
    projectId: text(raw['project_id']),
    title: text(raw['title']),
    labels: labels.filter((label): label is string => typeof label === 'string'),
    workType: text(raw['work_type']),
    parentId: text(raw['parent_id']) || undefined,
    createdAt: epochSecondsField(raw['created_at']),
    completedAt: epochSecondsField(raw['completed_at']),
  };
}

function bodyData(body: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text(body));
    return isRecord(parsed) ? parsed : {};
  } catch {
    // Claim and release bodies are plain text.
    return {};
  }
}

export function taskEventFromJson(raw: unknown): TaskEvent | undefined {
  if (!isRecord(raw) || typeof raw['id'] !== 'number') return undefined;
  const at = epochSecondsField(raw['created_at']);
  if (at === undefined || text(raw['task_id']) === '') return undefined;
  return { id: raw['id'], taskId: text(raw['task_id']), kind: text(raw['kind']), actor: text(raw['actor']), at, data: bodyData(raw['body']) };
}
