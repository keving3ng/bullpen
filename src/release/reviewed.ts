import { createHash, randomBytes } from 'node:crypto';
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
import { readResult } from '../read-result.js';
import { appendEvent } from '../store/events.js';
import { activeHold } from '../store/holds.js';
import type { Redactor } from '../store/redact.js';
import { hasTrustedCreator, hasTrustedText } from '../trusted-start.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { handUnconfirmedToReview, sendBackHeld, waitsOnRelease } from './close.js';
import type { CloseDeps, CloseOutcome } from './close.js';
import { recordLive } from './live-record.js';
import { openCheckout, removeCheckouts } from './reviewed-checkout.js';
import type { Checkout, CheckoutOptions } from './reviewed-checkout.js';
import type { LiveRelease, Manta } from './reviewed-manta.js';
import { isProven, lastEntry, objectionsTo, REVIEWED_STAGE, settledHead, storedRetry } from './reviewed-store.js';
import type { Entry, Passed, Retry } from './reviewed-store.js';
import { MAX_REWORK_RUNS, recordRework, reworkRuns } from './rework.js';

const ACTOR = 'release';
export const RELEASE_MANTA_AGENT = 'bullpen-release';
const RETRY_MS = 60 * 60 * 1000;
const MAX_RETRY_MS = 24 * RETRY_MS;
const FAILURES_BEFORE_TICKET = 3;
const MAX_OBJECTIONS_PER_COMMIT = 3;
const REVIEW_PRIORITY = 1;
const FINDING_PRIORITY = 2;
const FINDING_LABEL = 'release-finding';
const FINDING_TITLE_CHARS = 120;
const RELEASE_ID_BYTES = 8;
const MAX_TICKET_TEXT_CHARS = 6000;
const MAX_ACCEPTANCE_CHARS = 40_000;
const MAX_DECISIONS_CHARS = 20_000;
const MAX_REASON_CHARS = 4000;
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
  requiresReleaseUsers: boolean;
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

export function applyReleaseProofs(db: DatabaseSync, projects: readonly ProjectConfig[]): void {
  for (const project of projects.filter(isReleaseReviewCandidate)) {
    if (isProven(db, project.name)) markReleaseProven(project);
  }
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

interface Change extends Passed {
  commitLines: string[];
  related: ReleaseTickets;
}

function credentialOf(auth: ClaudeAuth): { key: string; value: string } {
  if (auth.kind === 'oauth') return { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: auth.token };
  if (auth.kind === 'api_key') return { key: 'ANTHROPIC_API_KEY', value: auth.key };
  return { key: 'ANTHROPIC_AUTH_TOKEN', value: auth.token };
}

function findingLine(finding: ReviewVerdict['findings'][number]): string {
  return `${finding.severity}: ${finding.file}${finding.line === undefined ? '' : `:${finding.line}`}: ${finding.text}`;
}

function digestOf(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function backoffMs(failures: number): number {
  return Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
}

function objectionOf(review: ReviewVerdict): string {
  const findings = review.findings.filter((finding) => finding.blocking).map(findingLine);
  return [...findings, ...(review.needsKevin === undefined ? [] : [review.needsKevin])].join('\n');
}

export class ReviewedReleaseJob {
  private busy: Promise<void> | undefined;
  private swept = false;
  private retry: Retry | undefined;
  private readonly heads = new Map<string, string>();
  private readonly rechecks = new Map<string, number>();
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
      this.retry = storedRetry(this.deps.db, project.name);
      if (!(await this.stillWaits(project, this.retry))) await this.tryRelease(project);
    }
  }

  private async tryRelease(project: ProjectConfig): Promise<void> {
    try {
      await this.releaseProject(project);
    } catch (error) {
      const message = cutCredentialShapes(this.deps.redactor.redact(errorMessage(error)));
      if (this.abort.signal.aborted) this.event('error', project, { message: `stopped with Bullpen, so it is not counted as a failure: ${message}` });
      else await this.failed(project, message);
    }
  }

  private async stillWaits(project: ProjectConfig, retry: Retry | undefined): Promise<boolean> {
    if (retry === undefined || this.deps.now().getTime() >= retry.retryAt) return false;
    if (!isReviewedRelease(project) || retry.head === undefined) return true;
    const main = await readResult(() => this.deps.supervisor.remoteMain(project.name));
    if (main.read) return main.value === retry.head;
    this.event('error', project, { message: `main could not be read while a release waits, so the wait goes on: ${errorMessage(main.error)}` });
    return true;
  }

  private retryAfter(project: ProjectConfig, wait: number, failures: number): Retry {
    return { retryAt: this.deps.now().getTime() + wait, head: this.heads.get(project.name) ?? this.retry?.head, failures };
  }

  private failuresNow(): number {
    return (this.retry?.failures ?? 0) + 1;
  }

  private async failed(project: ProjectConfig, message: string): Promise<void> {
    const failures = this.failuresNow();
    const retry = this.retryAfter(project, backoffMs(failures), failures);
    if (!isReviewedRelease(project)) {
      this.event('error', project, { message: `Bullpen has not proven it can release this service, so coding runs still release it themselves: ${message}`, ...retry });
      return;
    }
    this.event('error', project, { message, ...retry });
    if (failures >= FAILURES_BEFORE_TICKET) await this.fileStuck(project, message, failures);
  }

  private async fileStuck(project: ProjectConfig, message: string, failures: number): Promise<void> {
    const reason = `Bullpen releases ${project.name} itself, and its last ${failures} tries failed, so nothing merged since the live release is live. It keeps trying, and tries at once when main changes.\nLast error: ${message.slice(0, MAX_REASON_CHARS)}`;
    try {
      await this.fileFinding(project, `stuck:${settledHead(this.deps.db, project.name) ?? 'never'}`, reason);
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
    const last = lastEntry(this.deps.db, project.name);
    const proven = isReviewedRelease(project);
    if (last?.head === head && last.state === 'objected' && !(await this.mayReviewAgain(project, last))) return;
    if (proven && last?.head === head && last.state === 'recorded') return;
    const releaseId = randomBytes(RELEASE_ID_BYTES).toString('hex');
    const live = await this.deps.manta.withCredential({ service, subject: releaseId }, (token) => this.deps.manta.live(service, token));
    if (!proven) await this.prove(project, service, releaseId, live, last);
    else if (live.commit === head) await this.recordLiveMain(project, releaseId, head, live, last);
    else await this.releaseMain(project, service, releaseId, live, last);
  }

  private async mayReviewAgain(project: ProjectConfig, objected: Entry): Promise<boolean> {
    const now = this.deps.now().getTime();
    if (now < (this.rechecks.get(project.name) ?? 0)) return false;
    this.rechecks.set(project.name, now + RETRY_MS);
    if (this.decisionsDigest(await this.ticketsOf(project, objected.reviewed ?? [])) !== objected.decisions) return true;
    const waiting: string[] = [];
    for (const id of objected.blamed ?? []) {
      if (waitsOnRelease(await this.deps.workbench.getTicketState(id))) waiting.push(id);
    }
    if (waiting.length === 0) return false;
    if (objectionsTo(this.deps.db, project.name, objected.head) < MAX_OBJECTIONS_PER_COMMIT) return true;
    for (const id of waiting) await sendBackHeld(this.closeDeps(project), id, `The release review turned ${objected.head} down ${MAX_OBJECTIONS_PER_COMMIT} times and nothing new was pushed, so it is not live:\n${objected.findings ?? ''}`);
    return false;
  }

  private decisionsDigest(related: ReleaseTickets): string {
    return digestOf(this.decisionLines(related));
  }

  private async recordLiveMain(project: ProjectConfig, releaseId: string, head: string, live: LiveRelease, last: Entry | undefined): Promise<void> {
    if (last?.head === head && last.state === 'passed') {
      await this.record(project, last, live.releaseId);
      return;
    }
    await this.withCheckout(project, releaseId, undefined, async (checkout, main) => {
      if (main === head) await this.record(project, await this.changeSince(project, checkout, [head], head), live.releaseId);
    });
  }

  private async prove(project: ProjectConfig, service: string, releaseId: string, live: LiveRelease, last: Entry | undefined): Promise<void> {
    const commit = live.commit;
    if (commit === undefined) {
      await this.releaseMain(project, service, releaseId, live, last);
      return;
    }
    await this.withCheckout(project, releaseId, commit, async (checkout) => {
      const mantaRelease = await this.deploy(project, { service, releaseId, checkout, anchor: undefined, force: true, replaces: live.releaseId, tickets: [] });
      this.proven(project, commit, mantaRelease);
    });
  }

  private proven(project: ProjectConfig, settled: string, mantaRelease: string): void {
    this.event('deploy', project, { proven: true, settled, release: mantaRelease });
    markReleaseProven(project);
  }

  private async releaseMain(project: ProjectConfig, service: string, releaseId: string, live: LiveRelease, last: Entry | undefined): Promise<void> {
    const knownLive = [live.commit, settledHead(this.deps.db, project.name), this.deps.basesWithoutLiveCommit.get(service)].filter((commit) => commit !== undefined);
    await this.withCheckout(project, releaseId, undefined, async (checkout, head) => {
      const change = await this.changeSince(project, checkout, knownLive, head);
      if (this.waits(project, change)) return;
      const passedBefore = last?.state === 'passed' && last.head === change.head && last.base === change.base;
      if (!passedBefore && !(await this.review(project, checkout, change))) return;
      await this.ship(project, { service, releaseId, checkout, replaces: live.releaseId }, change);
    });
  }

  private waits(project: ProjectConfig, change: Change): boolean {
    const held = this.heldAmong(change.related);
    if (held.length === 0 && change.commitLines.length > 0) return false;
    this.event('deploy', project, { ...(held.length > 0 ? { waits: 'held tickets', held } : { waits: 'nothing new on main' }), ...this.retryAfter(project, RETRY_MS, 0) });
    return true;
  }

  private async withCheckout(project: ProjectConfig, releaseId: string, commit: string | undefined, use: (checkout: Checkout, head: string) => Promise<void>): Promise<void> {
    if (this.deps.requiresReleaseUsers && (this.deps.checkout.user === undefined || this.deps.checkout.uploadUser === undefined)) throw new Error('the release users are not configured, so nothing can be built apart from coding runs');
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

  private async changeSince(project: ProjectConfig, checkout: Checkout, knownLive: readonly string[], head: string): Promise<Change> {
    const onMain = new Set((await checkout.git(['rev-list', 'HEAD'])).split('\n'));
    const base = knownLive.find((commit) => onMain.has(commit));
    if (base === undefined) throw new Error('no commit on main is known to be live, so there is no commit to review from');
    const settled = settledHead(this.deps.db, project.name);
    const reviewed = await commitsBetween(checkout, base, head);
    const unrecorded = settled === undefined || !onMain.has(settled) ? [] : await commitsBetween(checkout, settled, head);
    const covered = new Map([...unrecorded, ...reviewed].map((commit) => [commit.sha, commit.subject]));
    const prefix = ticketPrefixOf(project);
    const ticketsIn = (subjects: Iterable<string>): string[] => [...new Set([...subjects].flatMap((subject) => ticketsNamedBy(subject, prefix)))];
    return {
      base, head, covers: [...new Set([base, ...covered.keys()])], tickets: ticketsIn(covered.values()),
      commitLines: reviewed.map((commit) => `${commit.sha.slice(0, 8)} ${commit.subject}`),
      related: await this.ticketsOf(project, ticketsIn(reviewed.map((commit) => commit.subject))),
    };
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
      if (error instanceof WorkbenchError && error.status === 404) return undefined;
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
    this.enter(project, 'passed', change, { dependencyFiles, findings: verdict.findings.map(findingLine) });
    await this.fileAdvisory(project, change, verdict);
    return true;
  }

  private async fileAdvisory(project: ProjectConfig, change: Change, verdict: ReviewVerdict): Promise<void> {
    for (const finding of verdict.findings.filter((found) => found.severity === 'important' && !found.blocking)) {
      const line = cutCredentialShapes(this.deps.redactor.redact(findingLine(finding)));
      try {
        await this.deps.workbench.createTicket({
          projectId: project.workbenchProject,
          title: `Release reviewer note: ${line.replace(/\s+/g, ' ').slice(0, FINDING_TITLE_CHARS)}`,
          description: `The release reviewer found this in ${change.head}. It does not stop the release. Fix it, or close this with the reason it does not apply.\n\nFinding: ${line.slice(0, MAX_REASON_CHARS)}`,
          acceptance: '- The finding is fixed in the code, or this ticket says why it does not apply.',
          labels: [FINDING_LABEL],
          status: 'needs_spec',
          priority: FINDING_PRIORITY,
          idempotencyKey: `reviewed-release:${project.name}:${digestOf([change.head, line])}`,
        });
      } catch (error) {
        this.event('error', project, { message: `a finding that does not stop the release could not be filed: ${errorMessage(error)}`, finding: line });
      }
    }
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
    const blamed: string[] = [];
    for (const id of ids.filter((candidate) => change.related.tickets.has(candidate))) {
      if (await this.rework(project, id, change.head, findings, reason)) blamed.push(id);
    }
    if (blamed.length === 0) blamed.push(await this.fileFinding(project, digestOf([change.head, findings]), reason));
    this.rechecks.set(project.name, this.deps.now().getTime() + RETRY_MS);
    this.enter(project, 'objected', change, { findings, blamed, reviewed: change.related.ids, decisions: this.decisionsDigest(change.related) });
  }

  private closeDeps(project: ProjectConfig): CloseDeps {
    return {
      workbench: this.deps.workbench,
      isTrusted: (ticket) => this.deps.isTrusted(project, ticket),
      redact: (text) => this.deps.redactor.redact(text),
    };
  }

  private async rework(project: ProjectConfig, id: string, head: string, findings: string, reason: string): Promise<boolean> {
    const rerun = reworkRuns(this.deps.db, id) < MAX_REWORK_RUNS;
    if ((await sendBackHeld(this.closeDeps(project), id, reason, rerun)) !== 'sent') return false;
    recordRework(this.deps.db, this.deps.redactor, { ticket: id, release: head, project: project.name, rerun, findings });
    await this.deps.workbench.comment(id, reason);
    return true;
  }

  private async fileFinding(project: ProjectConfig, key: string, reason: string): Promise<string> {
    const filed = await this.deps.workbench.createTicket({
      projectId: project.workbenchProject,
      title: `Fix what keeps ${project.name} from being released`,
      description: reason,
      acceptance: 'main passes the release review and is released.',
      labels: [FINDING_LABEL],
      status: 'ready',
      priority: 1,
      idempotencyKey: `reviewed-release:${project.name}:${key}`,
    });
    return filed.id;
  }

  private async ship(project: ProjectConfig, built: Pick<Shipment, 'service' | 'releaseId' | 'checkout' | 'replaces'>, change: Change): Promise<void> {
    const anchor = change.related.ids.find((id) => change.related.trusted.has(id));
    const mantaRelease = await this.deploy(project, { ...built, anchor, force: false, tickets: change.related.ids });
    this.event('deploy', project, { released: change.head, release: mantaRelease });
    if (!isReviewedRelease(project)) this.proven(project, change.base, mantaRelease);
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
      return this.deps.manta.deploy({ service, token, buildJobId, sourceTask, releaseId, force, signal: this.abort.signal, beforeDeploy: () => this.startDeploy(project, shipment, token) });
    });
  }

  private async startDeploy(project: ProjectConfig, shipment: Shipment, token: string): Promise<void> {
    await this.requireStillWanted(project, shipment, token);
    this.event('deploy', project, { deploying: shipment.releaseId, ...this.retryAfter(project, backoffMs(this.failuresNow()), this.failuresNow()) });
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
    this.enter(project, 'recorded', passed, { release: mantaRelease });
    await this.handOpenTicketsToLeon(project, passed, mantaRelease);
  }

  private async handOpenTicketsToLeon(project: ProjectConfig, { head, tickets }: Passed, mantaRelease: string): Promise<void> {
    const outcome: CloseOutcome = { closed: [], skipped: [], failed: [] };
    const deps = { ...this.closeDeps(project), isHeld: (id: string): boolean => activeHold(this.deps.db, id, this.deps.now()) !== undefined };
    await handUnconfirmedToReview(deps, tickets, `${project.name} is live at ${head} (release ${mantaRelease}), but no second agent confirmed this ticket is finished, so it was not closed.`, outcome);
    if (outcome.failed.length > 0) this.event('error', project, { message: 'released tickets could not be handed to Leon', failed: outcome.failed });
  }

  private enter(project: ProjectConfig, state: Entry['state'], { head, base, covers, tickets }: Passed, extra: Record<string, unknown>): void {
    this.event('deploy', project, { state, head, base, covers, tickets, ...extra });
  }

  private event(kind: 'deploy' | 'error', project: ProjectConfig, payload: Record<string, unknown>): void {
    appendEvent(this.deps.db, this.deps.redactor, { actor: ACTOR, kind, project: project.name, payload: { stage: REVIEWED_STAGE, ...payload } });
  }
}

async function commitsBetween(checkout: Checkout, base: string, head: string): Promise<Array<{ sha: string; subject: string }>> {
  const log = await checkout.git(['log', '--reverse', '--format=%H%x00%s', `${base}..${head}`]);
  return log.split('\n').filter((line) => line !== '').map((line) => {
    const [sha = '', subject = ''] = line.split('\0');
    return { sha, subject };
  });
}

function isHeld(ticket: WorkbenchTicket | undefined): boolean {
  return ticket !== undefined && (ticket.kevinHeld === true || ticket.labelsUnreadable === true || hasWorkbenchHoldLabel(ticket.labels));
}

function removeBundle(bundle: SeedBundle): void {
  rmSync(bundle.dir, { recursive: true, force: true });
}
