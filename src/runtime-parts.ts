import { AUDIT_MODEL } from './audit/agent.js';
import { BLOG_MODEL } from './blog/draft.js';
import { LIVE_CHECK_MODEL } from './coordinator/live-check.js';
import { coordinatorEffort, OPUS_MODEL } from './coordinator/model.js';
import { LEON_MODEL } from './leon/agent.js';
import type { ModelSetting } from './models.js';
import { REVIEWER_MODEL } from './selfdeploy/reviewer.js';
import { TRIAGE_MODEL } from './triage/agent.js';

const FAST_MODE = 'off (pinned)';

export interface RuntimePart {
  part: string;
  model: string;
  fastMode: string;
  effort: string;
}

/** BULLPEN-173: complexity no longer picks a model; only a ticket naming Haiku moves a run off Opus. */
const COORDINATOR_MODEL: ModelSetting = { model: `${OPUS_MODEL} (Haiku at ${coordinatorEffort('haiku')} effort when the ticket asks, never Sonnet)`, effort: coordinatorEffort(OPUS_MODEL) };

/** Each part with the model constant the code runs it on. */
export function runtimePartsTable(): RuntimePart[] {
  const parts: [string, ModelSetting][] = [
    ['Leon', LEON_MODEL],
    ['coordinators', COORDINATOR_MODEL],
    ['self-deploy reviewer', REVIEWER_MODEL],
    ['Tess (triage)', TRIAGE_MODEL],
    ['audit', AUDIT_MODEL],
    ['blog drafts', BLOG_MODEL],
    ['live check', LIVE_CHECK_MODEL],
  ];
  return parts.map(([part, setting]) => ({ part, model: setting.model, fastMode: FAST_MODE, effort: setting.effort }));
}

/** The weekly digest's one line. */
export function runtimeDigestLine(): string {
  return 'Models: fast mode is off everywhere; ask Leon which model each part uses.';
}
