import type { CapabilityGap, CapabilityReason } from '../triage/preflight.js';

export const REROUTE_MODES = ['off', 'shadow', 'on'] as const;
export type RerouteMode = (typeof REROUTE_MODES)[number];
export const ROUTABLE_REASONS = ['needs_bigger_model', 'no_bullpen_project'] as const satisfies readonly CapabilityReason[];
export type RoutableReason = (typeof ROUTABLE_REASONS)[number];

export interface RerouteAgent {
  name: string;
  handles: readonly RoutableReason[];
  workbenchProjects: readonly string[];
  workbenchWrite: boolean;
}

export type ExplainedWhy = 'protected_project' | 'human_step' | 'policy' | 'not_transferable' | 'no_authorized_agent';

export type ReroutePlan = { kind: 'route'; agent: string } | { kind: 'explain'; why: ExplainedWhy; explanation: string };

export interface PlanInput {
  gaps: readonly CapabilityGap[];
  workbenchProject: string;
  protectedProject: boolean;
  agents: readonly RerouteAgent[];
  tried?: ReadonlySet<string>;
}

const HUMAN_REASONS: readonly CapabilityReason[] = ['needs_kevins_mac'];
const POLICY_REASONS: readonly CapabilityReason[] = ['code_in_docs_project', 'no_deploy'];

function isRoutable(reason: CapabilityReason): reason is RoutableReason {
  return (ROUTABLE_REASONS as readonly CapabilityReason[]).includes(reason);
}

function explain(why: ExplainedWhy, lead: string, gaps: readonly CapabilityGap[]): ReroutePlan {
  return { kind: 'explain', why, explanation: `${lead} Next step: ${gaps.map((gap) => gap.remedy).join('; ')}.` };
}

function agentProblem(agent: RerouteAgent, reasons: readonly RoutableReason[], input: PlanInput): string | undefined {
  const missing = reasons.filter((reason) => !agent.handles.includes(reason));
  if (missing.length > 0) return `${agent.name} is not set up for ${missing.join(', ')}`;
  if (!agent.workbenchProjects.includes(input.workbenchProject)) return `${agent.name} has no permission for project ${input.workbenchProject}`;
  if (!agent.workbenchWrite) return `${agent.name} is not trusted to write to Workbench`;
  return input.tried?.has(agent.name) === true ? `${agent.name} already had this ticket and gave it back` : undefined;
}

export function planReroute(input: PlanInput): ReroutePlan {
  const { gaps } = input;
  const reasons = gaps.map((gap) => gap.reason);
  if (input.protectedProject) return explain('protected_project', 'This is a protected project, so its tickets are never handed to another agent automatically.', gaps);
  if (reasons.some((reason) => HUMAN_REASONS.includes(reason))) return explain('human_step', 'Part of this needs hands on Kevin\'s Mac, which no agent is given automatically.', gaps);
  if (reasons.some((reason) => POLICY_REASONS.includes(reason))) return explain('policy', 'The project\'s own rules refuse this work, and a hand-off must not get around them.', gaps);
  const routable = reasons.filter(isRoutable);
  if (routable.length === 0 || routable.length !== reasons.length) return explain('not_transferable', 'Another agent would lack the same thing.', gaps);
  const problems = input.agents.map((agent) => ({ agent, problem: agentProblem(agent, routable, input) }));
  const eligible = problems.find((entry) => entry.problem === undefined);
  if (eligible !== undefined) return { kind: 'route', agent: eligible.agent.name };
  const checked = problems.length === 0 ? 'No agent is set up to take hand-offs.' : `No agent may take it: ${problems.map((entry) => entry.problem).join('; ')}.`;
  return explain('no_authorized_agent', checked, gaps);
}
