/**
 * BULLPEN-163: ship continuously. On every heartbeat, when origin/main has commits Keg has not released (the commit of
 * Keg's newest bullpen release differs from main, or Keg recorded none), the release job runs the gated self-deploy of
 * main HEAD once, batching every Bullpen ticket the unreleased commits name:
 * - at most one release is open (table `self_releases`), and none starts or submits while a run of any project is active
 *   (BULLPEN-191: the restart would interrupt them all; while it waits, `holdReason` holds new automatic starts so the
 *   queue drains, see RELEASE_WAIT_LIMIT_MS for a long wait), while Keg has a self-deploy in flight or would refuse for its rate limits, before a deferred release's retry time, or for a head
 *   whose release already ended for good (failed, rejected or live): a failure waits for main to move;
 * - it runs on the Claude credential an autonomous start may use now (subscription, else API credit), or not at all;
 * - Keg's provenance names one ticket: the oldest unreleased one that is a Bullpen ticket filed by a trusted creator,
 *   unless an untrusted ticket ships too: then that one, so Keg classifies the release protected and Kevin taps it.
 *   No trusted ticket at all: one notice per main commit, nothing deployed;
 * - the self-deploy is `npm run self-deploy` itself (tests, reviewer, Keg), run as coord in a fresh workspace
 *   (workspace.ts) with the other tickets in BULLPEN_SELF_DEPLOY_ALSO, so its scope check passes;
 * - Keg decides the outcome, read with the minter token: succeeded with a passed watch closes the shipped tickets that
 *   wait on it (close.ts, retried on later beats a bounded number of times); waiting for Kevin's tap tells him once per
 *   self-deploy, listing the tickets; a failure leaves the tickets and tells him once per main commit.
 * - BULLPEN-208: Keg and Kevin get plain sentences (what each ticket changes and why, why they ship together), written
 *   by `npm run self-deploy` from each ticket's plain summary (plain-notes.ts); the approval and live notices reuse
 *   them. A minor finding is never shown to Kevin: it is filed as a ticket linked to the ticket that caused it.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { sleepUnlessAborted } from '../async.js';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { LiveReleaseRecorder, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { noticeRecorded } from '../coordinator/awaiting-deploy.js';
import { envSafe, MAX_TICKET_TITLE_ENV_CHARS } from '../coordinator/env.js';
import type { ClaudeAuth } from '../coordinator/env.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import type { SelfDeployRecord } from '../coordinator/self-deploy-record.js';
import { MAX_RUN_MS } from '../coordinator/supervisor.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { errorMessage } from '../errors.js';
import { askButtons } from '../messaging/ask-buttons.js';
import type { MessageId } from '../messaging/message-catalog.js';
import type { Notice } from '../messaging/notifier.js';
import { KEG_STAMP_BOT, KEG_STAMP_BOT_URL, parkNoticeRef } from '../messaging/self-deploy-notices.js';
import { FAILED_STATES, failureReason, PENDING_APPROVAL, SUCCEEDED } from '../selfdeploy/await-outcome.js';
import { BLOCKED_TICKETS_PREFIX, EXIT_CHANGE_REFUSED, EXIT_KEG_BUSY, KEG_BUSY_CODES } from '../selfdeploy/run.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import { KegError } from '../clients/keg.js';
import type { PacerDecision } from '../usage/pacer.js';
import { notesLines, plainProblem, RELEASE_PLAIN_ENV, UNWRITTEN_SENTENCE, UNWRITTEN_TOGETHER } from '../selfdeploy/plain-notes.js';
import type { ReleaseNotes, ReleaseTicketInput } from '../selfdeploy/plain-notes.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import { appendEvent } from '../store/events.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { closeShippedTickets, sendBackHeld, UNTRUSTED_SKIP } from './close.js';
import type { HeldResult } from './close.js';
import type { CloseOutcome } from './close.js';
import { recordSelfDeploys } from './approval-rate.js';
import type { MainCommit } from './history.js';
import { chooseAnchor, decidedByKeg, KEG_VERDICT_STATES, kegReadiness, releaseTickets, releaseTitle, revertedTickets } from './plan.js';
import { unknownTicketNotice } from './unknown-notice.js';
import { recordLive } from './live-record.js';
import { activeHold } from '../store/holds.js';
import { countCloseAttempt, deferredTriesOf, endRelease, finalReleaseOf, latestReleaseSince, insertRelease, markSubmitted, newestRefusedId, openRelease, blamedFor, liveCandidateOf, recordCandidate, recordHeld, recordFinal, recordFindings, refusedReleases, retryAfter, setCredentialId } from './store.js';
import type { CandidateRecord, EndedReleaseState, ReleaseRow, StoredFinding } from './store.js';
import { releasePaths } from './workspace.js';
import type { ReleaseRunInput, ReleaseRunOutcome } from './workspace.js';
import { recordReviewerBlock } from './block-event.js';
import { JOIN_SUBJECT } from './candidate.js';
import type { Candidate } from './candidate.js';
import { endReleaseNow, readReleaseNow, setReleaseNowStatus, startReleaseNow } from './now-store.js';
import type { ReleaseNowRequest } from './now-store.js';
import { NOTHING_TO_CONFIRM_REPLY, UrgentStop } from './urgent-stop.js';
import type { RunStopper } from './urgent-stop.js';
import type { ShipRequest } from '../ship-command.js';
import { releaseNowStatus, usageWaitOf } from './now-status.js';
import type { NothingToShip, ReleaseNowStatus, UsageDenial, UsageWait } from './now-status.js';
import { releaseApproval, untrustedRecommendation } from '../messaging/kevin-format.js';
import { MAX_REASON_CHARS } from '../selfdeploy/review-record.js';
import type { ReleaseReview } from '../selfdeploy/review-record.js';

/**
 * Only ever a reason to wait. The recorded verdict is written by the release run itself, so a clean one is never
 * grounds to advise approving; an objection is still passed on.
 */
function adviceOf(row: ReleaseRow): { recommendation?: string } {
  const recommendation = releaseRecommendation(row);
  return recommendation === undefined ? {} : { recommendation };
}

function releaseRecommendation(row: ReleaseRow): string | undefined {
  if (row.untrusted.length > 0) return untrustedRecommendation(row.untrusted, KEG_STAMP_BOT);
  return row.review?.clean === false ? 'waiting: the review objected.' : undefined;
}

/** What changes, in one line: why the changes go together, else the first change, plus how many more. */
function releaseChange(row: ReleaseRow): string {
  const count = row.tickets.length;
  // The stand-in for an unwritten "why together" says nothing, so the first change leads instead.
  const together = row.notes?.together === UNWRITTEN_TOGETHER ? undefined : row.notes?.together;
  const lead = together ?? row.notes?.changes[0];
  if (lead === undefined) return count === 1 ? 'one change' : `${count} changes`;
  return together === undefined && count > 1 ? `${lead}, and ${count - 1} more` : lead;
}

/** A ticket not waiting on a release needs no word to Kevin: only an untrusted one is left unhandled. */
function handBackHandled(result: HeldResult): boolean {
  return result !== 'untrusted';
}

/** sendBackHeld, with a Workbench error as undefined (the caller decides whether to try again). */
async function sendBackHeldOrNull(deps: Parameters<typeof sendBackHeld>[0], id: string, text: string): Promise<HeldResult | undefined> {
  try {
    return await sendBackHeld(deps, id, text);
  } catch {
    return undefined;
  }
}

const ACTOR = 'release';
const LEFT_OPEN_OPTIONS = ['Close them', 'Leave them open'] as const;
const UNKNOWN_TICKET_OPTIONS = ['Leon files the missing ticket', 'I ship main myself', 'Not now'] as const;
const NO_TRUSTED_TICKET_OPTIONS = ['Leon files a ticket for this work', 'Not now'] as const;
/** The pacer priority a release asks with: shipping merged work is urgent, but not P0. */
export const RELEASE_PRIORITY = 1;
/** Keg names no retry time for a freeze or a busy answer: the job asks again after this, or when its limit frees up if later. */
export const BUSY_RETRY_MS = 60 * 60 * 1000;
/**
 * Keg's freeze cannot be read (SELF-DEPLOY.md), so a freeze refusal waits longer and counts toward the cap, instead of
 * asking Keg every hour through a long freeze.
 */
export const FROZEN_RETRY_MS = 6 * 60 * 60 * 1000;
const FROZEN_CODE = 'self_deploy_frozen';

/** How a deferral is treated: Keg rate limited or in flight (1 h, not counted), frozen (6 h, counted), other (1 h, counted). */
type DeferralKind = 'keg_busy' | 'frozen' | 'trouble';

function deferralKind(kegBusy: boolean, said: string): DeferralKind {
  if (said.includes(FROZEN_CODE)) return 'frozen';
  return kegBusy ? 'keg_busy' : 'trouble';
}

/**
 * BULLPEN-191: the longest one wait of a ready release holds automatic starts. Only Kevin's /ship now stops a run: at the
 * limit the wait ends with an event naming the runs still active, automatic starts go again for one beat, and the next
 * look begins a new wait. An hour longer than a coordinator's deadline, for Bullpen's own steps after it (push, deploy
 * wait, live check), so automatic runs normally end within one wait and the queue does not starve the release; a run
 * or release that is stuck cannot hold the queue for good.
 */
export const RELEASE_WAIT_LIMIT_MS = MAX_RUN_MS + 60 * 60 * 1000;

export const SWAP_HOLD_CAP_MS = 60 * 60 * 1000;

/** Deferred tries of one main commit (Keg-busy ones aside) before it is given up as final (BULLPEN-163). */
export const MAX_DEFERRED_TRIES = 3;
/** Tries at closing a live release's tickets (one per beat) before the rest are reported stranded. */
export const MAX_CLOSE_ATTEMPTS = 5;
/** How often a running release re-checks that it may still ship (`stopReason`; it is aborted once it may not). */
const STOP_POLL_MS = 30_000;
const REQUEST_POLL_MS = 60_000;
const REQUEST_WATCH_MS = 24 * 60 * 60 * 1000;
const RELEASE_NOW_REF = 'release:now';
const NOTHING_GATES: Record<string, NothingToShip> = { already_live: 'live', already_final: 'final' };
const GATE_WORDS: Record<string, string> = {
  retry_window: 'a release retry is scheduled',
  autonomy: 'Bullpen is paused',
  keg_in_flight: 'Keg is still busy with an earlier self-deploy',
  keg_rate_limited: "Keg's limit on self-deploys is reached for now",
};
/** Tries to hand a refused change's ticket back to the agent before the release is reported to Kevin. */
const HAND_BACK_ATTEMPTS = 2;
const AUTONOMY_PAUSED = 'autonomy was paused before Keg accepted the release';
const HTTP_NOT_FOUND = 404;
/** BULLPEN-317: a self-deploy Keg answers with either code has been purged, so the row is abandoned, not kept open. */
const GONE_STATUSES: readonly number[] = [HTTP_NOT_FOUND, 410];

/** Workbench could not be read (anything but a 404): the beat is skipped and the next try backs off like Keg-busy. */
class WorkbenchUnavailable extends Error {}
const WATCH_PASSED = 'passed';
const RELEASE_ID_BYTES = 8;
const MAX_ACCEPTANCE_CHARS = 4000;
const RELEASE_AGENT = 'bullpen-release';
const MAX_FINDINGS_CHARS = 4000;
/** How `npm run self-deploy` prints a finding (`printFindings`, src/selfdeploy/run.ts), with its ticket since BULLPEN-201. */
const FINDING_LINE = /^reviewer [a-z]+(?: \[[A-Z0-9_-]+\])?: /m;
/** A finding's line: its severity, the ticket that caused it when the reviewer named one, and its text. */
const FINDING_LINES = /^reviewer (critical|important|minor)(?: \[([A-Z0-9_-]+)\])?: (.+)$/gm;
const BLOCKING_SEVERITIES: readonly string[] = ['critical', 'important'];
/** BULLPEN-236: how many blocking findings a refusal records and names in Kevin's notice, and how long each line may be. */
const MAX_STORED_FINDINGS = 10;
const MAX_NOTICE_FINDINGS = 3;
const FINDING_LINE_CHARS = 200;
const BLOCKER_FIX_PRIORITY = 1;
/** BULLPEN-236: a blocking finding is the same as an earlier one when it names the same ticket and the same file. */
const FINDING_PATH = /[\w@-]+(?:\/[\w.@-]+)*\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|html|css|sql)\b|Dockerfile|keg\.json/;
/** How far back a refusal looks for the same blocking finding. */
const REPEAT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** Bounds on what one release hands the plain-notes writer (env size) and files as finding tickets. */
const MAX_PLAIN_COMMITS = 5;
const MAX_PLAIN_TEXT_CHARS = 300;
const MAX_FINDING_TICKETS = 10;
const FINDING_TITLE_CHARS = 90;
const FINDING_LABEL = 'release-finding';
/** Lowest Workbench priority: a minor finding is a cleanup, never urgent. */
const FINDING_PRIORITY = 3;

/** Keg as the release job reads and uses it; every call but the self-deploy itself uses the minter token. */
export interface ReleaseKeg {
  /** The commit of Keg's newest bullpen release; undefined when it records none. */
  liveCommit(): Promise<string | undefined>;
  /** Bullpen's self-deploys as Keg lists them (newest first, any age): in-flight ones, the rate window, past verdicts. */
  selfDeploys(): Promise<KegSelfDeployRow[]>;
  selfDeploy(id: string): Promise<SelfDeployStatus>;
  /** A bullpen credential naming `anchor` as its provenance; the token goes only into the workspace's 0600 file. */
  mint(anchor: string, subject: string): Promise<{ id: string; token: string }>;
  revoke(credentialId: string): Promise<void>;
}

export interface ReleaseJobDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  kegUrl: string;
  tz: string;
  /** Bullpen's own project name (`bullpen`). */
  projectName: string;
  supervisor: RunStopper & {
    activeRuns(): RunSummary[];
    remoteMain(projectName: string): Promise<string>;
    mainBundle(projectName: string): Promise<SeedBundle>;
    /** BULLPEN-201 (decision 6): builds and pushes a candidate without the held tickets (candidate.ts); main is untouched. */
    buildCandidate(projectName: string, input: { releaseId: string; expectedHead: string; base: string; held: readonly string[]; alreadyLive: readonly string[] }): Promise<Candidate>;
    /** BULLPEN-201 (decision 6): joins a live candidate into main with a no-change merge; main's commit after it. */
    joinCandidate(projectName: string, input: { expectedHead: string; candidate: string; branch: string }): Promise<string>;
    autonomousClaudeAuth(priority: number, options: { skipWeeklyPace?: boolean; skipConcurrency?: boolean; onDenied?: (decision: PacerDecision) => void }): Promise<ClaudeAuth | undefined>;
  };
  keg: ReleaseKeg;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'getTicketState' | 'updateTicket' | 'createTicket'>;
  /** Bullpen's own Workbench project id, where a minor finding is filed as a ticket (BULLPEN-208). */
  workbenchProject: string;
  /** BULLPEN-201: records a live release's commits, as the release writer Workbench lists. */
  recordLiveRelease: LiveReleaseRecorder;
  /**
   * Whether Kevin lets Bullpen start work on its own now: directive #0 active (`/revoke 0` pauses it) and the bullpen
   * Workbench project active (not paused or archived). False: no release starts; one already open is still followed.
   */
  autonomyAllowed: () => Promise<boolean>;
  /** A Bullpen ticket filed by a trusted creator (dispatch's own rule): only such a ticket may name the self-deploy. */
  isTrustedAnchor: (ticket: WorkbenchTicket) => Promise<boolean>;
  /** The commits `base..main` in the bundle's repository, oldest first (history.ts). */
  commitsSince: (bundle: SeedBundle, base: string | undefined) => Promise<MainCommit[]>;
  run: (input: Omit<ReleaseRunInput, 'dataDir' | 'user' | 'signal'>, signal: AbortSignal) => Promise<ReleaseRunOutcome>;
  readRecord: (path: string, ticket: string) => SelfDeployRecord | undefined;
  removeWorkspace: (releaseId: string) => Promise<void>;
  removeBundle: (bundle: SeedBundle) => void;
  /** releasePaths' data dir, for the record file. */
  dataDir: string;
  /** How often a running release re-checks that it may still ship; default STOP_POLL_MS. */
  stopPollMs?: number;
  requestPollMs?: number;
  retryInFlight?: (releaseId: string) => boolean;
  notify?: (notice: Notice) => Promise<unknown>;
}

interface Plan {
  /** The commit the release ships: main's head, or a held-out candidate's commit. */
  head: string;
  /** Main's head the release was planned from (the reviewer saw it, or the candidate was built from it). */
  mainHead: string;
  /** Keg's base (the last live release), when it records one. */
  base: string | undefined;
  /** Main commits the live release already carries when it was a candidate: not shipped again. */
  alreadyLive: string[];
  /**
   * Blamed tickets the live candidate held that no commit has reworked since: they stay held (never reviewed whole
   * again). Their dependents are not listed: a candidate re-derives them, so reworking the blamed work frees them too.
   */
  stillHeld: string[];
  /** BULLPEN-201 (decision 6): tickets held out of this release (a candidate's), and the candidate itself. */
  held: string[];
  /** The tickets the reviewer blamed for `held` (the rest are their dependents). */
  blamed: string[];
  candidate?: CandidateRecord;
  /** The release row of `mainHead` this plan came from: every hold under it is recorded there, nested ones too. */
  mainRowId?: string;
  bundle: SeedBundle;
  /** The unreleased commits, oldest first (the last 50 when Keg records no base: some may be live already). */
  commits: MainCommit[];
  tickets: string[];
  /** Tickets whose newest commit is a revert (held or taken back): they ship but are not delivered. */
  reverted: string[];
  /** The tickets that pass the trust rule, with their titles; only these are described to the reviewer or closed. */
  trustedTitles: Map<string, string>;
  anchor: string;
  closable: string[];
  untrusted: string[];
  /** Untrusted tickets Workbench does not have: never an anchor (Keg cannot mint for them). */
  unknown: string[];
}

/** Main's unreleased head, ready to ship once no run is active. */
interface ReadyRelease {
  head: string;
  base: string | undefined;
  kegRows: KegSelfDeployRow[];
}

/** BULLPEN-191: a ready release's wait, which holds automatic starts. `announced`: its `release_waiting` event is logged. */
interface ReleaseWait {
  sinceMs: number;
  head: string;
  announced: boolean;
}

interface RunResult {
  outcome: ReleaseRunOutcome;
  /** Why the run was stopped before it finished (shutdown, autonomy paused or a run started), if it was. */
  stopped: string | undefined;
}

/** The reviewer's one credential line for the run's auth (as the supervisor writes it for a coordinator). */
function reviewerCredentialOf(auth: ClaudeAuth): {
  key: string;
  value: string;
} {
  if (auth.kind === 'oauth') return { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: auth.token };
  if (auth.kind === 'api_key') return { key: 'ANTHROPIC_API_KEY', value: auth.key };
  return { key: 'ANTHROPIC_AUTH_TOKEN', value: auth.token };
}

function lastLine(text: string): string {
  return text.trim().split('\n').at(-1) ?? '';
}

/** The reviewer's findings from self-deploy's (already redacted) output, bounded; undefined when it printed none. */
function reviewerFindings(output: string): string | undefined {
  const start = output.search(FINDING_LINE);
  return start === -1 ? undefined : output.slice(start, start + MAX_FINDINGS_CHARS).trim();
}

/** BULLPEN-208, BULLPEN-236: the reviewer's findings in self-deploy's (already redacted) output, with the ticket each names. */
function parsedFindings(output: string): StoredFinding[] {
  return [...output.matchAll(FINDING_LINES)].flatMap((match) => {
    const text = (match[3] ?? '').trim();
    if (text === '') return [];
    const severity = match[1] ?? 'important';
    return [match[2] === undefined ? { severity, text } : { severity, ticket: match[2], text }];
  });
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

/** BULLPEN-331: the blocking findings' full text, so a credential shape is redacted before any truncation. */
function untruncatedBlockingText(output: string): string {
  return parsedFindings(output)
    .filter((finding) => BLOCKING_SEVERITIES.includes(finding.severity))
    .map((finding) => finding.text)
    .join(' ');
}

/** BULLPEN-236: the blocking findings of a refused release, bounded, as they are stored for Leon. */
function blockingFindings(output: string): StoredFinding[] {
  return parsedFindings(output)
    .filter((finding) => BLOCKING_SEVERITIES.includes(finding.severity))
    .slice(0, MAX_STORED_FINDINGS)
    .map((finding) => ({ ...finding, text: oneLine(finding.text, FINDING_LINE_CHARS) }));
}

/** BULLPEN-236: what makes two blocking findings the same: the ticket and the file they name, else their words. */
function findingKey(finding: StoredFinding): string {
  const where = FINDING_PATH.exec(finding.text)?.[0] ?? finding.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${finding.ticket ?? ''}|${where}`;
}

/** BULLPEN-236: the refusal's findings named in plain words for Kevin's notice. */
function findingsSentence(findings: readonly StoredFinding[]): string {
  if (findings.length === 0) return '';
  const named = findings.slice(0, MAX_NOTICE_FINDINGS).map((finding, at) => `${at + 1}. ${finding.ticket === undefined ? '' : `in ${finding.ticket}'s change: `}${finding.text.replace(/[.!?]?$/, '.')}`);
  const more = findings.length > MAX_NOTICE_FINDINGS ? ` (and ${findings.length - MAX_NOTICE_FINDINGS} more)` : '';
  return ` The reviewer found ${findings.length === 1 ? 'one problem' : `${findings.length} problems`}${more}: ${named.join(' ')}`;
}

/** BULLPEN-208: the recorded notes with any sentence that is not plain replaced, so a notice never shows one. */
function checkedNotes(notes: ReleaseNotes | undefined): ReleaseNotes | undefined {
  if (notes === undefined) return undefined;
  const changes = notes.changes.map((sentence) => (plainProblem(sentence) === undefined ? sentence : UNWRITTEN_SENTENCE));
  const together = notes.together === undefined || plainProblem(notes.together) !== undefined ? undefined : notes.together;
  return together === undefined ? { changes } : { changes, together };
}

/** BULLPEN-201: the tickets `npm run self-deploy` pinned a reviewer block on (`BLOCKED_TICKETS_PREFIX`), or none. */
function blamedTickets(output: string): string[] {
  const line = output.split('\n').find((text) => text.startsWith(BLOCKED_TICKETS_PREFIX));
  if (line === undefined) return [];
  return line.slice(BLOCKED_TICKETS_PREFIX.length).split(',').map((id) => id.trim().toUpperCase()).filter((id) => id !== '');
}

/**
 * BULLPEN-201: the blamed tickets no commit after the held head `of` names (`commits` oldest first): not reworked yet,
 * so they stay held. A ticket with a newer commit is released, reviewed whole again with its fix, and so are the
 * dependents held only because of it (BULLPEN-201 reviewer: a dependent no commit names was held for good).
 */
function unreworked(commits: readonly MainCommit[], of: string, held: readonly string[]): string[] {
  // `of` not among the commits read (a capped read): none counts as newer, so every held ticket stays held.
  const at = commits.findIndex((commit) => commit.sha === of);
  const after = at === -1 ? [] : commits.slice(at + 1);
  return held.filter((id) => !after.some((commit) => releaseTickets([commit.subject]).includes(id)));
}

/** A run as the release job's events name it. */
function runRef(run: RunSummary): { runId: string; project: string; ticket: string } {
  return { runId: run.runId, project: run.project, ticket: run.ticket };
}

export class ReleaseJob {
  private busy: Promise<void> | undefined;
  private waiting: ReleaseWait | undefined;
  /** Set by releaseAuth when the pacer denied, so a silent empty credential can be told apart. */
  private lastAuthDenied = false;
  private lastDenial: UsageDenial | undefined;
  private lookUsage: UsageWait | undefined;
  private looksStarted = 0;
  private requestOpenedAfterLook = 0;
  /** BULLPEN-366: the last gate that held the start, so a long hold is logged once. */
  private lastGate: string | undefined = undefined;
  private noCredentialHead: string | undefined = undefined;
  /** BULLPEN-378: the release whose swap-hold cap was logged last. */
  private swapCapLogged: string | undefined;
  /** BULLPEN-378: the accepted release Keg is holding for Kevin's tap (pending_approval), if any. */
  private awaitingKevin: string | undefined;
  /** BULLPEN-378: when Keg accepted the release this process saw submitted. */
  private accepted: { id: string; atMs: number } | undefined;
  /** Live candidates main is known to carry (joined), so main is not fetched again for them. */
  private readonly joined = new Set<string>();
  private readonly abort = new AbortController();
  private looking: Promise<void> | undefined;
  private lookGate: string | undefined;
  private requestWatch: Promise<void> | undefined;
  private urgentStop: UrgentStop | undefined;

  constructor(private readonly deps: ReleaseJobDeps) {}

  /** One heartbeat's look. Never throws; a release it starts runs on in the background (see `whenIdle`). */
  async tick(): Promise<void> {
    if (this.looking !== undefined) return this.looking;
    this.looking = this.look().finally(() => {
      this.looking = undefined;
    });
    return this.looking;
  }

  async requestNow(request: ShipRequest = { kind: 'after_runs' }): Promise<void> {
    if (request.kind === 'confirm' && !(await this.confirmsStop(request.runs))) return;
    if (!this.requested()) this.openRequest();
    if (request.kind === 'urgent') this.makeUrgent();
    await this.looking;
    await this.tick();
    await this.reportRequest();
    this.watchRequest();
  }

  resumeRequest(): void {
    if (readReleaseNow(this.deps.db) !== undefined) this.watchRequest();
  }

  private async confirmsStop(runs: readonly string[]): Promise<boolean> {
    const problem = this.urgentStop === undefined ? NOTHING_TO_CONFIRM_REPLY : this.urgentStop.confirm(runs);
    if (problem === undefined) return true;
    await this.deps.notify?.({ kind: 'command_reply', message: 'release.now_stopping', text: problem });
    return false;
  }

  private makeUrgent(): void {
    this.event('deploy', { stage: 'release_now_urgent' });
    this.urgentStop = new UrgentStop({
      supervisor: this.deps.supervisor,
      notify: this.deps.notify,
      log: (kind, payload) => this.event(kind, payload),
      settleMs: this.deps.requestPollMs ?? REQUEST_POLL_MS,
      signal: this.abort.signal,
    });
  }

  private openRequest(): void {
    const now = this.deps.now();
    startReleaseNow(this.deps.db, now.toISOString(), `${RELEASE_NOW_REF}:${now.getTime()}`);
    this.event('deploy', { stage: 'release_now_requested' });
    this.requestOpenedAfterLook = this.looksStarted;
    if (this.waiting !== undefined) this.waiting.sinceMs = now.getTime();
  }

  private async look(): Promise<void> {
    this.looksStarted += 1;
    const lookNumber = this.looksStarted;
    this.lookGate = undefined;
    this.lookUsage = undefined;
    // Before the look: the look may end the release, and the cap is logged while it still holds starts.
    this.logSwapHoldCap();
    if (this.busy === undefined) await this.lookOnce();
    if (lookNumber > this.requestOpenedAfterLook) await this.reportRequest();
  }

  private async lookOnce(): Promise<void> {
    try {
      const open = openRelease(this.deps.db);
      if (open === undefined) await this.maybeStart();
      else await this.follow(open);
    } catch (error) {
      this.event('error', { stage: 'release', message: errorMessage(error) });
    }
  }

  /** Stops a running release's commands and waits for it to settle (shutdown, before the database closes). */
  async stop(): Promise<void> {
    this.abort.abort();
    await this.requestWatch;
    await this.busy;
  }

  /**
   * BULLPEN-191: why new automatic runs must not start now (the supervisor refuses them with `release_waiting`): a
   * release waits for the active runs to end, or is running and will restart Bullpen. Kevin's own starts still go.
   */
  holdReason(): string | undefined {
    if (this.busy !== undefined) return 'a Bullpen release is running and will restart Bullpen';
    // BULLPEN-378: from Keg's accepting the release to its container swap, nothing may start (a run would be killed).
    const open = openRelease(this.deps.db);
    if (open?.state === 'submitted' && this.awaitingKevin !== open.id && !this.swapHoldCapped(open)) return 'a Bullpen release that Keg accepted is swapping in';
    if (this.waiting !== undefined) return `a Bullpen release of ${this.waiting.head.slice(0, 12)} waits for the active runs to end`;
    const refused = newestRefusedId(this.deps.db);
    if (refused !== undefined && this.deps.retryInFlight?.(refused) === true) return 'a refused Bullpen release is being retried';
    return undefined;
  }

  /** Resolves once no release is being prepared or run in this process. */
  async whenIdle(): Promise<void> {
    await this.busy;
  }

  // ---- release now -----------------------------------------------------------------------------

  private requested(): boolean {
    return readReleaseNow(this.deps.db) !== undefined;
  }

  private watchRequest(): void {
    if (this.requestWatch !== undefined) return;
    this.requestWatch = this.pollRequest()
      .catch((error: unknown) => this.event('error', { stage: 'release_now', message: errorMessage(error) }))
      .finally(() => {
        this.requestWatch = undefined;
      });
  }

  private async pollRequest(): Promise<void> {
    const pollMs = this.deps.requestPollMs ?? REQUEST_POLL_MS;
    while (!this.abort.signal.aborted && this.requested()) {
      await sleepUnlessAborted(pollMs, this.abort.signal);
      if (this.abort.signal.aborted) return;
      await this.tick();
    }
  }

  private async reportRequest(): Promise<void> {
    const request = readReleaseNow(this.deps.db);
    if (request === undefined) return;
    try {
      const status = this.requestStatus(request);
      if (status.text !== request.status) await this.deps.notify?.({ kind: 'command_reply', message: 'release.now_status', ref: request.ref, replacesRef: request.ref, text: status.text });
      if (status.done) this.endRequest(request.ref);
      else setReleaseNowStatus(this.deps.db, request.ref, status.text);
    } catch (error) {
      this.event('error', { stage: 'release_now_notice', message: errorMessage(error) });
    }
  }

  private endRequest(ref: string): void {
    endReleaseNow(this.deps.db, ref);
    this.urgentStop = undefined;
  }

  private requestStatus(request: ReleaseNowRequest): ReleaseNowStatus {
    const ageMs = this.deps.now().getTime() - Date.parse(request.requestedAt);
    const waitExpired = ageMs >= RELEASE_WAIT_LIMIT_MS && this.waiting === undefined;
    const active = this.waiting !== undefined || waitExpired ? this.deps.supervisor.activeRuns() : [];
    return releaseNowStatus({
      latest: latestReleaseSince(this.deps.db, request.requestedAt),
      releasing: this.busy !== undefined,
      earlierOpen: openRelease(this.deps.db) !== undefined,
      nothingToShip: this.lookGate === undefined ? undefined : NOTHING_GATES[this.lookGate],
      waitingForRuns: active.map((run) => run.ticket),
      waitWords: this.lookGate === undefined ? undefined : GATE_WORDS[this.lookGate],
      usage: this.lookUsage,
      tz: this.deps.tz,
      waitExpired,
      watchExpired: ageMs >= REQUEST_WATCH_MS,
    });
  }

  // ---- starting ----------------------------------------------------------------------------------

  private async maybeStart(): Promise<void> {
    try {
      await this.startWhenIdle();
    } finally {
      this.endLongWait();
    }
  }

  /**
   * BULLPEN-191: starts a ready release once no run is active. Automatic starts are held from the moment it is ready, so
   * none slips in while the credential is read; Kevin's own may, so the runs are looked at again after that. A release
   * that is not ready or has no credential holds nothing; a passing error (Git, Keg unreachable) keeps the wait.
   */
  private async startWhenIdle(): Promise<void> {
    const ready = await this.readyToStart();
    if (ready === undefined) {
      this.waiting = undefined;
      this.noCredentialHead = undefined;
      return;
    }
    const waiting = this.waiting ?? { sinceMs: this.deps.now().getTime(), head: ready.head, announced: false };
    waiting.head = ready.head;
    this.waiting = waiting;
    let auth: ClaudeAuth | undefined;
    if (this.urgentStop?.hasWork() === true) {
      // The credential asked for here is the one the release uses: one pacer ask per look, not two.
      auth = await this.authOrEndWait(ready.head);
      if (auth === undefined) return;
      if (!(await this.hasPlan(ready))) {
        this.waiting = undefined;
        return;
      }
      await this.urgentStop?.listOrStopRuns();
    }
    if (this.waitsForRuns(waiting)) return;
    auth ??= await this.authOrEndWait(ready.head);
    if (auth === undefined || this.waitsForRuns(waiting)) return;
    this.startRelease(ready, auth);
  }

  private async hasPlan({ base, kegRows }: ReadyRelease): Promise<boolean> {
    const bundle = await this.deps.supervisor.mainBundle(this.deps.projectName);
    try {
      return (await this.plan(bundle, base, kegRows)) !== undefined;
    } finally {
      this.deps.removeBundle(bundle);
    }
  }

  private async authOrEndWait(head: string): Promise<ClaudeAuth | undefined> {
    const auth = await this.releaseAuth(head);
    if (auth !== undefined) return auth;
    // A denial is logged with its reason; anything else (no credential) used to end the wait with no record at all.
    if (!this.lastAuthDenied) this.logNoCredential(head);
    this.lookUsage = usageWaitOf(this.lastAuthDenied ? this.lastDenial : undefined);
    this.waiting = undefined;
    return undefined;
  }

  private logNoCredential(head: string): void {
    if (this.noCredentialHead === head) return;
    this.event('deploy', { stage: 'release_no_credential', head });
    this.noCredentialHead = head;
  }

  /** Main's head when it is unreleased and nothing but active runs keeps a release from starting now. */
  private async readyToStart(): Promise<ReadyRelease | undefined> {
    const { deps } = this;
    if (retryAfter(deps.db, deps.now().toISOString()) !== undefined) return this.gate('retry_window');
    if (!(await deps.autonomyAllowed())) return this.gate('autonomy');
    const head = await deps.supervisor.remoteMain(deps.projectName);
    const base = await deps.keg.liveCommit();
    if (base !== head && (await this.joinedLiveCandidate(head, base))) return this.gate('joined_candidate', head);
    if (base === head) return this.gate('already_live', head);
    if (finalReleaseOf(deps.db, head) !== undefined) return this.gate('already_final', head);
    const kegRows = await deps.keg.selfDeploys();
    recordSelfDeploys(deps.db, kegRows); // BULLPEN-201: the approval rate's record
    const readiness = kegReadiness(kegRows, deps.now().getTime());
    if (readiness.kind !== 'ok') return this.gate(`keg_${readiness.kind}`, head);
    this.lastGate = undefined;
    return { head, base, kegRows };
  }

  /** BULLPEN-366: a start that returns nothing names its gate in one event, logged again only when the gate changes. */
  private gate(name: string, head?: string): undefined {
    this.lookGate = name;
    if (this.lastGate !== name) {
      this.event('deploy', { stage: 'release_gate', gate: name, ...(head === undefined ? {} : { head }) });
      this.lastGate = name;
    }
    return undefined;
  }

  /** Whether runs are active, so the release must wait; the first look that finds some logs them, once per wait. */
  private waitsForRuns(waiting: ReleaseWait): boolean {
    const active = this.deps.supervisor.activeRuns();
    if (active.length === 0) return false;
    if (!waiting.announced) this.event('deploy', { stage: 'release_waiting', head: waiting.head, runs: active.map(runRef) });
    waiting.announced = true;
    return true;
  }

  /** BULLPEN-378: whether a release Keg accepted has held starts for SWAP_HOLD_CAP_MS since it began, so the hold lifts. */
  private swapHoldCapped(row: ReleaseRow): boolean {
    return this.deps.now().getTime() - this.acceptedAtMs(row) >= SWAP_HOLD_CAP_MS;
  }

  /** When Keg accepted this row here (the cap counts from it), or its start after a restart before that was seen. */
  private acceptedAtMs(row: ReleaseRow): number {
    return this.accepted?.id === row.id ? this.accepted.atMs : Date.parse(row.startedAt);
  }

  /** BULLPEN-378: logs once per accepted release that its swap hold lifted at the cap. */
  private logSwapHoldCap(): void {
    const open = openRelease(this.deps.db);
    if (open?.state !== 'submitted' || !this.swapHoldCapped(open) || this.swapCapLogged === open.id) return;
    this.swapCapLogged = open.id;
    this.event('deploy', { stage: 'release_swap_capped', release: open.id, head: open.head, waitedMs: this.deps.now().getTime() - this.acceptedAtMs(open) });
  }

  /** Ends a wait that reached RELEASE_WAIT_LIMIT_MS, naming the runs it still waited for; the next look begins a new one. */
  private endLongWait(): void {
    if (this.waiting === undefined) return;
    const { head, sinceMs } = this.waiting;
    const waitedMs = this.deps.now().getTime() - sinceMs;
    if (waitedMs < RELEASE_WAIT_LIMIT_MS) return;
    this.event('deploy', { stage: 'release_wait_limit', head, waitedMs, runs: this.deps.supervisor.activeRuns().map(runRef) });
    this.waiting = undefined;
  }

  /** The Claude credential the release runs on, or undefined when an autonomous start may not have one now. */
  private async releaseAuth(head: string): Promise<ClaudeAuth | undefined> {
    // BULLPEN-166 (Kevin: "Yes, exempt releases"): shipping merged work is not paced by the weekly reserve; a pause,
    // stale usage, the hard ceilings and the five-hour limits still hold. Every denial is logged with its reason.
    this.lastAuthDenied = false;
    this.lastDenial = undefined;
    return this.deps.supervisor.autonomousClaudeAuth(RELEASE_PRIORITY, {
      skipWeeklyPace: true,
      skipConcurrency: true, // BULLPEN-168 (Kevin: "Yes, exempt it"): the one-run limit is not a release's.
      onDenied: (decision) => {
        this.lastAuthDenied = true;
        this.lastDenial = decision.allow ? undefined : { reason: decision.reason, retryAt: decision.retryAt };
        this.event('deploy', { stage: 'release_pacer_denied', head, reason: decision.allow ? '' : decision.reason });
      },
    });
  }

  private startRelease({ head, base, kegRows }: ReadyRelease, auth: ClaudeAuth): void {
    this.urgentStop = undefined;
    // BULLPEN-163 (review): `busy` never rejects, so no failure here can become an unhandled rejection.
    this.busy = this.prepareAndRun(head, base, auth, kegRows)
      .catch((error: unknown) => this.event('error', { stage: 'release', message: errorMessage(error) }))
      .finally(() => {
        this.busy = undefined;
      });
    this.waiting = undefined;
  }

  /** Fetches main, plans and runs the release. Anything that fails before a release row exists backs off like Keg-busy. */
  private async prepareAndRun(head: string, base: string | undefined, auth: ClaudeAuth, kegRows: readonly KegSelfDeployRow[]): Promise<void> {
    let bundle: SeedBundle | undefined;
    try {
      bundle = await this.deps.supervisor.mainBundle(this.deps.projectName);
      const plan = await this.plan(bundle, base, kegRows);
      if (plan !== undefined) await this.release(plan, auth);
    } catch (error) {
      this.event('error', { stage: 'release', message: errorMessage(error) });
      this.backOffWithoutRelease(bundle?.commit ?? head, errorMessage(error));
    } finally {
      if (bundle !== undefined) this.deps.removeBundle(bundle);
    }
  }

  /**
   * BULLPEN-201 (decision 6): when the live release is a candidate main does not carry yet, main gets the no-change join
   * (candidate.ts) and this beat ends: the next one releases main on the candidate as its base. True when it joined.
   * Checked before the main head's own verdict: the head whose block made the candidate has ended for good.
   */
  private async joinedLiveCandidate(head: string, base: string | undefined): Promise<boolean> {
    const live = base === undefined || this.joined.has(base) ? undefined : liveCandidateOf(this.deps.db, base);
    if (base === undefined || live === undefined) return false;
    let joined: string;
    try {
      joined = await this.deps.supervisor.joinCandidate(this.deps.projectName, { expectedHead: head, candidate: base, branch: live.branch });
    } catch (error) {
      // Reported, never a silent stop: main is released anyway. Its base is then not on main, so Keg treats the release
      // as protected and asks Kevin's tap (keg-config SELF-DEPLOY.md), and the join is tried again on later beats.
      this.event('error', { stage: 'release_join_failed', candidate: base, message: errorMessage(error) });
      await this.noticeOnce({ kind: 'job_report', message: 'release.join_failed', ref: `release:join:${base}`, text: `Bullpen could not join the live release into main (${oneLine(errorMessage(error), FINDING_LINE_CHARS)}). Main's next release goes ahead, and Keg will ask your tap for it because its base is not on main.` });
      return false;
    }
    this.joined.add(base);
    if (joined === head) return false;
    this.event('deploy', { stage: 'release_candidate_joined', candidate: base, head: joined });
    return true;
  }

  /** The tickets and the anchor, or undefined (with one notice per main commit) when no ticket may name the release. */
  private async plan(bundle: SeedBundle, base: string | undefined, kegRows: readonly KegSelfDeployRow[]): Promise<Plan | undefined> {
    const live = base === undefined ? undefined : liveCandidateOf(this.deps.db, base);
    const alreadyLive = live?.picked ?? [];
    // Every unreleased commit, the held head included: `live.of` is usually one of the picked commits, so it must still be
    // findable here for unreworked (BULLPEN-201 reviewer), while the release's own list leaves the picked ones out.
    const every = await this.deps.commitsSince(bundle, base);
    const commits = every.filter((commit) => !alreadyLive.includes(commit.sha) && !(alreadyLive.length > 0 && commit.subject === JOIN_SUBJECT));
    const subjects = commits.map((commit) => commit.subject);
    const tickets = releaseTickets(subjects);
    const { trustedTitles, unknown } = await this.trustedTitlesOf(tickets);
    const trustedAnchor = await chooseAnchor(tickets, async (id) => trustedTitles.has(id));
    if (trustedAnchor === undefined) {
      await this.noTrustedTicket(bundle.commit, tickets);
      return undefined;
    }
    // An unknown ticket (a typo, a deleted ticket) counts as untrusted: id only, never closed. Keg cannot mint for it,
    // so it never names the release: the oldest untrusted ticket that exists does, and Kevin taps.
    const untrusted = tickets.filter((id) => !trustedTitles.has(id));
    const untrustedKnown = untrusted.filter((id) => !unknown.includes(id));
    const reverted = revertedTickets(subjects);
    const plan: Plan = {
      head: bundle.commit,
      mainHead: bundle.commit,
      base,
      alreadyLive,
      stillHeld: live?.of === undefined ? [] : unreworked(every, live.of, blamedFor(this.deps.db, live.of, '')),
      held: [],
      blamed: [],
      bundle,
      commits,
      tickets,
      reverted,
      trustedTitles,
      // BULLPEN-163 (review): an untrusted ticket in the release names it, so Keg needs Kevin's tap for it.
      anchor: untrustedKnown[0] ?? trustedAnchor,
      closable: tickets.filter((id) => trustedTitles.has(id) && !reverted.includes(id)),
      untrusted,
      unknown,
    };
    if (unknown.length > 0 && untrustedKnown.length === 0) {
      await this.blockOnUnknown(plan, unknown);
      return undefined;
    }
    await this.reportUnknown(bundle.commit, unknown);
    return (await this.alreadyDecided(plan, kegRows)) ? undefined : plan;
  }

  /**
   * Every ticket that is not trusted is unknown to Workbench: naming a trusted one would skip Kevin's tap for work no
   * trusted ticket covers, and Keg cannot mint for an unknown one. Nothing ships for this head; Kevin gets the steps.
   */
  private async blockOnUnknown(plan: Plan, unknown: readonly string[]): Promise<void> {
    const reason = `main names ${unknown.join(', ')}, which Workbench does not have`;
    recordFinal(this.deps.db, this.newRelease(plan), reason);
    this.event('deploy', { stage: 'release_blocked_unknown', head: plan.head, unknown });
    await this.askOnce({
      message: 'release.unknown_blocked',
      ref: `release:unknown:blocked:${[...unknown].sort().join(',')}`,
      text: unknownTicketNotice({ head: plan.head, unknown, commits: plan.commits }),
    }, UNKNOWN_TICKET_OPTIONS);
  }

  private async trustedTitlesOf(tickets: readonly string[]): Promise<{ trustedTitles: Map<string, string>; unknown: string[] }> {
    const trustedTitles = new Map<string, string>();
    const unknown: string[] = [];
    for (const id of tickets) {
      const ticket = await this.readTicket(id);
      if (ticket === undefined) unknown.push(id);
      else if (await this.deps.isTrustedAnchor(ticket)) trustedTitles.set(id, ticket.title);
    }
    return { trustedTitles, unknown };
  }

  /** The ticket, or undefined when Workbench has no such ticket (404); any other failure is WorkbenchUnavailable. */
  private async readTicket(id: string): Promise<WorkbenchTicket | undefined> {
    try {
      return await this.deps.workbench.getTicket(id);
    } catch (error) {
      if (error instanceof WorkbenchError && error.status === HTTP_NOT_FOUND) return undefined;
      throw new WorkbenchUnavailable(`could not read ${id} from Workbench: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async reportUnknown(head: string, unknown: readonly string[]): Promise<void> {
    if (unknown.length === 0) return;
    await this.noticeOnce({
      kind: 'job_report',
      message: 'release.unknown_untrusted',
      ref: `release:unknown:untrusted:${[...unknown].sort().join(',')}`,
      text: `Main's unreleased commits name ${unknown.join(', ')}, which Workbench does not have (a typo or a deleted ticket). Bullpen treats them as untrusted: the release needs your tap and they are never closed.`,
    });
  }

  /** No release row was opened; one deferred row records when to try again (like Keg-busy). */
  private backOffWithoutRelease(head: string, reason: string): void {
    const at = this.deps.now();
    const release = { id: randomBytes(RELEASE_ID_BYTES).toString('hex'), startedAt: at.toISOString(), head, tickets: [], anchor: '', closable: [], untrusted: [] };
    insertRelease(this.deps.db, release);
    endRelease(this.deps.db, release.id, { state: 'deferred', reason, at: release.startedAt, retryAfter: new Date(at.getTime() + BUSY_RETRY_MS).toISOString() });
  }

  /** Keg already ended a self-deploy of this head under this anchor: recorded as final (never resubmitted), told once. */
  private async alreadyDecided(plan: Plan, kegRows: readonly KegSelfDeployRow[]): Promise<boolean> {
    const decided = decidedByKeg(kegRows, plan.head);
    if (decided === undefined) return false;
    const reason = `Keg already ended self-deploy ${decided.id} of this commit (${decided.state}); it is not submitted again`;
    const release = { ...this.newRelease(plan), startedAt: this.deps.now().toISOString() };
    recordFinal(this.deps.db, release, reason);
    this.event('deploy', { stage: 'release_already_decided', release: release.id, selfDeployId: decided.id, state: decided.state });
    if (decided.state !== SUCCEEDED) await this.noticeFailed(plan.tickets, reason);
    return true;
  }

  private newRelease(plan: Plan): { id: string; startedAt: string; head: string; tickets: string[]; anchor: string; closable: string[]; untrusted: string[]; commits: string[] } {
    return {
      id: randomBytes(RELEASE_ID_BYTES).toString('hex'),
      startedAt: this.deps.now().toISOString(),
      head: plan.head,
      tickets: plan.tickets,
      anchor: plan.anchor,
      closable: plan.closable,
      untrusted: plan.untrusted,
      commits: plan.commits.map((commit) => commit.sha),
    };
  }

  private async noTrustedTicket(head: string, tickets: readonly string[]): Promise<void> {
    await this.askOnce({
      message: 'release.no_trusted_ticket',
      ref: `release:no-anchor:${head}`,
      text:
        tickets.length === 0
          ? 'Main has Bullpen commits that are not live, but none names a Bullpen ticket, so the release job cannot ship them. Ship them with a ticket.'
          : `Main has Bullpen work that is not live (${tickets.join(', ')}), but none of those tickets was filed by a trusted creator, so the release job cannot name one for Keg. Ship it from a trusted ticket.`,
    }, NO_TRUSTED_TICKET_OPTIONS);
  }

  private selfDeployEnv(plan: Plan): Record<string, string> {
    // BULLPEN-163: only a trusted ticket's title reaches the reviewer (control characters removed); others by id only.
    const lines = plan.tickets.map((id) => {
      const title = plan.trustedTitles.get(id);
      return title === undefined ? `- ${id} (not a trusted ticket: its text is not shown)` : `- ${id}: ${envSafe(title, MAX_TICKET_TITLE_ENV_CHARS)}`;
    });
    const acceptance = [`Release of main at ${plan.head}, carrying every ticket merged since the last release:`, ...lines].join('\n');
    return {
      [RELEASE_PLAIN_ENV]: JSON.stringify({ tickets: this.plainInput(plan) }),
      WORKBENCH_TASK_ID: plan.anchor,
      KEG_URL: this.deps.kegUrl,
      KEG_AGENT: RELEASE_AGENT,
      BULLPEN_TICKET_TITLE: releaseTitle(plan.tickets),
      BULLPEN_TICKET_ACCEPTANCE: acceptance.slice(0, MAX_ACCEPTANCE_CHARS),
      BULLPEN_SELF_DEPLOY_ALSO: plan.tickets.filter((id) => id !== plan.anchor).join(','),
    };
  }

  /**
   * BULLPEN-208: what the plain-notes writer starts from, per ticket: its plain summary (BULLPEN-80) and title, only for
   * a trusted ticket (an untrusted one's text is never shown), and the subjects of its commits, which are on main.
   */
  private plainInput(plan: Plan): ReleaseTicketInput[] {
    const clip = (text: string): string => envSafe(text, MAX_PLAIN_TEXT_CHARS).replace(/\n/g, ' ');
    return plan.tickets.map((id) => {
      const commits = plan.commits.filter((commit) => releaseTickets([commit.subject]).includes(id)).map((commit) => clip(commit.subject)).slice(-MAX_PLAIN_COMMITS);
      const title = plan.trustedTitles.get(id);
      if (title === undefined) return { id, commits };
      const summary = ticketSummary(this.deps.db, id);
      return {
        id,
        title: clip(title),
        commits,
        ...(summary === undefined ? {} : { what: clip(summary.what), ...(summary.why === undefined ? {} : { why: clip(summary.why) }) }),
      };
    });
  }

  private async release(planned: Plan, auth: ClaudeAuth): Promise<void> {
    const { deps } = this;
    const release = this.newRelease(planned);
    const { id } = release;
    const plan = planned.candidate === undefined ? { ...planned, mainRowId: id } : planned;
    insertRelease(deps.db, release);
    if (plan.candidate !== undefined) recordCandidate(deps.db, id, { ...plan.candidate, of: plan.mainHead });
    this.event('deploy', {
      stage: 'release_start',
      release: id,
      head: plan.head,
      anchor: plan.anchor,
      tickets: plan.tickets,
      untrusted: plan.untrusted,
    });
    try {
      // BULLPEN-163 (review): Kevin may have paused Bullpen or started a run while the release was prepared; nothing is minted then.
      const stopped = (await deps.autonomyAllowed()) ? this.startedRuns() : AUTONOMY_PAUSED;
      if (stopped !== undefined) {
        await this.end(this.rowOf(id), 'abandoned', stopped);
        return;
      }
      // BULLPEN-201 (reviewer finding): a head whose block was pinned before is not reviewed whole again (a passing
      // review could ship the held work): its candidate is rebuilt with the same tickets held.
      const heldBefore = plan.candidate === undefined ? [...new Set([...blamedFor(deps.db, plan.head, id), ...plan.stillHeld])] : [];
      if (heldBefore.length > 0) {
        await this.rebuildHeld(id, plan, heldBefore);
        return;
      }
      const result = await this.runWithCredential(id, plan, auth);
      await this.afterRun(this.rowOf(id), result, plan);
    } catch (error) {
      // Minting, Keg or the workspace failing is passing trouble, not a verdict on the change.
      await this.defer(this.rowOf(id), `the release could not run: ${errorMessage(error)}`);
    } finally {
      await deps.removeWorkspace(id);
    }
  }

  private async runWithCredential(id: string, plan: Plan, auth: ClaudeAuth): Promise<RunResult> {
    const credential = await this.deps.keg.mint(plan.anchor, `release-${id}`);
    this.deps.redactor.register(credential.token);
    setCredentialId(this.deps.db, id, credential.id);
    try {
      const input = {
        releaseId: id,
        bundlePath: plan.bundle.bundlePath,
        kegToken: credential.token,
        reviewerCredential: reviewerCredentialOf(auth),
        selfDeployEnv: this.selfDeployEnv(plan),
      };
      return await this.runChild(input);
    } finally {
      await this.revoke(id, credential.id);
    }
  }

  /** Runs the release's commands, stopping them on shutdown or once it may not ship (checked every poll interval). */
  private async runChild(input: Parameters<ReleaseJobDeps['run']>[0]): Promise<RunResult> {
    const controller = new AbortController();
    let stopped: string | undefined;
    const stop = (why: string): void => {
      stopped ??= why;
      controller.abort();
    };
    const onShutdown = (): void => stop('Bullpen shut down before Keg accepted the release');
    this.abort.signal.addEventListener('abort', onShutdown);
    if (this.abort.signal.aborted) onShutdown();
    const finished = new AbortController();
    const watching = this.watchStopReason(AbortSignal.any([controller.signal, finished.signal]), stop);
    try {
      const outcome = await this.deps.run(input, controller.signal);
      return { outcome, stopped };
    } finally {
      finished.abort();
      await watching;
      this.abort.signal.removeEventListener('abort', onShutdown);
    }
  }

  /** Re-checks `stopReason` every poll interval until `until` aborts; calls `onStop` with the first one. */
  private async watchStopReason(until: AbortSignal, onStop: (why: string) => void): Promise<void> {
    const pollMs = this.deps.stopPollMs ?? STOP_POLL_MS;
    for (;;) {
      await sleepUnlessAborted(pollMs, until);
      if (until.aborted) return;
      const reason = await this.stopReason();
      if (reason !== undefined) {
        onStop(reason);
        return;
      }
    }
  }

  /** Why a running release must stop now. It ends `abandoned`, so a later beat tries the commit again. */
  private async stopReason(): Promise<string | undefined> {
    return (await this.pausedNow()) ? AUTONOMY_PAUSED : this.startedRuns();
  }

  /** BULLPEN-191: names the runs active since the release started (Kevin's own start is never held); the restart would interrupt them. */
  private startedRuns(): string | undefined {
    const active = this.deps.supervisor.activeRuns();
    if (active.length === 0) return undefined;
    return `a run started before Keg accepted the release: ${active.map((run) => run.ticket).join(', ')}`;
  }

  /** Whether autonomy is paused now; an error reading it is logged and counts as not paused (Keg still gates). */
  private async pausedNow(): Promise<boolean> {
    try {
      return !(await this.deps.autonomyAllowed());
    } catch (error) {
      this.event('error', { stage: 'release_autonomy', message: errorMessage(error) });
      return false;
    }
  }

  /** Keg accepted it (the record names this release's anchor and head): Keg decides from here. Otherwise it ended here. */
  private async afterRun(row: ReleaseRow, result: RunResult, plan: Plan): Promise<void> {
    const { outcome, stopped } = result;
    if (this.adoptRecord(row) !== undefined) {
      await this.fileMinorFindings(row, plan, this.deps.redactor.redact(outcome.output));
      return;
    }
    if (stopped !== undefined) {
      await this.end(row, 'abandoned', stopped);
      return;
    }
    const output = this.deps.redactor.redact(outcome.output);
    const said = lastLine(output);
    // BULLPEN-163 (review): final only when the change itself was refused (tests failed or the reviewer blocked it).
    // Clone, npm ci, Keg unreachable or busy, a reviewer outage: passing trouble, tried again after the back-off.
    if (outcome.step === 'self-deploy' && outcome.code === EXIT_CHANGE_REFUSED) {
      // BULLPEN-185: this commit is never retried, so what the reviewer found goes on its release_failed event.
      const findings = reviewerFindings(output);
      // BULLPEN-236: the blocking findings are kept on the release row for Leon, and one that blocked before is filed.
      const blocking = blockingFindings(output);
      if (blocking.length > 0) {
        recordFindings(this.deps.db, row.id, blocking);
        await this.fileRepeatedFindings(row, plan, blocking);
      }
      const named = blamedTickets(output);
      const blockReason = blocking.length > 0 ? untruncatedBlockingText(output) : `refused, the reviewer gave no readable reason (release ${row.id})`;
      recordReviewerBlock(this.deps.db, this.deps.redactor, this.deps.projectName, { release: row.id, blocked: named.length > 0 ? named : row.tickets, reason: blockReason, planHead: plan.mainHead });
      // BULLPEN-201: a block pinned on some tickets holds only their change; the rest ship on the next beat.
      if (await this.holdBlamed(row, plan, blamedTickets(output), findings)) return;
      // Agent-fixable (tests or the reviewer refused the change): the agent gets it on its tickets, Kevin is not told.
      const reason = `the change was refused: ${said}`;
      await this.end(row, 'failed', reason, undefined, findings === undefined ? {} : { findings }, blocking, { tellKevin: false });
      const unhandled = await this.returnToAgent(row, reason, findings, blamedTickets(output));
      if (unhandled.length > 0) await this.noticeFailed(unhandled, reason, blocking);
      return;
    }
    const kegBusy = outcome.step === 'self-deploy' && outcome.code === EXIT_KEG_BUSY;
    const frozenText = outcome.step === 'self-deploy' ? said : '';
    await this.defer(row, `${outcome.step} did not finish (exit ${outcome.code}): ${said}`, deferralKind(kegBusy, frozenText));
  }

  /**
   * BULLPEN-201 (decision 6): the reviewer pinned its block on `blamed`. Main is left as it is: Bullpen builds a temporary
   * candidate from the last live release with every unreleased commit but the held tickets' and their dependents'
   * (candidate.ts), then releases that exact candidate at once, retested and reviewed again with every gate. Each held
   * ticket goes back for rework with the findings; Kevin hears once, as news. False (nothing held, the release fails
   * whole, as before) when Keg records no base, the block cannot be pinned on a strict part of the release, or no
   * candidate can be built (a conflict no ticket can carry, everything would be held, main moved).
   */
  private async holdBlamed(row: ReleaseRow, plan: Plan, blamed: readonly string[], findings: string | undefined, retry = false): Promise<boolean> {
    const delivered = plan.tickets.filter((id) => !plan.reverted.includes(id));
    if (plan.base === undefined || blamed.length === 0 || !blamed.every((id) => delivered.includes(id)) || blamed.length >= delivered.length) return false;
    let candidate: Candidate;
    try {
      candidate = await this.deps.supervisor.buildCandidate(this.deps.projectName, { releaseId: randomBytes(RELEASE_ID_BYTES).toString('hex'), expectedHead: plan.mainHead, base: plan.base, held: [...plan.held, ...blamed], alreadyLive: plan.alreadyLive });
    } catch (error) {
      this.event('error', { stage: 'release_hold_failed', release: row.id, held: blamed, message: errorMessage(error) });
      return false;
    }
    try {
      const next = await this.candidatePlan(plan, candidate, blamed);
      const newlyHeld = candidate.held.filter((id) => !plan.held.includes(id));
      const reason = `the reviewer held ${blamed.join(', ')}; candidate ${candidate.bundle.commit.slice(0, 12)} releases the rest without ${newlyHeld.join(', ')}`;
      // Not final yet: if the candidate cannot go out now (a pacer denial, Keg busy), main's head is tried again later.
      // A candidate no ticket may name (only unknown untrusted ones left) is final, as plan()'s blockOnUnknown is.
      endRelease(this.deps.db, row.id, { state: next === undefined ? 'failed' : 'abandoned', reason, at: this.deps.now().toISOString() });
      this.event('deploy', { stage: 'release_held', release: row.id, held: newlyHeld, blamed, candidate: candidate.bundle.commit, branch: candidate.branch, tickets: next?.tickets ?? [], ...(findings === undefined ? {} : { findings }) });
      recordHeld(this.deps.db, plan.mainRowId ?? row.id, candidate.held, [...new Set([...plan.blamed, ...blamed])]);
      if (!retry) await this.sendBack(row, newlyHeld, blamed, findings);
      const rest = next?.tickets ?? [];
      const dependents = newlyHeld.filter((id) => !blamed.includes(id));
      await this.noticeOnce({
        kind: 'job_report',
        message: 'release.held',
        ref: `release:${row.head}:held`,
        tickets: newlyHeld.map((id) => ({ id })),
        text: `The release reviewer found a problem in ${blamed.join(', ')}, so Bullpen holds that change back${dependents.length === 0 ? '' : ` (with ${dependents.join(', ')}, which build on it)`}${next === undefined ? '. What is left names only tickets Workbench does not have, so nothing ships until main moves' : ` and releases the rest (${rest.join(', ')}) without it`}. Main is unchanged; the held work goes back for rework. Nothing for you to do.`,
      });
      if (next === undefined) {
        this.event('deploy', { stage: 'release_candidate_unnamed', release: row.id, candidate: candidate.bundle.commit });
        return true;
      }
      // The candidate is a release of its own: it asks the pacer again, like any release (BULLPEN-166).
      const candidateAuth = await this.releaseAuth(next.head);
      if (candidateAuth === undefined) return true;
      await this.release(next, candidateAuth);
      return true;
    } finally {
      this.deps.removeBundle(candidate.bundle);
    }
  }

  /** Never a whole-main review of held work: a candidate that cannot be rebuilt now is tried again later. */
  private async rebuildHeld(id: string, plan: Plan, held: readonly string[]): Promise<void> {
    if (!(await this.holdBlamed(this.rowOf(id), plan, held, undefined, true))) await this.defer(this.rowOf(id), 'the held-out candidate could not be rebuilt');
  }

  /** The candidate's release: only the tickets it carries, named and closed; undefined when no trusted ticket may name it. */
  private async candidatePlan(plan: Plan, candidate: Candidate, blamed: readonly string[]): Promise<Plan | undefined> {
    const shipped = (id: string): boolean => !candidate.held.includes(id);
    const tickets = plan.tickets.filter(shipped);
    const untrusted = plan.untrusted.filter(shipped);
    // As plan() does for main: an untrusted ticket Workbench has names it (Kevin taps); only unknown ones: nothing ships.
    const untrustedKnown = untrusted.filter((id) => !plan.unknown.includes(id));
    if (untrusted.length > 0 && untrustedKnown.length === 0) return undefined;
    const anchor = untrustedKnown[0] ?? (await chooseAnchor(tickets, async (id) => plan.trustedTitles.has(id)));
    if (anchor === undefined) return undefined;
    return {
      ...plan,
      head: candidate.bundle.commit,
      bundle: candidate.bundle,
      commits: plan.commits.filter((commit) => candidate.picked.includes(commit.sha)),
      held: candidate.held,
      blamed: [...new Set([...plan.blamed, ...blamed])],
      // Chained candidates: what earlier live candidates shipped stays shipped, so the next release leaves it out too.
      candidate: { branch: candidate.branch, picked: [...plan.alreadyLive, ...candidate.picked] },
      tickets,
      reverted: plan.reverted.filter(shipped),
      anchor,
      closable: plan.closable.filter(shipped),
      untrusted,
    };
  }

  /** Each newly held ticket goes back for rework with the findings (a failure to update is logged). */
  private async sendBack(row: ReleaseRow, held: readonly string[], blamed: readonly string[], findings: string | undefined): Promise<void> {
    for (const id of held) {
      const why = blamed.includes(id) ? 'The release reviewer held this change' : `This change builds on ${blamed.join(', ')}, which the release reviewer held, so it is held with it`;
      const rework = `${why}: Bullpen released everything else from a candidate without it, and main is unchanged. Fix what the reviewer found and merge the fix to main; the next whole-main release reviews it again.\n\n${findings ?? ''}`.trim();
      try {
        await sendBackHeld({ workbench: this.deps.workbench, isTrusted: this.deps.isTrustedAnchor, redact: (text) => this.deps.redactor.redact(text) }, id, rework);
      } catch (error) {
        this.event('error', { stage: 'release_hold_ticket', release: row.id, ticket: id, message: errorMessage(error) });
      }
    }
  }

  /**
   * BULLPEN-236: a blocking finding that already refused an earlier release (same ticket and file, see findingKey) does
   * not wait for main to move: it is filed once as a fix ticket in Bullpen's project (Workbench's idempotency key is the
   * finding's key), linked to the ticket that caused it, or the release's anchor. A failure to file is logged.
   */
  private async fileRepeatedFindings(row: ReleaseRow, plan: Plan, blocking: readonly StoredFinding[]): Promise<void> {
    const since = new Date(this.deps.now().getTime() - REPEAT_WINDOW_MS).toISOString();
    const earlier = new Set(refusedReleases(this.deps.db, since, row.id).flatMap((release) => release.findings.map(findingKey)));
    const repeated = new Map(blocking.filter((finding) => earlier.has(findingKey(finding))).map((finding) => [findingKey(finding), finding]));
    for (const [key, finding] of repeated) {
      const cause = finding.ticket !== undefined && plan.tickets.includes(finding.ticket) ? finding.ticket : plan.anchor;
      const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
      try {
        const filed = await this.deps.workbench.createTicket({
          projectId: this.deps.workbenchProject,
          title: `Release blocked twice on ${cause}: ${oneLine(finding.text, FINDING_TITLE_CHARS)}`,
          description: [
            `The release reviewer refused main's release again on the same ${finding.severity} finding (last at ${row.head}), so every ticket on main waits on it.`,
            `Linked to ${cause}. Fix it on main; if it is a false positive, say why in the commit subject the reviewer reads.`,
            '',
            `Finding: ${finding.text}`,
          ].join('\n'),
          acceptance: `- The finding is fixed on main, or the reviewer no longer reports it.\n- The next whole-main release is not refused for it.\n- Related: ${cause}.`,
          labels: [FINDING_LABEL],
          status: 'ready',
          priority: BLOCKER_FIX_PRIORITY,
          idempotencyKey: `release-blocker-${digest}`,
        });
        this.event('deploy', { stage: 'release_blocker_filed', release: row.id, cause, filed: filed.id });
      } catch (error) {
        this.event('error', { stage: 'release_blocker_file', release: row.id, cause, message: errorMessage(error) });
      }
    }
  }

  /**
   * BULLPEN-208: a minor finding is for agents, never Kevin: each one of a release Keg accepted is filed as a ticket in
   * Bullpen's project, linked to the ticket that caused it (or the release's anchor when the reviewer could not tell),
   * for the queue to fix. Filed once per release head and finding (Workbench's idempotency key); a failure is logged.
   */
  private async fileMinorFindings(row: ReleaseRow, plan: Plan, output: string): Promise<void> {
    for (const finding of parsedFindings(output).filter((found) => found.severity === 'minor').slice(0, MAX_FINDING_TICKETS)) {
      const cause = finding.ticket !== undefined && plan.tickets.includes(finding.ticket) ? finding.ticket : plan.anchor;
      const digest = createHash('sha256').update(`${row.head}\n${finding.text}`).digest('hex').slice(0, 24);
      const brief = finding.text.length <= FINDING_TITLE_CHARS ? finding.text : `${finding.text.slice(0, FINDING_TITLE_CHARS - 1)}…`;
      try {
        const filed = await this.deps.workbench.createTicket({
          projectId: this.deps.workbenchProject,
          title: `Release reviewer note on ${cause}: ${brief}`,
          description: [
            `Linked to ${cause}: the release reviewer found this in its change when main shipped at ${row.head}.`,
            'A minor finding is for agents: fix it, or close this with the reason it does not apply. It is never shown to Kevin.',
            '',
            `Finding: ${finding.text}`,
          ].join('\n'),
          acceptance: `- The finding is fixed in the code, or this ticket is closed with the reason it does not apply.\n- Related: ${cause}.`,
          labels: [FINDING_LABEL],
          status: 'needs_spec',
          priority: FINDING_PRIORITY,
          idempotencyKey: `release-finding-${digest}`,
        });
        this.event('deploy', { stage: 'release_finding_filed', release: row.id, cause, filed: filed.id });
      } catch (error) {
        this.event('error', { stage: 'release_finding_file', release: row.id, cause, message: errorMessage(error) });
      }
    }
  }

  /** The record `npm run self-deploy` wrote after Keg's 202, when it names this release; marks the row submitted. */
  private adoptRecord(row: ReleaseRow): string | undefined {
    const record = this.deps.readRecord(releasePaths(this.deps.dataDir, row.id).recordFile, row.anchor);
    if (record === undefined || record.commitSha !== row.head) return undefined;
    markSubmitted(this.deps.db, row.id, record.selfDeployId, checkedNotes(record.notes), record.reviewedFiles, this.redactedReview(record.review));
    this.accepted = { id: row.id, atMs: this.deps.now().getTime() };
    this.event('deploy', {
      stage: 'release_submitted',
      release: row.id,
      selfDeployId: record.selfDeployId,
      // BULLPEN-209: how many files the reviewer read whole (the list is on the release row).
      ...(record.reviewedFiles === undefined ? {} : { reviewedFiles: record.reviewedFiles.length }),
    });
    return record.selfDeployId;
  }

  // ---- following an open release -----------------------------------------------------------------

  private async follow(row: ReleaseRow): Promise<void> {
    // Nothing of this release runs in this process (tick returns while one does): what a restart left is cleared.
    if (row.credentialId !== undefined) await this.revoke(row.id, row.credentialId);
    const selfDeployId = row.selfDeployId ?? this.adoptRecord(row);
    // After a restart the acceptance time is not stored: the hold runs from the first look that sees the row submitted.
    if (row.selfDeployId !== undefined && this.accepted?.id !== row.id) this.accepted = { id: row.id, atMs: this.deps.now().getTime() };
    await this.deps.removeWorkspace(row.id);
    if (selfDeployId === undefined) {
      await this.end(row, 'abandoned', 'Bullpen restarted before Keg accepted the release');
      return;
    }
    const status = await this.statusOrGone(row, selfDeployId);
    if (status !== undefined) await this.decide(row, selfDeployId, status);
  }

  /**
   * Keg's status of a submitted self-deploy. When Keg no longer has it (404 or 410), the release ends `abandoned` so the next
   * beat tries the commit again; otherwise a row stuck `submitted` would hold every later release. Other errors throw.
   */
  private async statusOrGone(row: ReleaseRow, selfDeployId: string): Promise<SelfDeployStatus | undefined> {
    try {
      return await this.deps.keg.selfDeploy(selfDeployId);
    } catch (error) {
      if (!(error instanceof KegError) || !GONE_STATUSES.includes(error.status)) throw error;
      await this.end(row, 'abandoned', `self-deploy ${selfDeployId} is gone from Keg (not found); the commit is tried again`);
      return undefined;
    }
  }

  private async decide(row: ReleaseRow, selfDeployId: string, status: SelfDeployStatus): Promise<void> {
    if (status.workbench_task_id !== row.anchor || status.commit_sha !== row.head) {
      await this.end(
        row,
        'failed',
        `Keg's self-deploy ${selfDeployId} is not this release (ticket ${String(status.workbench_task_id)}, commit ${String(status.commit_sha)})`,
      );
      return;
    }
    // BULLPEN-378: while Keg waits for Kevin's tap nothing is swapping in, so starts are not held for it.
    // The swap hold's hour restarts when Kevin's tap moves Keg on: the wait for him is not swap time.
    if (this.awaitingKevin === row.id && status.state !== PENDING_APPROVAL) this.accepted = { id: row.id, atMs: this.deps.now().getTime() };
    this.awaitingKevin = status.state === PENDING_APPROVAL ? row.id : undefined;
    if (status.state === PENDING_APPROVAL) {
      await this.askKevin(row, selfDeployId);
      return;
    }
    if (status.state === SUCCEEDED && status.release_id !== null && status.watch_result === WATCH_PASSED) {
      await this.shipped(row, selfDeployId, status.release_id);
      return;
    }
    if (status.state === SUCCEEDED) {
      await this.end(row, 'failed', `self-deploy ${selfDeployId} succeeded without a passed health watch`);
      return;
    }
    if (!FAILED_STATES.includes(status.state)) return;
    const reason = `self-deploy ${selfDeployId} ${status.state}: ${failureReason(status)}`;
    // Keg's verdicts (rejected, rolled back, superseded) are final; its `failed` (frozen, a build or Keg error) is not.
    if (KEG_VERDICT_STATES.includes(status.state)) await this.end(row, 'failed', reason);
    else await this.defer(row, reason, deferralKind(status.code !== null && KEG_BUSY_CODES.includes(status.code), status.code ?? ''));
  }

  private async shipped(row: ReleaseRow, selfDeployId: string, releaseId: string): Promise<void> {
    const { deps } = this;
    const release = { selfDeployId, releaseId, commit: row.head, watch: WATCH_PASSED, tickets: row.tickets, closable: row.closable };
    const outcome = await closeShippedTickets(
      { workbench: deps.workbench, isTrusted: deps.isTrustedAnchor, redact: (text) => deps.redactor.redact(text), isHeld: (id) => activeHold(deps.db, id, deps.now()) !== undefined },
      release,
    );
    const triesLeft = row.closeAttempts + 1 < MAX_CLOSE_ATTEMPTS;
    // BULLPEN-427: the record sends a ticket still parked on its commit to review, so a close to be retried goes first.
    if (outcome.failed.length > 0 && triesLeft) {
      countCloseAttempt(deps.db, row.id);
      this.event('error', { stage: 'release_close_retry', release: row.id, failed: outcome.failed });
      return;
    }
    const recorded = await recordLive(deps.recordLiveRelease, { projectId: deps.workbenchProject, releaseId, commit: row.head, shipped: row.commits });
    countCloseAttempt(deps.db, row.id);
    // BULLPEN-163 (review): a failed close or record is tried again on later beats (the row stays open) before it is reported.
    if (recorded.state === 'retry' && triesLeft) {
      this.event('error', { stage: 'release_close_retry', release: row.id, failed: outcome.failed, record: recorded });
      return;
    }
    await this.reportLeftOpen(row, selfDeployId, outcome);
    if (recorded.state !== 'recorded') await this.reportUnrecorded(row, recorded.message);
    await this.reportLive(row, selfDeployId);
    endRelease(deps.db, row.id, { state: 'succeeded', reason: `release ${releaseId}`, at: deps.now().toISOString() });
    this.event('deploy', { stage: 'release_live', release: row.id, selfDeployId, releaseId, ...outcome });
  }

  /** BULLPEN-201: told once, not per release: the same refusal would otherwise repeat with every one. */
  private async reportUnrecorded(row: ReleaseRow, message: string): Promise<void> {
    this.event('error', { stage: 'release_record_failed', release: row.id, message });
    await this.noticeOnce({
      kind: 'job_report',
      message: 'release.unrecorded',
      ref: 'release:live-record',
      text: `Bullpen's update is live, but Workbench would not record it (${oneLine(message, FINDING_LINE_CHARS)}), so tickets waiting on it stay blocked until someone records commit ${row.head.slice(0, 12)}.`,
    });
  }

  /** BULLPEN-208: Kevin's "it's live" notice, in the same plain sentences Keg showed him before; none without notes. */
  private async reportLive(row: ReleaseRow, selfDeployId: string): Promise<void> {
    if (row.notes === undefined) return;
    await this.noticeOnce({
      kind: 'job_report',
      message: 'release.live',
      ref: `release:${selfDeployId}:live`,
      text: [`Bullpen's update is live and healthy. ${row.notes.changes.length === 1 ? 'It brings one change' : `It brings ${row.notes.changes.length} changes`}:`, ...notesLines(row.notes)].join('\n'),
    });
  }

  /** Tickets the live release could not close: untrusted ones (never closed by the job) and closes that kept failing. */
  private async reportLeftOpen(row: ReleaseRow, selfDeployId: string, outcome: CloseOutcome): Promise<void> {
    const untrusted = [...new Set([...row.untrusted, ...outcome.skipped.filter((skip) => skip.status === UNTRUSTED_SKIP).map((skip) => skip.ticket)])];
    if (untrusted.length > 0) {
      await this.askOnce({
        message: 'release.untrusted_left_open',
        ref: `release:${selfDeployId}:untrusted`,
        tickets: untrusted.map((id) => ({ id })),
        text: `Self-deploy ${selfDeployId} is live and carries ${untrusted.join(', ')}, which a trusted creator did not file, so Bullpen left them open. Close them if the work is right?`,
      }, LEFT_OPEN_OPTIONS);
    }
    if (outcome.failed.length === 0) return;
    const stranded = outcome.failed.map((failure) => failure.ticket);
    await this.askOnce({
      message: 'release.close_failed',
      ref: `release:${selfDeployId}:stranded`,
      tickets: stranded.map((id) => ({ id })),
      text: `Self-deploy ${selfDeployId} is live, but Bullpen could not close ${stranded.join(', ')} after ${MAX_CLOSE_ATTEMPTS} tries (${outcome.failed[0]?.message ?? ''}). Close them now?`,
    }, LEFT_OPEN_OPTIONS);
  }

  private redactedReview(review: ReleaseReview | undefined): ReleaseReview | undefined {
    if (review?.reason === undefined) return review;
    // A placeholder can be longer than the secret: cut again, or the stored verdict would fail its schema and be dropped.
    return { clean: review.clean, reason: this.deps.redactor.redact(review.reason).slice(0, MAX_REASON_CHARS) };
  }

  private async askKevin(row: ReleaseRow, selfDeployId: string): Promise<void> {
    await this.noticeOnce({
      kind: 'approval_request',
      ref: parkNoticeRef(selfDeployId),
      tickets: row.tickets.map((id) => ({ id })),
      text: releaseApproval({
        change: releaseChange(row),
        ...(row.review?.reason === undefined ? {} : { why: row.review.reason }),
        ...adviceOf(row),
        fullList: KEG_STAMP_BOT_URL,
        approveIn: KEG_STAMP_BOT,
      }),
    });
  }

  // ---- ending ------------------------------------------------------------------------------------

  /** Keg is busy: try again after an hour, or once Keg's own limit frees up if that is later. */
  /**
   * Passing trouble: try again later. A try that is not Keg being busy counts toward MAX_DEFERRED_TRIES for this head;
   * the last one is recorded final instead, with one notice naming the error, so a permanent failure stops spending
   * npm ci, the tests and the reviewer every hour.
   */
  private async defer(row: ReleaseRow, reason: string, kind: DeferralKind = 'trouble'): Promise<void> {
    const counts = kind !== 'keg_busy';
    if (counts && deferredTriesOf(this.deps.db, row.head) + 1 >= MAX_DEFERRED_TRIES) {
      await this.end(row, 'failed', `gave up after ${MAX_DEFERRED_TRIES} tries; the last error: ${reason}`);
      return;
    }
    const nowMs = this.deps.now().getTime();
    let retryAtMs = nowMs + (kind === 'frozen' ? FROZEN_RETRY_MS : BUSY_RETRY_MS);
    try {
      const readiness = kegReadiness(await this.deps.keg.selfDeploys(), nowMs);
      if (readiness.kind === 'rate_limited') retryAtMs = Math.max(retryAtMs, readiness.retryAtMs);
    } catch (error) {
      this.event('error', { stage: 'release_defer', release: row.id, message: errorMessage(error) });
    }
    await this.end(row, 'deferred', reason, { retryAfter: new Date(retryAtMs).toISOString(), countsTowardCap: counts });
  }

  private async end(
    row: ReleaseRow,
    state: EndedReleaseState,
    reason: string,
    deferral?: { retryAfter: string; countsTowardCap: boolean },
    detail: { findings?: string } = {},
    blocking: readonly StoredFinding[] = [],
    options: { tellKevin: boolean } = { tellKevin: true },
  ): Promise<void> {
    endRelease(this.deps.db, row.id, {
      state,
      reason,
      at: this.deps.now().toISOString(),
      ...deferral,
    });
    this.event(state === 'failed' ? 'error' : 'deploy', { stage: `release_${state}`, release: row.id, reason, tickets: row.tickets, ...detail });
    if (state === 'failed' && options.tellKevin) await this.noticeFailed(row.tickets, reason, blocking);
  }

  /**
   * A refused change is the agent's to fix. The tickets the reviewer blamed go back to the agent with the reason and the
   * findings; the release's other tickets keep their state. With no blamed ticket of this release (tests name none), all
   * of them go back. Returns the tickets the agent could not be given (not trusted, or unknown to Workbench): Kevin hears of those.
   */
  private async returnToAgent(row: ReleaseRow, reason: string, findings: string | undefined, blamed: readonly string[]): Promise<string[]> {
    const text = `${reason}. Bullpen will not retry this commit; fix what is wrong and merge the fix to main.${findings === undefined ? '' : `\n\n${findings}`}`;
    const named = row.tickets.filter((id) => blamed.includes(id));
    const targets = named.length > 0 ? named : row.tickets;
    const unhandled: string[] = [];
    for (const id of targets) {
      if (!(await this.handBack(row, id, text))) unhandled.push(id);
    }
    return unhandled;
  }

  /**
   * One ticket goes back to the agent; false when it cannot be (not trusted, unknown, or Workbench refused). A one-off
   * Workbench error is retried before Kevin is told, so a passing glitch does not reach him.
   */
  private async handBack(row: ReleaseRow, id: string, text: string): Promise<boolean> {
    const deps = { workbench: this.deps.workbench, isTrusted: this.deps.isTrustedAnchor, redact: (value: string) => this.deps.redactor.redact(value) };
    for (let attempt = 1; attempt < HAND_BACK_ATTEMPTS; attempt += 1) {
      const sent = await sendBackHeldOrNull(deps, id, text);
      if (sent !== undefined) return handBackHandled(sent);
    }
    return sendBackHeldOrNull(deps, id, text).then((sent) => (sent === undefined ? this.failedHandBack(row, id) : handBackHandled(sent)));
  }

  private failedHandBack(row: ReleaseRow, id: string): boolean {
    this.event('error', { stage: 'release_return_ticket', release: row.id, ticket: id, message: 'hand-back failed' });
    return false;
  }

  /** One notice per failure reason and tickets (BULLPEN-163 review): a failed head is not retried, so Kevin hears of it once. BULLPEN-236: it names the reviewer's blocking findings. */
  private async noticeFailed(tickets: readonly string[], reason: string, blocking: readonly StoredFinding[] = []): Promise<void> {
    // Keyed on the reason and the tickets: the same refusal for the same tickets is one notice, while a refusal that
    // holds other tickets still reaches Kevin.
    const ticketKey = [...tickets].sort().join(',');
    await this.noticeOnce({
      kind: 'job_report',
      message: 'release.failed',
      ref: `release:failed:${reason}:${ticketKey}`,
      tickets: tickets.map((id) => ({ id })),
      text: `The release of ${tickets.join(', ')} did not go live, so those tickets stay open: ${reason}.${findingsSentence(blocking)} Bullpen will not retry this commit; it releases again once main moves.`,
    });
  }

  private async revoke(id: string, credentialId: string): Promise<void> {
    try {
      await this.deps.keg.revoke(credentialId);
      setCredentialId(this.deps.db, id, null);
    } catch (error) {
      this.event('error', {
        stage: 'release_revoke',
        release: id,
        message: errorMessage(error),
      });
    }
  }

  private rowOf(id: string): ReleaseRow {
    const row = openRelease(this.deps.db);
    if (row === undefined || row.id !== id) throw new Error(`release ${id} is not open`);
    return row;
  }

  private async askOnce(ask: Omit<Notice, 'kind' | 'buttons'> & { ref: string; message: MessageId }, options: readonly string[]): Promise<void> {
    if (this.deps.notify === undefined || noticeRecorded(this.deps.db, 'question', ask.ref)) return;
    const askId = appendEvent(this.deps.db, this.deps.redactor, { actor: ACTOR, kind: 'ask', payload: { question: ask.text, options } });
    const tickets = (ask.tickets ?? []).map((heading) => heading.id);
    await this.noticeOnce({ ...ask, kind: 'question', buttons: askButtons(askId, options), decision: { tickets, key: ask.ref } });
  }

  /** Sends a notice unless one of its kind and ref was ever recorded. A failed send is logged, never thrown. */
  private async noticeOnce(notice: Notice & { ref: string }): Promise<void> {
    const notify = this.deps.notify;
    if (notify === undefined || noticeRecorded(this.deps.db, notice.kind, notice.ref)) return;
    try {
      await notify(notice);
    } catch (error) {
      this.event('error', {
        stage: 'release_notice',
        message: errorMessage(error),
      });
    }
  }

  private event(kind: EventKind, payload: Record<string, unknown>): void {
    appendEvent(this.deps.db, this.deps.redactor, {
      actor: ACTOR,
      kind,
      project: this.deps.projectName,
      payload,
    });
  }
}
