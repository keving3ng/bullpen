import { z } from 'zod';
import { HAIKU, isHaikuModel, OPUS, SONNET } from './models.js';
import type { Effort, ModelSetting } from './models.js';

const CLAUDE_MODELS: Readonly<Record<string, string>> = { opus: OPUS, sonnet: SONNET, haiku: HAIKU };
const CHATGPT_MODELS: Readonly<Record<string, string>> = { 'gpt-6.3-astra': 'gpt-6.3-astra', 'gpt-6.2-sol': 'gpt-6.2-sol', 'gpt-6-luna': 'gpt-6-luna' };
const HAIKU_TICKET_EFFORT: Effort = 'high';

interface RoleSpec {
  standard: string;
  effort: Effort;
  choices: Readonly<Record<string, string>>;
  haikuEffort?: Effort;
}

const TICKET_ROLE = { effort: 'medium', haikuEffort: HAIKU_TICKET_EFFORT, choices: CLAUDE_MODELS } as const;
const CHATGPT_ROLE = { standard: 'gpt-6.3-astra', effort: 'medium', choices: CHATGPT_MODELS } as const;

const ROLE_SPECS = {
  ticket_default: { ...TICKET_ROLE, standard: 'opus' },
  ticket_small: { ...TICKET_ROLE, standard: 'sonnet' },
  ticket_visual: { ...TICKET_ROLE, standard: 'opus' },
  release_reviewer: { standard: 'opus', effort: 'medium', choices: CLAUDE_MODELS },
  close_judge: { standard: 'opus', effort: 'medium', choices: CLAUDE_MODELS },
  audit: { standard: 'opus', effort: 'medium', choices: CLAUDE_MODELS },
  live_check: { standard: 'opus', effort: 'medium', choices: CLAUDE_MODELS },
  leon: { standard: 'opus', effort: 'medium', choices: CLAUDE_MODELS },
  triage: { standard: 'haiku', effort: 'medium', choices: CLAUDE_MODELS },
  router: { standard: 'haiku', effort: 'low', choices: CLAUDE_MODELS },
  reports: { standard: 'sonnet', effort: 'medium', choices: CLAUDE_MODELS },
  blog: { standard: 'sonnet', effort: 'medium', choices: CLAUDE_MODELS },
  chatgpt_implementer: CHATGPT_ROLE,
  chatgpt_advisor: CHATGPT_ROLE,
} as const satisfies Record<string, RoleSpec>;

export type ModelRole = keyof typeof ROLE_SPECS;

export interface ModelSettings {
  revision: number;
  models: Partial<Record<ModelRole, string>>;
}

const Payload = z.object({ revision: z.number().int().nonnegative(), models: z.record(z.string(), z.unknown()) });

let current: ModelSettings = { revision: 0, models: {} };

function isRole(name: string): name is ModelRole {
  return Object.hasOwn(ROLE_SPECS, name);
}

function allowedModels(models: Record<string, unknown>): ModelSettings['models'] {
  const allowed: ModelSettings['models'] = {};
  for (const [role, choice] of Object.entries(models)) {
    if (isRole(role) && typeof choice === 'string' && Object.hasOwn(ROLE_SPECS[role].choices, choice)) allowed[role] = choice;
  }
  return allowed;
}

export function applyModelSettings(payload: unknown): ModelSettings {
  const { revision, models } = Payload.parse(payload);
  current = { revision, models: revision === 0 ? {} : allowedModels(models) };
  return current;
}

export function roleModel(role: ModelRole): ModelSetting {
  const spec: RoleSpec = ROLE_SPECS[role];
  const choice = current.models[role] ?? spec.standard;
  const model = spec.choices[choice] ?? choice;
  return { model, effort: isHaikuModel(model) ? spec.haikuEffort ?? spec.effort : spec.effort };
}

export function settingsRevision(): number {
  return current.revision;
}

export function revisionField(): { settingsRevision?: number } {
  return current.revision > 0 ? { settingsRevision: current.revision } : {};
}
