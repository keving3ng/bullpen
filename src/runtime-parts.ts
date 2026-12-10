import { AUDIT_MODEL } from './audit/agent.js';
import { BLOG_MODEL } from './blog/draft.js';
import { LIVE_CHECK_MODEL } from './coordinator/live-check.js';
import { MAX_SONNET_COMPLEXITY, OPUS_MODEL, SONNET_MODEL } from './coordinator/model.js';
import { LEON_MODEL } from './leon/agent.js';
import { REVIEWER_MODEL } from './selfdeploy/reviewer.js';
import { TRIAGE_MODEL } from './triage/agent.js';

const FAST_MODE = 'off (pinned)';
const EFFORT = 'not set';

export interface RuntimePart {
  part: string;
  model: string;
  fastMode: string;
  effort: string;
}

const COORDINATOR_MODEL = `${OPUS_MODEL} (${SONNET_MODEL} for complexity 1-${MAX_SONNET_COMPLEXITY}, never for protected projects)`;

/** Each part with the model constant the code runs it on. */
export function runtimePartsTable(): RuntimePart[] {
  const parts: [string, string][] = [
    ['Leon', LEON_MODEL],
    ['coordinators', COORDINATOR_MODEL],
    ['self-deploy reviewer', REVIEWER_MODEL],
    ['Tess (triage)', TRIAGE_MODEL],
    ['audit', AUDIT_MODEL],
    ['blog drafts', BLOG_MODEL],
    ['live check', LIVE_CHECK_MODEL],
  ];
  return parts.map(([part, model]) => ({ part, model, fastMode: FAST_MODE, effort: EFFORT }));
}

/** The weekly digest's one line. */
export function runtimeDigestLine(): string {
  return 'Models: fast mode is off everywhere; ask Leon which model each part uses.';
}
