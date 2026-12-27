import type { DatabaseSync } from 'node:sqlite';
import { guardedRunRefusal, prototypeRunRefusal, sandboxOf } from '../config.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { checkDispatch, getDirective, previewDispatch } from '../directives.js';
import type { Directive, GuardResult, HumanOnlyRefusal } from '../directives.js';
import { errorMessage } from '../errors.js';
import { refuseHeldTicket } from '../holds.js';
import type { Notice } from '../messaging/notifier.js';
import { refuseEditedPrototypeTicket } from '../prototypes/approval.js';
import { refusePrototypeStart } from '../prototypes/budget.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { areStartsPaused } from '../usage/live-limits.js';
import { currentRunCeiling } from '../usage/pacer.js';
import { githubAuthPauseReason, githubSecretsUsedBy, pauseCovers, pausedGithubSecrets } from './credential-pause.js';
import { DEPLOY_PAUSED, deployPauseOf } from './deploy-pause.js';
import { coordinatorAgent, runPaths } from './paths.js';

export const RELEASE_WAITING = 'release_waiting';
export const HUMAN_ONLY_UNREADABLE_REASON = 'ticket labels unreadable, so a human-only label cannot be ruled out';
const STARTS_PAUSED = 'starts_paused';
const STARTS_PAUSED_DETAIL = 'Kevin paused automatic starts (/pause); /resume lifts it';
const GITHUB_AUTH_PAUSED = 'github_auth_paused';
const HOLD_REFUSAL_LOG_MS = 30 * 60_000;
const HOLD_REFUSAL_KEYS_MAX = 500;

export interface EligibilityRequest {
  project: string;
  ticket: string;
  directiveId: number | undefined;
  priority: number;
  autonomous: boolean;
  approvedFingerprint?: string;
  usageOverride?: boolean;
}

export interface EventFields {
  project: string;
  ticket: string;
  payload: Record<string, unknown>;
}

export type BillingConfirmation<Billing> = { refuse: () => GuardResult } | { billing: Billing | undefined };

export type BillingAdmission<Billing> = { refuse: () => GuardResult } | { confirm: () => BillingConfirmation<Billing> };

export type Admission<Billing> =
  | { refused: GuardResult }
  | { refused?: undefined; ticket: WorkbenchTicket; confirmBilling: () => BillingConfirmation<Billing> };

export type Authorization<Billing, Credential> =
  | { refused: () => GuardResult }
  | {
      refused?: undefined;
      guard: GuardResult;
      target: { project: ProjectConfig; ticketId: string; directive: Directive };
      billing: Billing | undefined;
      credential: Credential;
    };

export interface DispatchEligibilityDeps<Billing> {
  db: DatabaseSync;
  redactor: Redactor;
  config: AppConfig;
  now: () => Date;
  notify: ((notice: Notice) => Promise<unknown>) | undefined;
  workbench: (agent: string) => Pick<WorkbenchClient, 'getTicket'>;
  dispatchHold: () => string | undefined;
  releaseHold: () => string | undefined;
  activeProjects: () => readonly ProjectConfig[];
  projectNamed: (name: string) => ProjectConfig;
  isCleaningWorkDir: (workDir: string) => boolean;
  admitBilling: (input: EligibilityRequest, request: { priority: number; auto: boolean }) => Promise<BillingAdmission<Billing>>;
  isProtectedProject: (project: ProjectConfig) => boolean;
  refuseHumanOnlyTicket: (ticket: WorkbenchTicket) => string | undefined;
  refuseWorkbenchHold: (ticket: WorkbenchTicket) => string | undefined;
  refuseDispatchHold: (ticket: WorkbenchTicket) => string | undefined;
  refuseSupervisedStart: (project: ProjectConfig, ticket: WorkbenchTicket) => string | undefined;
  refuseHeldProject: (ticket: WorkbenchTicket, project: ProjectConfig | undefined) => string | undefined;
  event: (kind: EventKind, fields: EventFields) => void;
}

interface AutomaticHold {
  reason: typeof RELEASE_WAITING | typeof STARTS_PAUSED;
  detail: string;
}

export class DispatchEligibility<Billing> {
  private readonly holdRefusalsLogged = new Map<string, number>();

  constructor(private readonly deps: DispatchEligibilityDeps<Billing>) {}

  async admit(input: EligibilityRequest): Promise<Admission<Billing>> {
    const request = { priority: input.priority, auto: input.autonomous };
    const held = refuseHeldTicket(this.deps.db, input.ticket, this.deps.now());
    if (held !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: held, ...request } });
      return { refused: { ok: false, reason: held } };
    }
    const hold = this.deps.dispatchHold();
    if (hold !== undefined) {
      this.logHoldRefusal(input, hold, request);
      return { refused: { ok: false, reason: 'healing_hold' } };
    }
    const automaticHold = this.automaticHold(input);
    if (automaticHold !== undefined) {
      this.logHoldRefusal(input, automaticHold.detail, request, automaticHold.reason);
      return { refused: { ok: false, reason: automaticHold.reason } };
    }
    const deployPause = input.autonomous ? await this.deployPause(input.project, input.ticket) : undefined;
    if (deployPause !== undefined) {
      this.logHoldRefusal(input, `Keg change request ${deployPause} is open`, request, DEPLOY_PAUSED);
      return { refused: { ok: false, reason: DEPLOY_PAUSED } };
    }
    const authPause = this.githubAuthRefusal(input);
    if (authPause !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: GITHUB_AUTH_PAUSED, detail: authPause, ...request } });
      return { refused: { ok: false, reason: GITHUB_AUTH_PAUSED } };
    }
    const requested = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    if (input.autonomous && input.approvedFingerprint === undefined && requested !== undefined && this.deps.isProtectedProject(requested)) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'start_unapproved', ...request } });
      return { refused: { ok: false, reason: 'start_unapproved' } };
    }
    const prototypeRefusal = input.autonomous && requested !== undefined
      ? refusePrototypeStart(this.deps.db, requested, input.ticket, this.activeProjectNames(), this.deps.config.projects)
      : undefined;
    if (prototypeRefusal !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'prototype_limit', detail: prototypeRefusal, ...request } });
      return { refused: { ok: false, reason: 'prototype_limit' } };
    }
    const billing = await this.deps.admitBilling(input, request);
    if ('refuse' in billing) return { refused: billing.refuse() };
    const knownProjects = this.deps.config.projects.map((project) => project.name);
    const preview = previewDispatch(this.deps.db, { ...input, knownProjects, runCeiling: currentRunCeiling(this.deps.db, new Date(), this.deps.config.runLimits) });
    if (!preview.ok) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: preview.reason, ...request } });
      return { refused: preview };
    }
    const guardedProject = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    const missingGuardedUser = guardedProject === undefined ? undefined : guardedRunRefusal(this.deps.config, guardedProject);
    if (missingGuardedUser !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'guarded_user_missing', detail: missingGuardedUser, ...request } });
      return { refused: { ok: false, reason: 'guarded_user_missing' } };
    }
    const missingPrototypeUser = guardedProject === undefined ? undefined : prototypeRunRefusal(this.deps.config, guardedProject);
    if (missingPrototypeUser !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'prototype_user_missing', detail: missingPrototypeUser, ...request } });
      return { refused: { ok: false, reason: 'prototype_user_missing' } };
    }
    if (this.guardedRunConflict(input.project)) return { refused: this.refuseGuardedConflict(input, request) };
    const labelRead = await this.humanOnlyRefusal(input, requested);
    if ('reason' in labelRead) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: labelRead.reason, detail: labelRead.detail, ...request } });
      return { refused: { ok: false, reason: labelRead.reason } };
    }
    return { ticket: labelRead.ticket, confirmBilling: billing.confirm };
  }

  authorize<Credential>(
    input: EligibilityRequest,
    admission: { ticket: WorkbenchTicket; confirmBilling: () => BillingConfirmation<Billing> },
    runId: string,
    credential: Credential | undefined,
  ): Authorization<Billing, Credential> {
    const request = { priority: input.priority, auto: input.autonomous };
    const knownProjects = this.deps.config.projects.map((project) => project.name);
    const guard = checkDispatch(this.deps.db, { ...input, knownProjects, runCeiling: currentRunCeiling(this.deps.db, new Date(), this.deps.config.runLimits) });
    if (!guard.ok) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: guard.reason, ...request } });
      return { refused: () => guard };
    }
    if (this.guardedRunConflict(input.project)) return { refused: () => this.refuseGuardedConflict(input, request) };
    if (credential === undefined) throw new Error(`project ${input.project} passed the dispatch guard without a Keg credential`);
    const target = { project: this.deps.projectNamed(input.project), ticketId: input.ticket, directive: this.directiveFor(guard.directiveId) };
    const workDir = runPaths(this.deps.config.dataDir, target.project.name, target.ticketId, runId, sandboxOf(target.project)).workDir;
    if (this.deps.isCleaningWorkDir(workDir)) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'repo_busy', detail: 'the self-check is removing a leftover work dir of this ticket', ...request } });
      return { refused: () => ({ ok: false, reason: 'repo_busy' }) };
    }
    const editedPrototype = input.autonomous ? refuseEditedPrototypeTicket(this.deps.db, admission.ticket) : undefined;
    if (editedPrototype !== undefined) {
      this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'prototype_limit', detail: editedPrototype, ...request } });
      return { refused: () => ({ ok: false, reason: 'prototype_limit' }) };
    }
    const lateRefusal = input.autonomous ? refusePrototypeStart(this.deps.db, target.project, input.ticket, this.activeProjectNames(), this.deps.config.projects) : undefined;
    if (lateRefusal !== undefined || this.guardedRunConflict(input.project)) return { refused: () => this.refuseGuardedConflict(input, request) };
    const lateHold = this.automaticHold(input);
    if (lateHold !== undefined) {
      this.logHoldRefusal(input, lateHold.detail, request, lateHold.reason);
      return { refused: () => ({ ok: false, reason: lateHold.reason }) };
    }
    const billing = admission.confirmBilling();
    if ('refuse' in billing) return { refused: billing.refuse };
    return { guard, target, billing: billing.billing, credential };
  }

  githubAuthRefusal(input: EligibilityRequest): string | undefined {
    const project = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    if (project === undefined) return undefined;
    if (!pauseCovers(pausedGithubSecrets(this.deps.db, this.deps.now()), githubSecretsUsedBy(project))) return undefined;
    return githubAuthPauseReason(this.deps.db, this.deps.now()) ?? 'GitHub rejected a token this project uses';
  }

  private guardedRunConflict(projectName: string): boolean {
    const active = this.deps.activeProjects();
    if (active.length === 0) return false;
    const project = this.deps.config.projects.find((candidate) => candidate.name === projectName);
    if (project !== undefined && sandboxOf(project) !== 'coord') return true;
    return active.some((running) => sandboxOf(running) !== 'coord');
  }

  private refuseGuardedConflict(input: EligibilityRequest, request: Record<string, unknown>): GuardResult {
    this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason: 'guarded_run_exclusive', ...request } });
    return { ok: false, reason: 'guarded_run_exclusive' };
  }

  private automaticHold(input: EligibilityRequest): AutomaticHold | undefined {
    if (!input.autonomous) return undefined;
    const release = this.deps.releaseHold();
    if (release !== undefined) return { reason: RELEASE_WAITING, detail: release };
    return areStartsPaused(this.deps.db) ? { reason: STARTS_PAUSED, detail: STARTS_PAUSED_DETAIL } : undefined;
  }

  private logHoldRefusal(input: EligibilityRequest, hold: string, request: Record<string, unknown>, reason: 'healing_hold' | AutomaticHold['reason'] | typeof DEPLOY_PAUSED = 'healing_hold'): void {
    const condition = hold.split(':', 1)[0] ?? hold;
    const key = `${input.project}:${input.ticket}:${reason}:${condition}`;
    const now = this.deps.now().getTime();
    const last = this.holdRefusalsLogged.get(key);
    if (last !== undefined && now - last < HOLD_REFUSAL_LOG_MS) return;
    if (this.holdRefusalsLogged.size > HOLD_REFUSAL_KEYS_MAX) this.holdRefusalsLogged.clear();
    this.holdRefusalsLogged.set(key, now);
    this.deps.event('refused', { project: input.project, ticket: input.ticket, payload: { reason, detail: hold, ...request } });
  }

  private activeProjectNames(): string[] {
    return this.deps.activeProjects().map((project) => project.name);
  }

  async deployPause(project: string, ticket: string): Promise<string | undefined> {
    const wb = this.deps.workbench(coordinatorAgent(project, ticket));
    return deployPauseOf({ db: this.deps.db, redactor: this.deps.redactor, notify: this.deps.notify, requestStatus: async (request) => (await wb.getTicket(request)).status }, project);
  }

  private directiveFor(id: number): Directive {
    const directive = getDirective(this.deps.db, id);
    if (directive === undefined) throw new Error(`directive ${id} passed the dispatch guard but does not exist`);
    return directive;
  }

  private async humanOnlyRefusal(input: EligibilityRequest, project: ProjectConfig | undefined): Promise<{ reason: HumanOnlyRefusal; detail: string } | { ticket: WorkbenchTicket }> {
    let ticket: WorkbenchTicket;
    try {
      ticket = await this.deps.workbench(coordinatorAgent(input.project, input.ticket)).getTicket(input.ticket);
    } catch (error) {
      return { reason: 'human_only_unreadable', detail: `${HUMAN_ONLY_UNREADABLE_REASON}: ${errorMessage(error)}` };
    }
    const humanOnly = this.deps.refuseHumanOnlyTicket(ticket);
    if (humanOnly !== undefined) return { reason: 'human_only', detail: humanOnly };
    const hold = this.deps.refuseWorkbenchHold(ticket);
    if (hold !== undefined) return { reason: 'workbench_hold', detail: hold };
    const initiativeHold = this.deps.refuseDispatchHold(ticket);
    if (initiativeHold !== undefined) return { reason: 'initiative_hold', detail: initiativeHold };
    const heldProject = this.deps.refuseHeldProject(ticket, project);
    if (heldProject !== undefined) return { reason: 'held_project', detail: heldProject };
    const supervised = input.autonomous && project ? this.deps.refuseSupervisedStart(project, ticket) : undefined;
    return supervised === undefined ? { ticket } : { reason: 'human_only', detail: supervised };
  }
}
