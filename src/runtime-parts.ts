import { AUDIT_MODEL } from './audit/agent.js';
import { LIVE_CHECK_MODEL } from './coordinator/live-check.js';
import { roleModel } from './model-roles.js';
import type { ModelRole } from './model-roles.js';
import type { ModelSetting } from './models.js';

const FAST_MODE = 'off (pinned)';

export interface RuntimePart {
  part: string;
  model: string;
  fastMode: string;
  effort: string;
}

const ROLE_PARTS: readonly [string, ModelRole][] = [
  ['Leon', 'leon'],
  ['coordinators', 'ticket_default'],
  ['coordinators, well-scoped tickets', 'ticket_small'],
  ['coordinators, visual tickets', 'ticket_visual'],
  ['self-deploy reviewer', 'release_reviewer'],
  ['close judge', 'close_judge'],
  ['Tess (triage)', 'triage'],
  ['message router', 'router'],
  ['weekly report', 'reports'],
  ['blog drafts', 'blog'],
  ['ChatGPT implementer', 'chatgpt_implementer'],
  ['ChatGPT advisor (not used yet)', 'chatgpt_advisor'],
];

export function runtimePartsTable(): RuntimePart[] {
  const parts: [string, ModelSetting][] = [
    ...ROLE_PARTS.map(([part, role]): [string, ModelSetting] => [part, roleModel(role)]),
    ['audit', AUDIT_MODEL],
    ['live check', LIVE_CHECK_MODEL],
  ];
  return parts.map(([part, setting]) => ({ part, model: setting.model, fastMode: FAST_MODE, effort: setting.effort }));
}

export function runtimeDigestLine(): string {
  return 'Models: fast mode is off everywhere; ask Leon which model each part uses.';
}
