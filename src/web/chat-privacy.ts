import { isRecord } from '../errors.js';
import type { StoredEvent } from '../store/events.js';
import { maskCommandSecrets } from './command-mask.js';

const PUBLIC_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['dispatch', ['runId', 'priority', 'auto', 'usageOverride']],
  ['refused', ['reason', 'detail', 'tool', 'stage', 'priority', 'auto', 'blogPostId', 'repeats', 'repeatedReason']],
  ['tool_use', ['name', 'command', 'callId', 'runId']],
  ['tool_end', ['name', 'callId', 'runId', 'finished', 'durationMs', 'failed']],
  ['subagent_start', ['name', 'callId', 'runId']],
  ['subagent_stop', []],
  ['test', ['command']],
  ['commit', ['command']],
  ['push', ['command']],
  ['deploy', ['command', 'runId', 'selfDeployId', 'stage', 'release', 'blocked', 'planHead']],
  ['health', ['runId', 'stage', 'source', 'result', 'ok', 'commit', 'note', 'reason']],
  ['stuck', ['runId', 'reason']],
  ['blocked', ['runId', 'reason', 'cause', 'awaitingSelfDeploy']],
  ['done', ['runId', 'summary', 'evidence']],
  ['usage', ['status', 'rateLimitType', 'utilization', 'resetsAt', 'unifiedWindows', 'isUsingOverage', 'overageStatus', 'overageResetsAt']],
  ['usage_pause', ['runId', 'pausedUntil', 'resetsAt', 'reason']],
  ['usage_resume', ['pausedUntil', 'reason']],
  ['run_start', ['runId']],
  ['run_end', ['runId', 'status', 'outcome']],
  ['isolation_disabled', ['message']],
  ['error', ['runId', 'stage', 'step', 'status', 'code', 'attempt', 'job', 'tool', 'secret', 'condition', 'message']],
  ['warn', ['runId', 'stage', 'source', 'reason', 'note', 'message', 'prototype', 'branches', 'commits', 'uncommitted']],
  ['heartbeat', ['reason', 'only', 'ready', 'admissible', 'capped', 'stuck', 'endedBad', 'unhealthy', 'failingChecks', 'secretsDue', 'docsGaps', 'resourceBreaches', 'unconfirmedClaims', 'changes', 'started', 'wokeLeon', 'notStarted', 'notStartedTickets', 'skippedProjects']],
  ['job_run', ['job', 'status']],
  ['job_skipped', ['job', 'fireAt', 'reason']],
  ['chatgpt', ['event', 'reason', 'ticketId', 'outcome', 'week', 'window']],
  ['notice', ['kind', 'ref', 'result', 'silent']],
  ['overflow_run', ['runId', 'provider', 'costUsd', 'reserved']],
  ['rotation', ['secret', 'stage', 'writes', 'outcomes', 'day', 'code']],
  ['memory_pruned', ['runId', 'area', 'removed']],
  ['audit', ['status', 'week', 'at', 'reason']],
  ['report', ['report', 'status', 'week', 'at', 'reason']],
  ['blog_draft', ['blogPostId', 'slug']],
  ['blog_rejected', []],
  ['blog_published', ['blogPostId', 'slug']],
  ['triage', ['ticket', 'project', 'action', 'fields', 'commented', 'version', 'duplicateOf']],
  ['triage_skipped', ['reason', 'version', 'status']],
  ['triage_run', ['triaged', 'skipped', 'stuck', 'stopped']],
  ['triage_paused', ['job']],
  ['hold', ['ticket', 'until']],
  ['hold_released', ['ticket', 'until']],
  ['ticket_decision', ['ticket', 'source', 'dependency', 'result']],
  ['resource_limit', ['runId', 'orphan', 'reason', 'action', 'pid', 'processes', 'runs', 'command', 'commandRssMiB', 'biggestCommandMiB', 'totalRssMiB', 'capMiB', 'ageMin', 'limitMin', 'memorySource', 'note']],
  ['healing', ['condition', 'key', 'action', 'attempts', 'gaveUp', 'minutes', 'summary']],
  ['ticket_start', ['request', 'state']],
  ['self_start_check', ['verdict', 'topic', 'failureCode']],
  ['self_start', ['runId', 'autonomous']],
  ['model_choice', ['runId', 'model', 'reason', 'complexity', 'from', 'path', 'settingsRevision']],
  ['model_retry', ['runId', 'from', 'to', 'reason']],
  ['command_memory', ['runId', 'peakMiB', 'waitedMs']],
]);
const KEVIN_ACTOR = 'kevin';
const LEON_ACTOR = 'leon';
const CHAT_ERROR_STAGES: ReadonlySet<string> = new Set(['telegram_turn', 'voice_turn', 'voice']);
const FREE_TEXT_FIELDS: ReadonlySet<string> = new Set(['command', 'summary', 'evidence', 'reason', 'detail', 'message', 'note', 'blockReason']);
export const PROTOTYPE_PROJECT_PREFIX = 'proto-';

function isHiddenField(event: StoredEvent, field: string): boolean {
  if (event.project?.startsWith(PROTOTYPE_PROJECT_PREFIX) === true && FREE_TEXT_FIELDS.has(field)) return true;
  if (event.kind !== 'error' || field !== 'message') return false;
  return event.actor === LEON_ACTOR || CHAT_ERROR_STAGES.has(String(event.payload['stage']));
}

const PROTOTYPE_KEYED_FIELDS: ReadonlySet<string> = new Set(['notStartedTickets', 'skippedProjects']);

function withoutPrototypes(keyed: unknown): unknown {
  if (!isRecord(keyed)) return undefined;
  return Object.fromEntries(Object.entries(keyed).filter(([key]) => !key.startsWith(PROTOTYPE_PROJECT_PREFIX)));
}

function shownValue(field: string, value: unknown): unknown {
  if (PROTOTYPE_KEYED_FIELDS.has(field)) return withoutPrototypes(value);
  return field === 'command' && typeof value === 'string' ? maskCommandSecrets(value) : value;
}

export function publicEvent(event: StoredEvent): StoredEvent | undefined {
  const fields = PUBLIC_FIELDS.get(event.kind);
  if (fields === undefined || event.actor === KEVIN_ACTOR) return undefined;
  const shown = Object.entries(event.payload).filter(([field]) => fields.includes(field) && !isHiddenField(event, field));
  return { ...event, payload: Object.fromEntries(shown.map(([field, value]) => [field, shownValue(field, value)])) };
}
