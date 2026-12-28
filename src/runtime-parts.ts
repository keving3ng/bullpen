import { roleModel } from './model-roles.js';
import type { ModelRole } from './model-roles.js';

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
  ['ChatGPT advisor', 'chatgpt_advisor'],
  ['audit', 'audit'],
  ['live check', 'live_check'],
];

export function runtimePartsTable(): RuntimePart[] {
  return ROLE_PARTS.map(([part, role]) => {
    const { model, effort } = roleModel(role);
    return { part, model, fastMode: FAST_MODE, effort };
  });
}

export function runtimeDigestLine(): string {
  return 'Models: fast mode is off everywhere; ask Leon which model each part uses.';
}
