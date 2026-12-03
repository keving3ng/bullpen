import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import { findBuiltinJob, setJobActive, TRIAGE_JOB_NAME } from '../store/jobs.js';
import { latestStuckCount, recentTriageDecisions, skippedCountSince, triageTotalsSince } from '../triage/events.js';
import { defineTool, LEON_ACTOR } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * Leon can see what Tess (the triage worker) did and pause her; he cannot resume her or triage himself.
 * Only Kevin's /triage on turns triage back on.
 */

const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECENT_DECISION_LIMIT = 10;
const TRIAGE_KIND = 'triage';
const NO_TRIAGE_JOB = 'refused: the backlog-triage job does not exist';

export const TRIAGE_STATUS_SHAPE = {};
export const PAUSE_TRIAGE_SHAPE = {};

function triageStatus(deps: LeonToolDeps): string {
  const now = new Date();
  const since = new Date(now.getTime() - STATUS_WINDOW_MS);
  const job = findBuiltinJob(deps.db, TRIAGE_JOB_NAME, TRIAGE_KIND);
  return JSON.stringify({
    active: job?.active ?? false,
    schedule: job?.schedule ?? null,
    last_24h: { ...triageTotalsSince(deps.db, since, now), skipped: skippedCountSince(deps.db, since, now) },
    stuck: latestStuckCount(deps.db, now),
    recent: recentTriageDecisions(deps.db, RECENT_DECISION_LIMIT),
  });
}

function pauseTriage(deps: LeonToolDeps): string {
  const job = findBuiltinJob(deps.db, TRIAGE_JOB_NAME, TRIAGE_KIND);
  if (job === undefined) return NO_TRIAGE_JOB;
  if (!job.active) return 'Triage is already paused. Only Kevin can resume it, with /triage on.';
  setJobActive(deps.db, job.id, false);
  appendEvent(deps.db, deps.redactor, { actor: LEON_ACTOR, kind: 'triage_paused', payload: { job: TRIAGE_JOB_NAME } });
  return 'Triage is paused. Only Kevin can resume it, with /triage on.';
}

export function buildTriageTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const status = defineTool(
    deps,
    'triage_status',
    'What Tess, the backlog triage worker, did: whether triage is on, counts by action over the last 24 h (ready, duplicate, blocked, skipped), how many backlog tickets are stuck (skipped 3 times without changing) and the last 10 decisions (ticket ids and actions only).',
    TRIAGE_STATUS_SHAPE,
    async () => triageStatus(deps),
  );
  const pause = defineTool(
    deps,
    'pause_triage',
    'Pause backlog triage (the backlog-triage job). Pause only: you cannot resume it; Kevin does with /triage on.',
    PAUSE_TRIAGE_SHAPE,
    async () => pauseTriage(deps),
  );
  return [status, pause];
}
