import type { DatabaseSync } from 'node:sqlite';
import { beckwithProjectOf } from './reporter/beckwith-projects.js';
import type { BeckwithTarget } from './reporter/beckwith.js';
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
import type { Redactor } from '../store/redact.js';
import type { Refusal } from '../store/refusals.js';
import { areStartsPaused } from '../usage/live-limits.js';
import { currentRunCeiling } from '../usage/pacer.js';
import { githubAuthPauseReason, githubSecretsUsedBy, pauseCovers, pausedGithubSecrets } from './credential-pause.js';
import { DEPLOY_PAUSED, deployPauseOf, type DeployPause } from './deploy-pause.js';
import { coordinatorAgent, runPaths } from './paths.js';

export const RELEASE_WAITING = 'release_waiting';
export const SHORT_TICKET_COMPLEXITY = 2;
export const HUMAN_ONLY_UNREADABLE_REASON = 'ticket labels unreadable, so a human-only label cannot be ruled out';
const STARTS_PAUSED = 'starts_paused';
const STARTS_PAUSED_DETAIL = 'Kevin paused automatic starts (/pause); /resume lifts it';
const GITHUB_AUTH_PAUSED = 'github_auth_paused';

export interface EligibilityRequest {
  project: string;
  ticket: string;
  directiveId: number | undefined;
  priority: number;
  autonomous: boolean;
  approvedFingerprint?: string;
  usageOverride?: boolean;
  beckwith?: BeckwithTarget | undefined;
}

export type DispatchRefusal = Pick<Refusal, 'project' | 'ticket'> & { payload: Refusal['payload'] & { auto: boolean } };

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
  releaseAdmitsShort: () => boolean;
  activeProjects: () => readonly ProjectConfig[];
  localActiveProjects: () => readonly ProjectConfig[];
  projectNamed: (name: string) => ProjectConfig;
  isCleaningWorkDir: (workDir: string) => boolean;
  admitBilling: (input: EligibilityRequest, request: { priority: number; auto: boolean }) => Promise<BillingAdmission<Billing>>;
  isProtectedProject: (project: ProjectConfig) => boolean;
  needsStartApproval: (project: ProjectConfig, ticket: WorkbenchTicket) => boolean;
  refuseHumanOnlyTicket: (ticket: WorkbenchTicket) => string | undefined;
  refuseWorkbenchHold: (ticket: WorkbenchTicket) => string | undefined;
  refuseDispatchHold: (ticket: WorkbenchTicket) => string | undefined;
  refuseSupervisedStart: (project: ProjectConfig, ticket: WorkbenchTicket) => string | undefined;
  refuseHeldProject: (ticket: WorkbenchTicket, project: ProjectConfig | undefined) => string | undefined;
  recordRefusal: (refusal: DispatchRefusal) => void;
}

interface AutomaticHold {
  reason: typeof RELEASE_WAITING | typeof STARTS_PAUSED;
  detail: string;
}

export class DispatchEligibility<Billing> {
  constructor(private readonly deps: DispatchEligibilityDeps<Billing>) {}

  async admit(input: EligibilityRequest): Promise<Admission<Billing>> {
    const request = { priority: input.priority, auto: input.autonomous };
    const held = refuseHeldTicket(this.deps.db, input.ticket, this.deps.now());
    if (held !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: held, ...request } });
      return { refused: { ok: false, reason: held } };
    }
    const hold = this.deps.dispatchHold();
    if (hold !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'healing_hold', detail: hold, ...request } });
      return { refused: { ok: false, reason: 'healing_hold' } };
    }
    const automaticHold = this.automaticHold(input, this.deps.releaseAdmitsShort());
    if (automaticHold !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: automaticHold.reason, detail: automaticHold.detail, ...request } });
      return { refused: { ok: false, reason: automaticHold.reason } };
    }
    const deployPause = input.autonomous ? await this.deployPause(input.project, input.ticket) : undefined;
    if (deployPause !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: DEPLOY_PAUSED, detail: deployPause.state === 'open' ? `Keg change request ${deployPause.request} is open` : `could not read whether Keg change request ${deployPause.request} is still open`, ...request } });
      return { refused: { ok: false, reason: DEPLOY_PAUSED } };
    }
    const authPause = this.githubAuthRefusal(input);
    if (authPause !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: GITHUB_AUTH_PAUSED, detail: authPause, ...request } });
      return { refused: { ok: false, reason: GITHUB_AUTH_PAUSED } };
    }
    const requested = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    if (input.autonomous && input.approvedFingerprint === undefined && requested !== undefined && requested.sideBranch !== true && this.deps.isProtectedProject(requested)) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'start_unapproved', ...request } });
      return { refused: { ok: false, reason: 'start_unapproved' } };
    }
    const prototypeRefusal = input.autonomous && requested !== undefined
      ? refusePrototypeStart(this.deps.db, requested, input.ticket, this.activeProjectNames(), this.deps.config.projects)
      : undefined;
    if (prototypeRefusal !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'prototype_limit', detail: prototypeRefusal, ...request } });
      return { refused: { ok: false, reason: 'prototype_limit' } };
    }
    const billing = await this.deps.admitBilling(input, request);
    if ('refuse' in billing) return { refused: billing.refuse() };
    const knownProjects = this.deps.config.projects.map((project) => project.name);
    const preview = previewDispatch(this.deps.db, { ...input, onBeckwith: input.beckwith !== undefined, knownProjects, runCeiling: currentRunCeiling(this.deps.db, new Date(), this.deps.config.runLimits) });
    if (!preview.ok) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: preview.reason, ...request } });
      return { refused: preview };
    }
    const guardedProject = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    const missingGuardedUser = guardedProject === undefined ? undefined : guardedRunRefusal(this.deps.config, guardedProject);
    if (missingGuardedUser !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'guarded_user_missing', detail: missingGuardedUser, ...request } });
      return { refused: { ok: false, reason: 'guarded_user_missing' } };
    }
    const missingPrototypeUser = guardedProject === undefined ? undefined : prototypeRunRefusal(this.deps.config, guardedProject);
    if (missingPrototypeUser !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'prototype_user_missing', detail: missingPrototypeUser, ...request } });
      return { refused: { ok: false, reason: 'prototype_user_missing' } };
    }
    if (this.guardedRunConflict(input)) return { refused: this.refuseGuardedConflict(input, request) };
    const labelRead = await this.humanOnlyRefusal(input, requested);
    if ('reason' in labelRead) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: labelRead.reason, detail: labelRead.detail, ...request } });
      return { refused: { ok: false, reason: labelRead.reason } };
    }
    if (input.autonomous && input.approvedFingerprint === undefined && requested?.sideBranch === true && this.deps.needsStartApproval(requested, labelRead.ticket)) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'start_unapproved', ...request } });
      return { refused: { ok: false, reason: 'start_unapproved' } };
    }
    const sizeHold = this.automaticHold(input, this.admitsShort(labelRead.ticket));
    if (sizeHold !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: sizeHold.reason, detail: sizeHold.detail, ...request } });
      return { refused: { ok: false, reason: sizeHold.reason } };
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
    const guard = checkDispatch(this.deps.db, { ...input, onBeckwith: input.beckwith !== undefined, knownProjects, runCeiling: currentRunCeiling(this.deps.db, new Date(), this.deps.config.runLimits) });
    if (!guard.ok) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: guard.reason, ...request } });
      return { refused: () => guard };
    }
    if (this.guardedRunConflict(input)) return { refused: () => this.refuseGuardedConflict(input, request) };
    if (credential === undefined) throw new Error(`project ${input.project} passed the dispatch guard without a Keg credential`);
    const named = this.deps.projectNamed(input.project);
    const target = { project: input.beckwith?.bullpenPushes === true ? beckwithProjectOf(named) : named, ticketId: input.ticket, directive: this.directiveFor(guard.directiveId) };
    const workDir = runPaths(this.deps.config.dataDir, target.project.name, target.ticketId, runId, sandboxOf(target.project), this.deps.config.coordSlotUidBase !== undefined).workDir;
    if (this.deps.isCleaningWorkDir(workDir)) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'repo_busy', detail: 'the self-check is removing a leftover work dir of this ticket', ...request } });
      return { refused: () => ({ ok: false, reason: 'repo_busy' }) };
    }
    const latePrototype = input.autonomous
      ? refuseEditedPrototypeTicket(this.deps.db, admission.ticket)
        ?? refusePrototypeStart(this.deps.db, target.project, input.ticket, this.activeProjectNames(), this.deps.config.projects)
      : undefined;
    if (latePrototype !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'prototype_limit', detail: latePrototype, ...request } });
      return { refused: () => ({ ok: false, reason: 'prototype_limit' }) };
    }
    if (this.guardedRunConflict(input)) return { refused: () => this.refuseGuardedConflict(input, request) };
    const lateHold = this.automaticHold(input, this.admitsShort(admission.ticket));
    if (lateHold !== undefined) {
      this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: lateHold.reason, detail: lateHold.detail, ...request } });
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

  private guardedRunConflict(input: EligibilityRequest): boolean {
    const active = this.deps.activeProjects();
    if (active.length === 0) return false;
    const project = this.deps.config.projects.find((candidate) => candidate.name === input.project);
    if (input.beckwith === undefined && project !== undefined && sandboxOf(project) !== 'coord') return true;
    return this.deps.localActiveProjects().some((running) => sandboxOf(running) !== 'coord');
  }

  private refuseGuardedConflict(input: EligibilityRequest, request: { priority: number; auto: boolean }): GuardResult {
    this.deps.recordRefusal({ project: input.project, ticket: input.ticket, payload: { reason: 'guarded_run_exclusive', ...request } });
    return { ok: false, reason: 'guarded_run_exclusive' };
  }

  private admitsShort(ticket: WorkbenchTicket): boolean {
    return ticket.complexity !== undefined && ticket.complexity <= SHORT_TICKET_COMPLEXITY && this.deps.releaseAdmitsShort();
  }

  private automaticHold(input: EligibilityRequest, passesRelease: boolean): AutomaticHold | undefined {
    if (!input.autonomous) return undefined;
    const release = passesRelease ? undefined : this.deps.releaseHold();
    if (release !== undefined) return { reason: RELEASE_WAITING, detail: release };
    return areStartsPaused(this.deps.db) ? { reason: STARTS_PAUSED, detail: STARTS_PAUSED_DETAIL } : undefined;
  }

  private activeProjectNames(): string[] {
    return this.deps.activeProjects().map((project) => project.name);
  }

  async deployPause(project: string, ticket: string): Promise<DeployPause | undefined> {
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
