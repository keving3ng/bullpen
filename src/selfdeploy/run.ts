import { dirname, join } from 'node:path';
import { blockedTickets, isOverrulable, runReviewer, toKegReview } from './reviewer.js';
import type { ClaudeRunner, ReviewFinding, ReviewTicket, ReviewVerdict } from './reviewer.js';
import { awaitSelfDeployOutcome, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_TIMEOUT_MS, failureReason } from './await-outcome.js';
import type { PollSettings, SelfDeployOutcome } from './await-outcome.js';
import { COMMIT_SHA_PATTERN, lastSucceededCommit, listRecentSelfDeploys, liveReleaseCommit, refusalReason, submitSelfDeploy } from './submit.js';
import type { KegConnection, SelfDeployAccepted, SelfDeploySubmission } from './submit.js';
import type { KegReview } from './reviewer.js';
import { riskCategories } from './risk.js';
import { notesSummary, notesTitle, parseReleasePlain, RELEASE_PLAIN_ENV, writeReleaseNotes } from './plain-notes.js';
import type { ReleaseNotes, ReleaseTicketInput } from './plain-notes.js';
import { baseProblem, handOffNote, parseAlsoTickets, ticketsNamedBy } from './scope-check.js';
import type { RangeCommit } from './scope-check.js';
import { sleep } from '../async.js';

/** Runs `git <args>` in the worktree; resolves to trimmed stdout, rejects on a non-zero exit. */
export type GitRunner = (args: string[]) => Promise<string>;

export interface SelfDeployDeps {
  git: GitRunner;
  /** Runs the project's tests (`npm test`); resolves true when they pass. */
  runTests: () => Promise<boolean>;
  claude: ClaudeRunner;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  readTextFile: (path: string) => Promise<string>;
  /** Writes (replacing) a small file: the self-deploy record. */
  writeTextFile: (path: string, content: string) => Promise<void>;
  /** Registers the Keg token with the caller's redactor before anything can print it. */
  registerSecret: (value: string) => void;
  print: (line: string) => void;
  /** How the script waits for Keg's outcome; tests shorten it. Defaults: every 20 s for 15 min, real time. */
  poll?: Partial<PollSettings>;
}

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
/** Keg holds the self-deploy for Kevin's tap on keg-stamper: the coordinator reports blocked (user_input). */
export const EXIT_AWAITING_APPROVAL = 3;
/**
 * BULLPEN-163: Keg refused for a reason that is not the change (frozen, rate limited, another self-deploy in flight):
 * nothing was deployed; the coordinator leaves the ticket blocked for the release job, which tries again later.
 * BULLPEN-201: also when main carries other tickets not live yet: the release job ships main whole with them.
 */
export const EXIT_KEG_BUSY = 4;
/** BULLPEN-201: printed before the refusal when a reviewer block is pinned on some of the release's tickets. */
export const BLOCKED_TICKETS_PREFIX = 'reviewer blocked tickets: ';
/**
 * BULLPEN-163: the change itself was refused: the tests failed or the reviewer blocked it. Nothing was submitted; the
 * release job does not try this commit again. Any other failure (exit 1) is treated as passing trouble and retried.
 */
export const EXIT_CHANGE_REFUSED = 5;
/** Keg's refusal codes that mean "not now" rather than "not this change". */
export const KEG_BUSY_CODES: readonly string[] = ['self_deploy_frozen', 'self_deploy_rate_limited', 'self_deploy_in_flight'];
const MS_PER_MINUTE = 60_000;

/** The last resort when neither Keg's base nor the ticket's commits give a diff base: review the last commit only. */
export const FALLBACK_DIFF_BASE = 'HEAD~1';
const REMOTE = 'origin';
const MAIN_REF = 'origin/main';
const MAX_TITLE_CHARS = 120;

interface RunSettings {
  ticket: ReviewTicket;
  kegUrl: string;
  agent: string;
  tokenFile: string;
  /** BULLPEN_SELF_DEPLOY_FILE: unset outside a coordinator run, where there is no supervisor to read it. */
  recordFile: string | undefined;
  /** BULLPEN-208: the release job's tickets for the plain notes; undefined for a coordinator's own self-deploy. */
  releasePlain: ReleaseTicketInput[] | undefined;
}

/**
 * BULLPEN-163: the release job's attempt id, added to Keg's idempotency key so each retry is a new request. It is read
 * only from this file next to the Keg token file, which the release job creates in its own workspace (never from env).
 */
export const ATTEMPT_FILE_NAME = 'self-deploy-attempt';
/** Short lower-case hex or letters, so the idempotency key stays within Keg's limit. */
const ATTEMPT_PATTERN = /^[a-z0-9]{1,32}$/;
const NOT_FOUND_CODE = 'ENOENT';

/** The attempt id beside the token file, or undefined when there is none (not the release job: refused, BULLPEN-381). */
async function readAttempt(deps: SelfDeployDeps, tokenFile: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await deps.readTextFile(join(dirname(tokenFile), ATTEMPT_FILE_NAME));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === NOT_FOUND_CODE) return undefined;
    throw error;
  }
  const attempt = raw.trim();
  if (!ATTEMPT_PATTERN.test(attempt)) throw new Refusal(`${ATTEMPT_FILE_NAME} must hold 1-32 of a-z 0-9`);
  return attempt;
}

class Refusal extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = EXIT_FAIL) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Keg's verdict on an accepted self-deploy: printed as is, it is already the whole reason. */
class OutcomeRefusal extends Refusal {}

/** BULLPEN-201: the release is the release job's (main carries other tickets): a note, printed as is, never a failure. */
class HandOff extends OutcomeRefusal {
  constructor(note: string) {
    const lines = note.split('\n');
    const summary = lines.pop() ?? '';
    super([...lines, `self-deploy handed to the release job: ${summary}`].join('\n'), EXIT_KEG_BUSY);
  }
}

function pollSettingsFrom(deps: SelfDeployDeps): PollSettings {
  return {
    intervalMs: deps.poll?.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: deps.poll?.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    sleep: deps.poll?.sleep ?? sleep,
    now: deps.poll?.now ?? Date.now,
  };
}

/** Done means live and healthy: only `succeeded` returns; every other outcome is a Refusal with its exit code. */
function reportOutcome(deps: SelfDeployDeps, id: string, outcome: SelfDeployOutcome, timeoutMs: number): void {
  if (outcome.kind === 'succeeded') {
    const { state, release_id: releaseId, watch_result: watch } = outcome.status;
    deps.print(JSON.stringify({ self_deploy_id: id, state, release_id: releaseId, watch }));
    return;
  }
  if (outcome.kind === 'pending_approval') {
    throw new OutcomeRefusal(`self-deploy waiting for Kevin's approval (keg-stamper): ${id}`, EXIT_AWAITING_APPROVAL);
  }
  if (outcome.kind === 'failed') {
    throw new OutcomeRefusal(`self-deploy ${outcome.status.state}: ${failureReason(outcome.status)} (${id})`);
  }
  throw new OutcomeRefusal(`self-deploy still ${outcome.lastState} after ${timeoutMs / MS_PER_MINUTE} min: ${id}`);
}

function required(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]?.trim();
  if (value === undefined || value === '') throw new Refusal(`${key} is not set`);
  return value;
}

/** WORKBENCH_TASK_ID, KEG_URL, KEG_TOKEN_FILE and KEG_AGENT come from the supervisor; the title falls back to the ticket id. */
function settingsFrom(env: Record<string, string | undefined>): RunSettings {
  const id = required(env, 'WORKBENCH_TASK_ID');
  const givenTitle = env['BULLPEN_TICKET_TITLE']?.trim() ?? '';
  const title = givenTitle === '' ? id : givenTitle;
  const ticket = { id, title: title.slice(0, MAX_TITLE_CHARS), acceptance: env['BULLPEN_TICKET_ACCEPTANCE'] ?? '' };
  const recordFile = env['BULLPEN_SELF_DEPLOY_FILE']?.trim();
  let releasePlain: ReleaseTicketInput[] | undefined;
  try {
    releasePlain = parseReleasePlain(env[RELEASE_PLAIN_ENV]);
  } catch (error) {
    throw new Refusal(`${RELEASE_PLAIN_ENV} is not valid: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
  }
  return {
    releasePlain,
    ticket,
    kegUrl: required(env, 'KEG_URL'),
    agent: required(env, 'KEG_AGENT'),
    tokenFile: required(env, 'KEG_TOKEN_FILE'),
    recordFile: recordFile === '' ? undefined : recordFile,
  };
}

/** Keg deploys only commits on main: the tree must be clean and HEAD must be origin/main. */
async function requireHeadOnMain(git: GitRunner): Promise<string> {
  const status = await git(['status', '--porcelain']);
  if (status !== '') throw new Refusal('working tree is not clean: commit and push to main first');
  await git(['fetch', REMOTE]);
  const head = await git(['rev-parse', 'HEAD']);
  const main = await git(['rev-parse', MAIN_REF]);
  if (head !== main) throw new Refusal(`HEAD ${head} is not ${MAIN_REF} ${main}: push to main first`);
  return head;
}

async function readToken(deps: SelfDeployDeps, tokenFile: string): Promise<string> {
  const token = (await deps.readTextFile(tokenFile)).trim();
  if (token === '') throw new Refusal('the Keg token file is empty');
  deps.registerSecret(token);
  return token;
}

async function isAncestor(git: GitRunner, commit: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', commit, 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

/** How far back the ticket-range fallback looks for this ticket's commits. */
const TICKET_HISTORY_LIMIT = 50;
const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x00';
const RECORD_SEPARATOR_FORMAT = '%x1e';
const FIELD_SEPARATOR_FORMAT = '%x00';

/** Keg's own base: the commit on its newest release, when it records one. Undefined when unknown or unreadable. */
async function kegBase(deps: SelfDeployDeps, connection: KegConnection): Promise<string | undefined> {
  try {
    return await liveReleaseCommit(connection, deps.fetch);
  } catch {
    // The minted credential may not read releases: the newest succeeded self-deploy is the next best guess.
  }
  try {
    return lastSucceededCommit(await listRecentSelfDeploys(connection, deps.fetch));
  } catch {
    return undefined;
  }
}

function mentionsTicket(message: string, ticketId: string): boolean {
  const escaped = ticketId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9-])${escaped}([^A-Za-z0-9]|$)`, 'i').test(message);
}

/**
 * The parent of the oldest of the last TICKET_HISTORY_LIMIT commits whose message names the ticket, so the
 * reviewer sees every commit of the ticket (and anything landed between them). Undefined when none names it.
 */
async function ticketRangeBase(git: GitRunner, ticketId: string): Promise<string | undefined> {
  // git expands %x00 and %x1e itself: a raw NUL in an argument is refused by execFile.
  const log = await git(['log', '-n', String(TICKET_HISTORY_LIMIT), `--format=%H${FIELD_SEPARATOR_FORMAT}%B${RECORD_SEPARATOR_FORMAT}`, 'HEAD']);
  let oldest: string | undefined;
  for (const record of log.split(RECORD_SEPARATOR)) {
    const [sha, message] = record.trim().split(FIELD_SEPARATOR);
    if (sha === undefined || message === undefined || !COMMIT_SHA_PATTERN.test(sha)) continue;
    if (mentionsTicket(message, ticketId)) oldest = sha;
  }
  return oldest === undefined ? undefined : `${oldest}~1`;
}

/** A failed `git log` falls through to HEAD~1 rather than aborting the self-deploy. */
async function ticketRangeBaseOrUndefined(deps: SelfDeployDeps, ticketId: string): Promise<string | undefined> {
  try {
    return await ticketRangeBase(deps.git, ticketId);
  } catch (error) {
    deps.print(`self-deploy: could not read the ticket's commits: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * The commit to diff against, so the reviewer sees what Keg will classify:
 * 1. Keg's base (its newest release's commit; if releases are unreadable, the newest succeeded self-deploy)
 *    when it is an ancestor of HEAD;
 * 2. else, with no trustworthy base (Keg classifies the request protected), the ticket's own commits:
 *    the parent of the oldest recent commit naming the ticket;
 * 3. else HEAD~1.
 * Only the reviewer sees this diff; Keg classifies against its own recorded base.
 */
async function chooseDiffBaseFrom(deps: SelfDeployDeps, live: string | undefined, ticketId: string): Promise<string> {
  if (live !== undefined && (await isAncestor(deps.git, live))) return live;
  const ticketBase = await ticketRangeBaseOrUndefined(deps, ticketId);
  if (ticketBase !== undefined && (await isAncestor(deps.git, ticketBase))) return ticketBase;
  return FALLBACK_DIFF_BASE;
}

/** The commits `base..HEAD` carries, newest first. */
async function commitsInRange(git: GitRunner, base: string): Promise<RangeCommit[]> {
  const log = await git(['log', `--format=%H${FIELD_SEPARATOR_FORMAT}%B${RECORD_SEPARATOR_FORMAT}`, `${base}..HEAD`]);
  const commits: RangeCommit[] = [];
  for (const record of log.split(RECORD_SEPARATOR)) {
    const [sha, message] = record.trim().split(FIELD_SEPARATOR);
    if (sha === undefined || message === undefined || !COMMIT_SHA_PATTERN.test(sha)) continue;
    commits.push({ sha, subject: message.split('\n')[0] ?? '' });
  }
  return commits;
}

/**
 * BULLPEN-109: a wrong base refuses before the tests and the reviewer run, so they only ever see Keg's diff.
 * BULLPEN-201: a range carrying tickets nobody named is handed to the release job (exit 4, no question for anyone).
 * Returns the range's commits.
 */
async function requireScopedRelease(deps: SelfDeployDeps, settings: RunSettings, live: string | undefined, base: string): Promise<RangeCommit[]> {
  const wrongBase = baseProblem(live, base);
  if (wrongBase !== undefined) throw new Refusal(wrongBase);
  const commits = await commitsInRange(deps.git, base);
  const note = handOffNote({ ticketId: settings.ticket.id, alsoTickets: parseAlsoTickets(deps.env['BULLPEN_SELF_DEPLOY_ALSO']), commits });
  if (note !== undefined) throw new HandOff(note);
  return commits;
}

const TICKET_PREFIX = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/;
const SHORT_SHA = 8;

/** BULLPEN-201: the release's tickets (the released one and every one a commit names), and one line per commit for the reviewer. */
function releaseCommits(ticketId: string, commits: readonly RangeCommit[]): { tickets: string[]; lines: string } {
  const prefix = TICKET_PREFIX.exec(ticketId)?.[1] ?? ticketId;
  const tickets = new Set([ticketId.toUpperCase()]);
  const lines = [...commits].reverse().map((commit) => {
    const named = ticketsNamedBy(commit.subject, prefix);
    named.forEach((id) => tickets.add(id));
    return `${commit.sha.slice(0, SHORT_SHA)} [${named.join(', ') || 'no ticket'}] ${commit.subject}`;
  });
  return { tickets: [...tickets], lines: lines.join('\n') };
}

/** BULLPEN-201: why the release needs Kevin's tap: the high-risk categories it touches and the reviewer's own mark. */
function needsKevinReasons(diff: string, review: ReviewVerdict): string[] {
  const reasons = riskCategories(diff).map(({ category, paths }) => `${category}: ${paths.join(', ')}`);
  return review.needsKevin === undefined ? reasons : [...reasons, `the reviewer: ${review.needsKevin}`];
}

/**
 * BULLPEN-208: a release with plain notes tells Keg (and so Kevin) only those: a plain title, and a review note of why
 * a tap is needed (the high-risk categories) plus the sentences, never the reviewer's findings or paths. The findings
 * stay in this output for the release job, which files each minor one as a ticket. An objection Kevin may overrule
 * (BULLPEN-142, off by default) keeps the reviewer's own words: that is the decision he is asked to make.
 */
function plainRequest(title: string, review: KegReview, verdict: ReviewVerdict, diff: string, notes: ReleaseNotes | undefined): { title: string; review: KegReview } {
  if (notes === undefined || verdict.verdict === 'block') return { title, review };
  const categories = riskCategories(diff).map(({ category }) => category);
  const tap = verdict.needsKevin === undefined ? categories : [...categories, 'something the reviewer wants you to judge'];
  return { title: notesTitle(notes), review: { ...review, reviewer_summary: notesSummary(notes, tap) } };
}

/**
 * One line per finding, read back by the release job (FINDING_LINES, src/release/job.ts). BULLPEN-210: the line carries
 * the finding's status, kind and whether it blocks, then where it is, its title, and the command that reproduces it,
 * on one line however the reviewer wrapped them.
 */
function findingLine(finding: ReviewFinding): string {
  const ticket = finding.ticket === undefined ? '' : ` [${finding.ticket}]`;
  const kind = finding.kind === 'other' ? '' : `, ${finding.kind}`;
  const where = finding.file === '' ? '' : `${finding.file}${finding.line === undefined ? '' : `:${finding.line}`}: `;
  const reproduce = finding.reproduce === '' ? 'Reproduce: none.' : `Reproduce: \`${finding.reproduce}\` Expected: ${finding.expected || 'not given'}.`;
  return `reviewer ${finding.severity}${ticket} (${finding.status}${kind}, ${finding.blocking ? 'blocking' : 'not blocking'}): ${where}${finding.text} ${reproduce}`.replace(/\s+/g, ' ');
}

function printFindings(deps: SelfDeployDeps, review: ReviewVerdict): void {
  for (const finding of review.findings) deps.print(findingLine(finding));
}

/** BULLPEN_SELF_DEPLOY_OBJECTED=on (BULLPEN-142): a block with no critical finding goes to Keg as "objected" for Kevin to overrule. Off by default. */
export const OBJECTED_FLAG_ENV = 'BULLPEN_SELF_DEPLOY_OBJECTED';
const OBJECTED_FLAG_ON = 'on';

function objectionsOverrulable(deps: SelfDeployDeps): boolean {
  return deps.env[OBJECTED_FLAG_ENV]?.trim().toLowerCase() === OBJECTED_FLAG_ON;
}

/**
 * BULLPEN-209: each changed file with the ticket of the oldest commit in `base..HEAD` that touched it and names one, so
 * a large diff is split by ticket first. Empty when the log cannot be read: the diff is then split by file only.
 */
async function fileTicketsOf(deps: SelfDeployDeps, base: string, ticketId: string): Promise<Map<string, string>> {
  const prefix = TICKET_PREFIX.exec(ticketId)?.[1] ?? ticketId;
  const fileTickets = new Map<string, string>();
  let log: string;
  try {
    log = await deps.git(['log', '--reverse', '--no-renames', '--name-only', `--format=${RECORD_SEPARATOR_FORMAT}%s`, `${base}..HEAD`]);
  } catch {
    return fileTickets;
  }
  for (const record of log.split(RECORD_SEPARATOR)) {
    const [subject = '', ...paths] = record.split('\n');
    const ticket = ticketsNamedBy(subject, prefix)[0];
    const fresh = paths.map((path) => path.trim()).filter((path) => path !== '' && !fileTickets.has(path));
    if (ticket !== undefined) fresh.forEach((path) => fileTickets.set(path, ticket));
  }
  return fileTickets;
}

/**
 * BULLPEN-209: the reviewer answered for every file the diff changes, counted against git's own list; a review that
 * missed any is not a review (exit 1: the release job tries again, then holds the release for an agent, never Kevin).
 */
async function requireWholeReview(deps: SelfDeployDeps, base: string, review: ReviewVerdict): Promise<void> {
  if (review.verdict === 'not_run') throw new Refusal(`the reviewer did not review the whole change (not_run): ${review.notRun ?? ''}`);
  const changed = (await deps.git(['diff', '--name-only', `${base}..HEAD`])).split('\n').filter((line) => line.trim() !== '').length;
  const reviewed = review.reviewedFiles?.length ?? 0;
  if (reviewed !== changed) throw new Refusal(`the reviewer did not review the whole change (not_run): ${reviewed} of ${changed} files reviewed`);
  deps.print(`self-deploy: the reviewer read all ${changed} changed files`);
}

async function testAndReview(deps: SelfDeployDeps, diff: string, base: string, ticket: ReviewTicket, tickets: readonly string[]): Promise<ReviewVerdict> {
  const fileTickets = await fileTicketsOf(deps, base, ticket.id);
  const [testsPassed, review] = await Promise.all([deps.runTests(), runReviewer(diff, ticket, deps.claude, fileTickets)]);
  printFindings(deps, review);
  if (!testsPassed) throw new Refusal('tests failed', EXIT_CHANGE_REFUSED);
  await requireWholeReview(deps, base, review);
  if (review.verdict === 'block' && !(objectionsOverrulable(deps) && isOverrulable(review))) {
    // BULLPEN-201: the release job holds only these tickets' changes and ships the rest.
    const blamed = blockedTickets(review, tickets);
    if (blamed !== undefined) deps.print(`${BLOCKED_TICKETS_PREFIX}${blamed.join(', ')}`);
    throw new Refusal('the reviewer blocked the change', EXIT_CHANGE_REFUSED);
  }
  if (review.verdict === 'block') deps.print('self-deploy: the reviewer objected; submitting for Kevin to approve or reject in keg-stamper');
  return review;
}

/** `git diff --shortstat` counts of the reviewed diff (BULLPEN-56: the size shown in Kevin's approval notice). */
export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

function countBefore(line: string, word: RegExp): number {
  const match = word.exec(line);
  return match === null ? 0 : Number(match[1]);
}

/** Parses `N files changed, I insertions(+), D deletions(-)`; an empty stat (no change) is all zeros. Undefined when unreadable. */
export function parseShortstat(output: string): DiffStat | undefined {
  const line = output.trim();
  if (line === '') return { files: 0, insertions: 0, deletions: 0 };
  if (!/^\d+ files? changed/.test(line)) return undefined;
  return {
    files: countBefore(line, /^(\d+) files? changed/),
    insertions: countBefore(line, /(\d+) insertions?\(\+\)/),
    deletions: countBefore(line, /(\d+) deletions?\(-\)/),
  };
}

/** The diff size is only shown to Kevin: a failed or unreadable stat is left out, never a refusal. */
async function diffStatOrUndefined(git: GitRunner, base: string): Promise<DiffStat | undefined> {
  try {
    return parseShortstat(await git(['diff', '--shortstat', `${base}..HEAD`]));
  } catch {
    return undefined;
  }
}

/**
 * Records Keg's id where the supervisor finds it after a restart (the run dir is on the /data volume):
 * Keg's deploy replaces the container this script runs in, so the supervisor may finish the run.
 * A failed write is reported but does not stop the wait: Keg already has the self-deploy.
 */
async function recordSelfDeploy(deps: SelfDeployDeps, settings: RunSettings, accepted: SelfDeployAccepted, commitSha: string, review: { diff: DiffStat | undefined; reviewedFiles: string[] }, notes: ReleaseNotes | undefined): Promise<void> {
  if (settings.recordFile === undefined) {
    deps.print('self-deploy: BULLPEN_SELF_DEPLOY_FILE is not set; not recording the self_deploy_id');
    return;
  }
  const { diff, reviewedFiles } = review;
  const record = { self_deploy_id: accepted.self_deploy_id, ticket: settings.ticket.id, commit_sha: commitSha, ...(diff === undefined ? {} : { diff }), reviewed_files: reviewedFiles, ...(notes === undefined ? {} : { notes }) };
  try {
    await deps.writeTextFile(settings.recordFile, `${JSON.stringify(record)}\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.print(`self-deploy: could not record the self_deploy_id: ${reason}`);
  }
}

async function submitOrRefuse(connection: KegConnection, submission: SelfDeploySubmission, fetchFn: typeof fetch): Promise<SelfDeployAccepted> {
  try {
    return await submitSelfDeploy(connection, submission, fetchFn);
  } catch (error) {
    const reason = refusalReason(error);
    throw new Refusal(`keg refused: ${reason}`, KEG_BUSY_CODES.includes(reason) ? EXIT_KEG_BUSY : EXIT_FAIL);
  }
}

/**
 * BULLPEN-381: set only in a coordinator run's env (coordinator/env.ts), never in the release job's workspace. A run
 * merges to main and leaves the release to the release job. An early error only, not enforcement: a run controls its
 * own env. See requireReleaseAttempt for why neither local check is a security boundary.
 */
const RUN_RESULT_FILE_ENV = 'BULLPEN_RESULT_FILE';

function refuseCoordinatorRun(env: Record<string, string | undefined>): void {
  if (env[RUN_RESULT_FILE_ENV] === undefined) return;
  throw new Refusal('a Bullpen run never deploys: the release job ships main once the change is merged');
}

/**
 * BULLPEN-381: an early error, not enforcement. The release job always writes the attempt file beside the Keg token
 * (release/workspace.ts), so a self-deploy without one is refused before git, the token or anything else. A run can
 * forge the file in its own run dir, so this only stops a run that follows stale instructions; the boundary is Keg
 * refusing a run's credential (BULLPEN-391 and the Keg-side ticket).
 */
async function requireReleaseAttempt(deps: SelfDeployDeps, tokenFile: string): Promise<string> {
  const attempt = await readAttempt(deps, tokenFile);
  if (attempt === undefined) throw new Refusal(`only the release job self-deploys: no release attempt file (${ATTEMPT_FILE_NAME}) beside the Keg token`);
  return attempt;
}

async function deploy(deps: SelfDeployDeps): Promise<void> {
  refuseCoordinatorRun(deps.env);
  const settings = settingsFrom(deps.env);
  const attempt = await requireReleaseAttempt(deps, settings.tokenFile);
  const commitSha = await requireHeadOnMain(deps.git);
  const token = await readToken(deps, settings.tokenFile);
  const connection: KegConnection = { kegUrl: settings.kegUrl, agent: settings.agent, token };
  const live = await kegBase(deps, connection);
  const base = await chooseDiffBaseFrom(deps, live, settings.ticket.id);
  const range = releaseCommits(settings.ticket.id, await requireScopedRelease(deps, settings, live, base));
  deps.print(`self-deploy: reviewing ${base}..${commitSha} and running tests`);
  const diff = await deps.git(['diff', `${base}..HEAD`]);
  const verdict = await testAndReview(deps, diff, base, { ...settings.ticket, commits: range.lines }, range.tickets);
  const needsKevin = needsKevinReasons(diff, verdict);
  if (needsKevin.length > 0) deps.print(`self-deploy: needs Kevin's approval (${needsKevin.join('; ')}); Keg holds it for his tap`);
  const kegReview = toKegReview(verdict, objectionsOverrulable(deps), needsKevin);
  const diffStat = await diffStatOrUndefined(deps.git, base);
  // Unreachable: testAndReview refuses a review that cannot be submitted.
  if (kegReview === undefined) throw new Refusal('the reviewer blocked the change');
  const notes = settings.releasePlain === undefined ? undefined : await writeReleaseNotes(settings.releasePlain, deps.claude);
  const { title, review } = plainRequest(settings.ticket.title, kegReview, verdict, diff, notes);
  const submission = { commitSha, workbenchTaskId: settings.ticket.id, title, review, ...(notes === undefined ? {} : { notes }), attempt };
  const accepted = await submitOrRefuse(connection, submission, deps.fetch);
  deps.print(JSON.stringify(accepted));
  await recordSelfDeploy(deps, settings, accepted, commitSha, { diff: diffStat, reviewedFiles: verdict.reviewedFiles ?? [] }, notes);
  const poll = pollSettingsFrom(deps);
  const outcome = await awaitSelfDeployOutcome(connection, accepted.self_deploy_id, accepted.state, deps.fetch, poll);
  reportOutcome(deps, accepted.self_deploy_id, outcome, poll.timeoutMs);
}

/** The whole self-deploy; resolves to the process exit code. Never prints the Keg token. */
export async function runSelfDeploy(deps: SelfDeployDeps): Promise<number> {
  try {
    await deploy(deps);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof OutcomeRefusal) {
      error.message.split('\n').forEach((line) => deps.print(line));
      return error.exitCode;
    }
    const reason = error instanceof Error ? error.message : String(error);
    deps.print(`self-deploy failed: ${reason}`);
    return error instanceof Refusal ? error.exitCode : EXIT_FAIL;
  }
}
