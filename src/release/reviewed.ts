import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import type { LiveReleaseRecorder, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { WorkbenchError } from '../clients/workbench.js';
import { isReleaseReviewCandidate, isReviewedRelease, markReleaseProven, ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import type { ClaudeAuth } from '../coordinator/env.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { errorMessage } from '../errors.js';
import { joinedDecisionLines, kevinDecisionLines, unreadableDecisionsLine } from '../selfdeploy/kevin-decisions.js';
import { createReviewer } from '../selfdeploy/process.js';
import { blockedTickets, runReviewer } from '../selfdeploy/reviewer.js';
import type { ClaudeRunner, ReviewTicket, ReviewVerdict } from '../selfdeploy/reviewer.js';
import { fileTicketsOf, unreadableFiles } from '../selfdeploy/run.js';
import { ticketsNamedBy } from '../selfdeploy/scope-check.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { hasTrustedCreator, hasTrustedText } from '../trusted-start.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { sendBackHeld } from './close.js';
import { recordLive } from './live-record.js';
import { openCheckout, removeCheckouts } from './reviewed-checkout.js';
import type { Checkout, CheckoutOptions } from './reviewed-checkout.js';
import type { LiveRelease, Manta } from './reviewed-manta.js';
import { MAX_REWORK_RUNS, recordRework, reworkRuns } from './rework.js';

const STAGE = 'reviewed_release';
const ACTOR = 'release';
export const RELEASE_MANTA_AGENT = 'bullpen-release';
const RETRY_MS = 60 * 60 * 1000;
const MAX_RETRY_MS = 24 * RETRY_MS;
const FAILURES_BEFORE_TICKET = 3;
const REVIEW_PRIORITY = 1;
const RELEASE_ID_BYTES = 8;
const MAX_TICKET_TEXT_CHARS = 6000;
const MAX_ACCEPTANCE_CHARS = 40_000;
const MAX_DECISIONS_CHARS = 20_000;
const MAX_REASON_CHARS = 4000;
const HTTP_NOT_FOUND = 404;
const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv'];
const DEPENDENCY_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.npmrc|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Cargo\.(toml|lock)|go\.(mod|sum)|Dockerfile)$/;

export interface ReviewedReleaseDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  projects: readonly ProjectConfig[];
  kegUrl: string;
  basesWithoutLiveCommit: ReadonlyMap<string, string>;
  checkout: CheckoutOptions;
  requiresReleaseUser: boolean;
  supervisor: {
    remoteMain(projectName: string): Promise<string>;
    mainBundle(projectName: string): Promise<SeedBundle>;
    toolBundle(): Promise<SeedBundle>;
    autonomousClaudeAuth(priority: number, options: { skipWeeklyPace?: boolean; skipConcurrency?: boolean }): Promise<ClaudeAuth | undefined>;
  };
  manta: Manta;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'getTicketState' | 'updateTicket' | 'createTicket' | 'comment' | 'listProjects'>;
  recordLiveRelease: LiveReleaseRecorder;
  autonomyAllowed: () => Promise<boolean>;
  isTrusted: (project: ProjectConfig, ticket: WorkbenchTicket) => Promise<boolean>;
  reviewer?: (auth: ClaudeAuth, workRoot: string, signal: AbortSignal) => ClaudeRunner;
}

interface Passed {
  head: string;
  base: string;
  covers: string[];
}

export function applyReleaseProofs(db: DatabaseSync, projects: readonly ProjectConfig[]): void {
  const proof = db.prepare("SELECT 1 FROM events WHERE kind = 'deploy' AND project = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.proven') = 1 LIMIT 1");
  for (const project of projects.filter(isReleaseReviewCandidate)) {
    if (proof.get(project.name, STAGE) !== undefined) markReleaseProven(project);
  }
}

interface Retry {
  at: number;
  head: string | undefined;
  failures: number;
}

interface Entry extends Passed {
  state: 'passed' | 'objected' | 'recorded';
}

interface ReleaseTickets {
  ids: string[];
  tickets: Map<string, WorkbenchTicket>;
  trusted: Set<string>;
}

interface Shipment {
  service: string;
  releaseId: string;
  checkout: Checkout;
  anchor: string | undefined;
  force: boolean;
  replaces: string;
  tickets: readonly string[];
}

interface Change {
  base: string;
  head: string;
  covers: string[];
  commitLines: string[];
  related: ReleaseTickets;
}

function credentialOf(auth: ClaudeAuth): { key: string; value: string } {
  if (auth.kind === 'oauth') return { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: auth.token };
  if (auth.kind === 'api_key') return { key: 'ANTHROPIC_API_KEY', value: auth.key };
  return { key: 'ANTHROPIC_AUTH_TOKEN', value: auth.token };
}

function objectionOf(review: ReviewVerdict): string {
  const findings = review.findings
    .filter((finding) => finding.blocking)
    .map((finding) => `${finding.severity}: ${finding.file}${finding.line === undefined ? '' : `:${finding.line}`}: ${finding.text}`);
  return [...findings, ...(review.needsKevin === undefined ? [] : [review.needsKevin])].join('\n');
}

export class ReviewedReleaseJob {
  private busy: Promise<void> | undefined;
  private swept = false;
  private readonly retries = new Map<string, Retry>();
  private readonly heads = new Map<string, string>();
  private readonly seenLive = new Map<string, string>();
  private readonly abort = new AbortController();

  constructor(private readonly deps: ReviewedReleaseDeps) {}

  tick(): Promise<void> {
    this.busy ??= this.sweep().finally(() => {
      this.busy = undefined;
    });
    return Promise.resolve();
  }

  async whenIdle(): Promise<void> {
    await this.busy;
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.busy;
  }

  private async sweep(): Promise<void> {
    for (const project of this.deps.projects.filter(isReleaseReviewCandidate)) {
      if (this.abort.signal.aborted) return;
      const retry = this.retries.get(project.name);
      try {
        if (retry !== undefined && this.deps.now().getTime() < retry.at && !(await this.hasNewerMain(project, retry))) continue;
        await this.releaseProject(project);
        if (this.retries.get(project.name) === retry) this.retries.delete(project.name);
      } catch (error) {
        await this.failed(project, cutCredentialShapes(this.deps.redactor.redact(errorMessage(error))));
      }
    }
  }

  private async hasNewerMain(project: ProjectConfig, retry: Retry): Promise<boolean> {
    return isReviewedRelease(project) && retry.head !== undefined && (await this.deps.supervisor.remoteMain(project.name)) !== retry.head;
  }

  private retryAfter(project: ProjectConfig, wait: number, failures: number): void {
    this.retries.set(project.name, { at: this.deps.now().getTime() + wait, head: this.heads.get(project.name), failures });
  }

  private async failed(project: ProjectConfig, message: string): Promise<void> {
    const failures = (this.retries.get(project.name)?.failures ?? 0) + 1;
    this.retryAfter(project, Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS), failures);
    if (!isReviewedRelease(project)) {
      this.event('error', project, { message: `Bullpen has not proven it can release this service, so coding runs still release it themselves: ${message}`, failures });
      return;
    }
    this.event('error', project, { message, failures });
    if (failures === FAILURES_BEFORE_TICKET) await this.fileStuck(project, message, failures);
  }

  private async fileStuck(project: ProjectConfig, message: string, failures: number): Promise<void> {
    const reason = `Bullpen releases ${project.name} itself, and its last ${failures} tries failed, so nothing merged since the live release is live. It keeps trying, and tries at once when main changes.\nLast error: ${message.slice(0, MAX_REASON_CHARS)}`;
    try {
      await this.fileFinding(project, `stuck:${this.deps.now().toISOString()}`, reason);
    } catch (error) {
      this.event('error', project, { message: `the ticket about the failing release could not be filed: ${errorMessage(error)}` });
    }
  }

  private async releaseProject(project: ProjectConfig): Promise<void> {
    if (project.deploy.kind !== 'keg' || !(await this.deps.autonomyAllowed())) return;
    const service = project.deploy.kegService;
    if (!(await this.projectActive(project))) return;
    const head = await this.deps.supervisor.remoteMain(project.name);
    this.heads.set(project.name, head);
    const last = this.lastEntry(project);
    const proven = isReviewedRelease(project);
    if (last?.head === head && last.state === 'objected') return;
    if (proven && ((last?.head === head && last.state === 'recorded') || this.seenLive.get(project.name) === head)) return;
    const releaseId = randomBytes(RELEASE_ID_BYTES).toString('hex');
    const live = await this.deps.manta.withCredential({ service, subject: releaseId }, (token) => this.deps.manta.live(service, token));
    if (!proven) {
      await this.prove(project, service, releaseId, live, last);
      return;
    }
    if (live.commit === head) {
      if (last?.head === head) await this.record(project, last, live.releaseId);
      this.seenLive.set(project.name, head);
      return;
    }
    if (live.commit === undefined) throw new Error('Manta records no commit for the live release');
    await this.releaseMain(project, service, releaseId, { commit: live.commit, releaseId: live.releaseId }, last);
  }

  private async prove(project: ProjectConfig, service: string, releaseId: string, live: LiveRelease, last: Entry | undefined): Promise<void> {
    const commit = live.commit;
    if (commit === undefined) {
      const base = this.deps.basesWithoutLiveCommit.get(service);
      if (base === undefined) throw new Error('Manta records no commit for the live release, and there is no commit to review from');
      await this.releaseMain(project, service, releaseId, { commit: base, releaseId: live.releaseId }, last);
      return;
    }
    await this.withCheckout(project, releaseId, commit, async (checkout) => {
      const mantaRelease = await this.deploy(project, { service, releaseId, checkout, anchor: undefined, force: true, replaces: live.releaseId, tickets: [] });
      this.proven(project, commit, mantaRelease);
    });
  }

  private proven(project: ProjectConfig, commit: string, mantaRelease: string): void {
    this.event('deploy', project, { proven: true, commit, release: mantaRelease });
    markReleaseProven(project);
  }

  private async releaseMain(project: ProjectConfig, service: string, releaseId: string, from: { commit: string; releaseId: string }, last: Entry | undefined): Promise<void> {
    await this.withCheckout(project, releaseId, undefined, async (checkout, head) => {
      const change = await this.changeSince(project, checkout, from.commit, head);
      if (change === undefined) return;
      const passedBefore = last?.state === 'passed' && last.head === change.head && last.base === change.base;
      if (!passedBefore && !(await this.review(project, checkout, change))) return;
      await this.ship(project, { service, releaseId, checkout, replaces: from.releaseId }, change);
    });
  }

  private async withCheckout(project: ProjectConfig, releaseId: string, commit: string | undefined, use: (checkout: Checkout, head: string) => Promise<void>): Promise<void> {
    if (this.deps.requiresReleaseUser && this.deps.checkout.user === undefined) throw new Error('no release user is configured, so nothing can be built apart from coding runs');
    if (!this.swept) removeCheckouts(this.deps.checkout.dataDir);
    this.swept = true;
    const bundles: SeedBundle[] = [];
    let checkout: Checkout | undefined;
    try {
      const main = await this.deps.supervisor.mainBundle(project.name);
      bundles.push(main);
      const tool = await this.deps.supervisor.toolBundle();
      bundles.push(tool);
      checkout = await openCheckout(this.deps.checkout, releaseId, { main, tool, ...(commit === undefined ? {} : { commit }) }, this.abort.signal);
      await use(checkout, main.commit);
    } finally {
      checkout?.remove();
      for (const bundle of bundles) removeBundle(bundle);
    }
  }

  private async changeSince(project: ProjectConfig, checkout: Checkout, base: string, head: string): Promise<Change | undefined> {
    await checkout.git(['cat-file', '-e', `${base}^{commit}`]);
    const log = await checkout.git(['log', '--reverse', '--format=%H%x00%s', `${base}..${head}`]);
    const commits = log.split('\n').filter((line) => line !== '').map((line) => {
      const [sha = '', subject = ''] = line.split('\0');
      return { sha, subject };
    });
    const prefix = ticketPrefixOf(project);
    const ids = [...new Set(commits.flatMap((commit) => ticketsNamedBy(commit.subject, prefix)))];
    const related = await this.ticketsOf(project, ids);
    const held = this.heldAmong(related);
    if (held.length > 0) {
      this.retryAfter(project, RETRY_MS, 0);
      this.event('deploy', project, { waits: 'held tickets', held });
      return undefined;
    }
    return { base, head, covers: [base, ...commits.map((commit) => commit.sha)], commitLines: commits.map((commit) => `${commit.sha.slice(0, 8)} ${commit.subject}`), related };
  }

  private async ticketsOf(project: ProjectConfig, ids: string[]): Promise<ReleaseTickets> {
    const tickets = new Map<string, WorkbenchTicket>();
    const trusted = new Set<string>();
    for (const id of ids) {
      const ticket = await this.readTicket(id);
      if (ticket === undefined) continue;
      tickets.set(id, ticket);
      if (await this.deps.isTrusted(project, ticket)) trusted.add(id);
    }
    return { ids, tickets, trusted };
  }

  private async readTicket(id: string): Promise<WorkbenchTicket | undefined> {
    try {
      return await this.deps.workbench.getTicket(id);
    } catch (error) {
      if (error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND) return undefined;
      throw error;
    }
  }

  private reviewTicket(project: ProjectConfig, change: Change, dependencyFiles: string[]): ReviewTicket {
    const { ids, tickets, trusted } = change.related;
    const texts = ids.flatMap((id) => {
      const ticket = tickets.get(id);
      if (ticket === undefined || !trusted.has(id)) return [`${id} (not a trusted ticket: its text is not shown)`];
      const body = hasTrustedText(ticket) ? `\nDescription:\n${ticket.description}\nAcceptance:\n${ticket.acceptance}` : '';
      return [this.deps.redactor.redact(`${id}: ${ticket.title}${body}`).slice(0, MAX_TICKET_TEXT_CHARS)];
    });
    return {
      id: ids[0] ?? project.name,
      title: `Release of ${project.name}`,
      acceptance: texts.join('\n\n').slice(0, MAX_ACCEPTANCE_CHARS),
      commits: change.commitLines.join('\n'),
      approvals: joinedDecisionLines(this.decisionLines(change.related), MAX_DECISIONS_CHARS),
      service: project.name,
      dependencyFiles,
    };
  }

  private decisionLines({ ids, tickets }: ReleaseTickets): string[] {
    return ids.flatMap((id) => {
      const ticket = tickets.get(id);
      return ticket === undefined ? [unreadableDecisionsLine(id)] : kevinDecisionLines(id, ticket, hasTrustedCreator(ticket) && hasTrustedText(ticket), (text) => this.deps.redactor.redact(text));
    });
  }

  private async review(project: ProjectConfig, checkout: Checkout, change: Change): Promise<boolean> {
    const range = `${change.base}..HEAD`;
    const files = (await checkout.git(['diff', range, ...DIFF_FLAGS, '--name-only'])).split('\n').filter((line) => line !== '');
    const unreadable = await unreadableFiles(checkout.git, change.base);
    if (unreadable.length > 0) {
      await this.sendBack(project, change, change.related.ids, `the reviewer cannot read these changed files: ${unreadable.join(', ')}`);
      return false;
    }
    const auth = await this.deps.supervisor.autonomousClaudeAuth(REVIEW_PRIORITY, { skipWeeklyPace: true, skipConcurrency: true });
    if (auth === undefined) throw new Error('no usage is left for the release review');
    const dependencyFiles = files.filter((file) => DEPENDENCY_FILE.test(file));
    const diff = await checkout.git(['diff', range, ...DIFF_FLAGS]);
    const fileTickets = await fileTicketsOf(checkout, change.base, change.related.ids[0] ?? `${ticketPrefixOf(project)}-0`);
    const verdict = await runReviewer(diff, this.reviewTicket(project, change, dependencyFiles), this.reviewerFor(auth, checkout.dir), fileTickets);
    if (verdict.verdict === 'not_run' || verdict.reviewedFiles?.length !== files.length) {
      throw new Error(`the reviewer did not read the whole change: ${verdict.notRun ?? 'files are missing'}`);
    }
    if (verdict.verdict === 'block' || verdict.needsKevin !== undefined) {
      await this.sendBack(project, change, blockedTickets(verdict, change.related.ids) ?? change.related.ids, objectionOf(verdict));
      return false;
    }
    this.enter(project, { state: 'passed', head: change.head, base: change.base, covers: change.covers }, { dependencyFiles });
    return true;
  }

  private reviewerFor(auth: ClaudeAuth, workRoot: string): ClaudeRunner {
    if (this.deps.reviewer !== undefined) return this.deps.reviewer(auth, workRoot, this.abort.signal);
    const credential = credentialOf(auth);
    const source = { PATH: process.env['PATH'], [credential.key]: credential.value };
    return createReviewer({ source, register: (value) => this.deps.redactor.register(value), signal: this.abort.signal, workRoot }).run;
  }

  private async sendBack(project: ProjectConfig, change: Change, ids: readonly string[], objection: string): Promise<void> {
    const findings = cutCredentialShapes(this.deps.redactor.redact(objection)).slice(0, MAX_REASON_CHARS);
    const reason = `The release review turned this change down, so it is not live:\n${findings}`;
    let sent = 0;
    for (const id of ids.filter((candidate) => change.related.tickets.has(candidate))) {
      if (await this.rework(project, id, change.head, findings, reason)) sent += 1;
    }
    if (sent === 0) await this.fileFinding(project, change.head, reason);
    this.enter(project, { state: 'objected', head: change.head, base: change.base, covers: change.covers }, { findings });
  }

  private async rework(project: ProjectConfig, id: string, head: string, findings: string, reason: string): Promise<boolean> {
    const deps = {
      workbench: this.deps.workbench,
      isTrusted: (ticket: WorkbenchTicket): Promise<boolean> => this.deps.isTrusted(project, ticket),
      redact: (text: string): string => this.deps.redactor.redact(text),
    };
    const rerun = reworkRuns(this.deps.db, id) < MAX_REWORK_RUNS;
    if ((await sendBackHeld(deps, id, reason, rerun)) !== 'sent') return false;
    recordRework(this.deps.db, this.deps.redactor, { ticket: id, release: head, project: project.name, rerun, findings });
    await this.deps.workbench.comment(id, reason);
    return true;
  }

  private async fileFinding(project: ProjectConfig, key: string, reason: string): Promise<void> {
    await this.deps.workbench.createTicket({
      projectId: project.workbenchProject,
      title: `Fix what keeps ${project.name} from being released`,
      description: reason,
      acceptance: 'main passes the release review and is released.',
      labels: ['release-finding'],
      status: 'ready',
      priority: 1,
      idempotencyKey: `reviewed-release:${project.name}:${key}`,
    });
  }

  private async ship(project: ProjectConfig, built: Pick<Shipment, 'service' | 'releaseId' | 'checkout' | 'replaces'>, change: Change): Promise<void> {
    const anchor = change.related.ids.find((id) => change.related.trusted.has(id));
    const mantaRelease = await this.deploy(project, { ...built, anchor, force: false, tickets: change.related.ids });
    this.event('deploy', project, { released: change.head, release: mantaRelease });
    if (!isReviewedRelease(project)) this.proven(project, change.head, mantaRelease);
    await this.record(project, change, mantaRelease);
  }

  private async deploy(project: ProjectConfig, shipment: Shipment): Promise<string> {
    const { service, releaseId, checkout, anchor, force } = shipment;
    await checkout.prepare();
    const sourceTask = anchor ?? '';
    const request = { service, subject: releaseId, ...(anchor === undefined ? {} : { workbenchTaskId: anchor }) };
    return this.deps.manta.withCredential(request, async (token) => {
      const redact = (text: string): string => this.deps.redactor.redact(text);
      const buildJobId = await checkout.upload({ service, token, kegUrl: this.deps.kegUrl, agent: RELEASE_MANTA_AGENT, sourceTask, releaseId, redact });
      return this.deps.manta.deploy({ service, token, buildJobId, sourceTask, releaseId, force, signal: this.abort.signal, beforeDeploy: () => this.requireStillWanted(project, shipment, token) });
    });
  }

  private async requireStillWanted(project: ProjectConfig, { service, replaces, tickets }: Shipment, token: string): Promise<void> {
    if (!(await this.deps.autonomyAllowed()) || !(await this.projectActive(project))) throw new Error('releases were stopped while this one was being built');
    const held = this.heldAmong(await this.ticketsOf(project, [...tickets]));
    if (held.length > 0) throw new Error(`a ticket was held while this release was being built: ${held.join(', ')}`);
    if ((await this.deps.manta.live(service, token)).releaseId !== replaces) throw new Error('the live release changed while this one was being built');
  }

  private heldAmong({ ids, tickets }: ReleaseTickets): string[] {
    return ids.filter((id) => isHeld(tickets.get(id)) || activeHold(this.deps.db, id, this.deps.now()) !== undefined);
  }

  private async projectActive(project: ProjectConfig): Promise<boolean> {
    const status = (await this.deps.workbench.listProjects()).find((candidate) => candidate.id === project.workbenchProject)?.status;
    return status === undefined || status === 'active';
  }

  private async record(project: ProjectConfig, passed: Passed, mantaRelease: string): Promise<void> {
    const outcome = await recordLive(this.deps.recordLiveRelease, {
      projectId: project.workbenchProject, releaseId: mantaRelease, commit: passed.head, shipped: passed.covers, confirmed: undefined,
    });
    if (outcome.state !== 'recorded') throw new Error(`Workbench did not record the live release: ${outcome.message}`);
    this.enter(project, { state: 'recorded', head: passed.head, base: passed.base, covers: passed.covers }, { release: mantaRelease });
  }

  private lastEntry(project: ProjectConfig): Entry | undefined {
    const row = this.deps.db
      .prepare("SELECT payload FROM events WHERE kind = 'deploy' AND project = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.state') IS NOT NULL ORDER BY id DESC LIMIT 1")
      .get(project.name, STAGE);
    return row === undefined ? undefined : (JSON.parse(String(row['payload'])) as Entry);
  }

  private enter(project: ProjectConfig, entry: Entry, extra: Record<string, unknown>): void {
    this.event('deploy', project, { ...entry, ...extra });
  }

  private event(kind: 'deploy' | 'error', project: ProjectConfig, payload: Record<string, unknown>): void {
    appendEvent(this.deps.db, this.deps.redactor, { actor: ACTOR, kind, project: project.name, payload: { stage: STAGE, ...payload } });
  }
}

function isHeld(ticket: WorkbenchTicket | undefined): boolean {
  return ticket !== undefined && (ticket.kevinHeld === true || ticket.labelsUnreadable === true || hasWorkbenchHoldLabel(ticket.labels));
}

function removeBundle(bundle: SeedBundle): void {
  rmSync(bundle.dir, { recursive: true, force: true });
}
