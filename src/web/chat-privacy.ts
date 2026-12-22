import type { StoredEvent } from '../store/events.js';

/**
 * BULLPEN-89 (Kevin's directive #23): the page is open on the home network and Tailscale, but chat history always
 * needs a login. Without a session only the event kinds listed here are sent, with only the payload fields listed
 * for them, so a new kind or field starts private. Never listed: Kevin's and Leon's messages, Leon's questions
 * (`ask`) and answers to runs (`answer`), Kevin's replies to prototype bots (`prototype_reply`), triage questions
 * and Kevin's answers, hold reasons. Nothing recorded as Kevin's own action is sent either.
 */
const PUBLIC_FIELDS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['dispatch', ['runId', 'priority', 'auto', 'usageOverride']],
  ['refused', ['reason', 'detail', 'tool', 'stage', 'priority', 'auto', 'blogPostId']],
  ['tool_use', ['name', 'command']],
  ['subagent_start', ['name']],
  ['subagent_stop', []],
  ['test', ['command']],
  ['commit', ['command']],
  ['push', ['command']],
  // BULLPEN-331: a reviewer block names its tickets and the head the plan covered. Its reason is reviewer free text, so it stays off the public page.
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
  ['heartbeat', ['reason', 'only', 'ready', 'admissible', 'capped', 'stuck', 'endedBad', 'unhealthy', 'failingChecks', 'secretsDue', 'docsGaps', 'resourceBreaches', 'changes', 'started', 'wokeLeon']],
  ['job_run', ['job', 'status']],
  ['job_skipped', ['job', 'fireAt', 'reason']],
  ['notice', ['kind', 'ref', 'result', 'silent']],
  ['overflow_run', ['runId', 'provider', 'costUsd', 'reserved']],
  ['rotation', ['secret', 'stage', 'writes', 'outcomes', 'day', 'code']],
  ['memory_pruned', ['runId', 'area', 'removed']],
  ['audit', ['status', 'week', 'at', 'reason']],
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
  ['model_choice', ['runId', 'model', 'reason', 'complexity', 'from', 'path']],
  ['model_retry', ['runId', 'from', 'to', 'reason']],
]);
const KEVIN_ACTOR = 'kevin';
const LEON_ACTOR = 'leon';
/** Errors of a chat turn: the message may quote what was said. */
const CHAT_ERROR_STAGES: ReadonlySet<string> = new Set(['telegram_turn', 'voice_turn', 'voice']);
/** Free text of a prototype's run: its tickets are Kevin's replies to the prototype's bot, word for word. */
const FREE_TEXT_FIELDS: ReadonlySet<string> = new Set(['command', 'summary', 'evidence', 'reason', 'detail', 'message', 'note', 'blockReason']);
export const PROTOTYPE_PROJECT_PREFIX = 'proto-';

function isHiddenField(event: StoredEvent, field: string): boolean {
  if (event.project?.startsWith(PROTOTYPE_PROJECT_PREFIX) === true && FREE_TEXT_FIELDS.has(field)) return true;
  if (event.kind !== 'error' || field !== 'message') return false;
  return event.actor === LEON_ACTOR || CHAT_ERROR_STAGES.has(String(event.payload['stage']));
}

/** The event as a viewer without a session may see it, or undefined when it may not be sent at all. */
export function publicEvent(event: StoredEvent): StoredEvent | undefined {
  const fields = PUBLIC_FIELDS.get(event.kind);
  if (fields === undefined || event.actor === KEVIN_ACTOR) return undefined;
  const shown = Object.entries(event.payload).filter(([field]) => fields.includes(field) && !isHiddenField(event, field));
  return { ...event, payload: Object.fromEntries(shown) };
}
