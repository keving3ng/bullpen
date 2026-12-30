import { dirname, join } from 'node:path';
import { blockedTickets, KEVIN_DECISIONS_ENV, runReviewer, toKegReview } from './reviewer.js';
import { unreachableLine } from './unreachable.js';
import type { ClaudeRunner, DiffPart, ReviewFinding, ReviewTicket, ReviewVerdict } from './reviewer.js';
import { awaitSelfDeployOutcome, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_TIMEOUT_MS, failureReason } from './await-outcome.js';
import type { PollSettings, SelfDeployOutcome } from './await-outcome.js';
import { COMMIT_SHA_PATTERN, getSelfDeploy, readLiveBase, refusalReason, submitSelfDeploy } from './submit.js';
import type { KegConnection, SelfDeployAccepted, SelfDeploySubmission } from './submit.js';
import type { KegReview } from './reviewer.js';
import type { ReviewedCommit, ReviewerAttestation, Signing } from './reviewer-attestation.js';
import { releaseReviewOf } from './review-record.js';
import { MAX_RESULT_BYTES } from '../coordinator/result.js';
import type { ReleaseReview } from './review-record.js';
import { riskCategories } from './risk.js';
import { readDesignDocs, relevantDesign } from './design-docs.js';
import { notesSummary, notesTitle, parseReleasePlain, plainSentences, releaseDescription, RELEASE_BRANCH_ENV, RELEASE_PLAIN_ENV, writeReleaseNotes } from './plain-notes.js';
import type { ReleaseNotes, ReleaseTicketInput } from './plain-notes.js';
import { baseProblem, handOffNote, parseAlsoTickets, parseCommitList, ticketsNamedBy } from './scope-check.js';
import type { RangeCommit } from './scope-check.js';
import { boundedLog } from '../coordinator/git.js';
import { sleep } from '../async.js';

export type GitRunner = (args: string[]) => Promise<string>;

export interface SelfDeployDeps {
  git: GitRunner;
  runTests: () => Promise<boolean>;
  claude: ClaudeRunner;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  readTextFile: (path: string) => Promise<string>;
  writeTextFile: (path: string, content: string) => Promise<void>;
  registerSecret: (value: string) => void;
  print: (line: string) => void;
  reportUsage: () => void;
  beforeSubmit?: () => Promise<{ go: true; kegToken: string } | { go: false; reason: string }>;
  announceLoosening?: (notice: { commitSha: string; text: string }) => Promise<void>;
  attest?: (reviewed: ReviewedCommit) => Promise<Signing | undefined>;
  poll?: Partial<PollSettings>;
}

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_AWAITING_APPROVAL = 3;
export const EXIT_KEG_BUSY = 4;
export const BLOCKED_TICKETS_PREFIX = 'reviewer blocked tickets: ';
export const REPRODUCE_LABEL = ' Reproduce: ';
export const EXIT_CHANGE_REFUSED = 5;
export const EXIT_HANDED_OFF = 6;
export const ALREADY_LIVE_ENV = 'BULLPEN_SELF_DEPLOY_ALREADY_LIVE';
export const KEG_BUSY_CODES: readonly string[] = ['self_deploy_frozen', 'self_deploy_rate_limited', 'self_deploy_in_flight', 'container_restart_in_progress'];
const MS_PER_MINUTE = 60_000;

export const FALLBACK_DIFF_BASE = 'HEAD~1';
const REMOTE = 'origin';
const MAIN_REF = 'origin/main';
const MAX_TITLE_CHARS = 120;
const MAX_LOOSENS_CHARS = 300;
const UNWRITTEN_RULE = 'What may now happen could not be put in plain words.';
const CUT_RULE = 'There is more than fits here.';
const MAX_LOGGED_LOOSENS_CHARS = 2000;
const MAX_TICKET_IDS = 40;
const KEG_TASK_ID = /^[A-Z][A-Z0-9]{0,15}-[0-9]{1,7}$/;
const PLAIN_DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv'];

interface RunSettings {
  ticket: ReviewTicket;
  kegUrl: string;
  agent: string;
  tokenFile: string;
  recordFile: string | undefined;
  releaseBranch: string | undefined;
  releasePlain: ReleaseTicketInput[] | undefined;
}

export const ATTEMPT_FILE_NAME = 'self-deploy-attempt';
const ATTEMPT_PATTERN = /^[a-z0-9]{1,32}$/;
const NOT_FOUND_CODE = 'ENOENT';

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

class OutcomeRefusal extends Refusal {}

class HandOff extends OutcomeRefusal {
  constructor(note: string) {
    const lines = note.split('\n');
    const summary = lines.pop() ?? '';
    super([...lines, `self-deploy handed to the release job: ${summary}`].join('\n'), EXIT_HANDED_OFF);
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

function settingsFrom(env: Record<string, string | undefined>): RunSettings {
  const id = required(env, 'WORKBENCH_TASK_ID');
  const givenTitle = env['BULLPEN_TICKET_TITLE']?.trim() ?? '';
  const title = givenTitle === '' ? id : givenTitle;
  const ticket = { id, title: title.slice(0, MAX_TITLE_CHARS), acceptance: env['BULLPEN_TICKET_ACCEPTANCE'] ?? '', approvals: env[KEVIN_DECISIONS_ENV] ?? '' };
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
    releaseBranch: env[RELEASE_BRANCH_ENV]?.trim() || undefined,
  };
}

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

const TICKET_HISTORY_LIMIT = 50;
const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x00';
const RECORD_SEPARATOR_FORMAT = '%x1e';
const FIELD_SEPARATOR_FORMAT = '%x00';

async function liveCommitOrFirstRelease(deps: SelfDeployDeps, connection: KegConnection): Promise<string | undefined> {
  const live = await readLiveBase(connection, deps.fetch);
  if (live.kind === 'commit') return live.commit;
  if (live.kind === 'unreadable') throw new Refusal(`could not read from Keg which commit is live, so the review could miss part of what main ships; nothing was reviewed or deployed, try again later (${live.why})`);
  deps.print('self-deploy: Keg records no earlier release of this service, so this is the first one');
  return undefined;
}

function mentionsTicket(message: string, ticketId: string): boolean {
  const escaped = ticketId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9-])${escaped}([^A-Za-z0-9]|$)`, 'i').test(message);
}

async function ticketRangeBase(git: GitRunner, ticketId: string): Promise<string | undefined> {
  const log = await boundedLog((options) => git(['log', ...options, 'HEAD']), { limit: TICKET_HISTORY_LIMIT, fields: ['%H', '%B'] });
  if (log.cutAt !== undefined) throw new Refusal(`Keg records no live commit and main holds more than the ${log.cutAt} commits read, so the review could miss part of what main ships; nothing was reviewed or deployed`);
  const oldest = log.items.filter(([, message]) => mentionsTicket(message, ticketId)).at(-1);
  return oldest === undefined ? undefined : `${oldest[0]}~1`;
}

async function ticketRangeBaseOrUndefined(deps: SelfDeployDeps, ticketId: string): Promise<string | undefined> {
  try {
    return await ticketRangeBase(deps.git, ticketId);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    deps.print(`self-deploy: could not read the ticket's commits: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

async function chooseDiffBaseFrom(deps: SelfDeployDeps, live: string | undefined, ticketId: string): Promise<string> {
  if (live !== undefined) return (await isAncestor(deps.git, live)) ? live : FALLBACK_DIFF_BASE;
  const ticketBase = await ticketRangeBaseOrUndefined(deps, ticketId);
  if (ticketBase !== undefined && (await isAncestor(deps.git, ticketBase))) return ticketBase;
  return FALLBACK_DIFF_BASE;
}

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

async function requireScopedRelease(deps: SelfDeployDeps, settings: RunSettings, live: string | undefined, base: string): Promise<RangeCommit[]> {
  const wrongBase = baseProblem(live, base);
  if (wrongBase !== undefined) throw new Refusal(wrongBase);
  const alreadyLive = parseCommitList(deps.env[ALREADY_LIVE_ENV]);
  const commits = (await commitsInRange(deps.git, base)).filter((commit) => !alreadyLive.has(commit.sha));
  const note = handOffNote({ ticketId: settings.ticket.id, alsoTickets: parseAlsoTickets(deps.env['BULLPEN_SELF_DEPLOY_ALSO']), commits });
  if (note !== undefined) throw new HandOff(note);
  return commits;
}

const TICKET_PREFIX = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/;
const SHORT_SHA = 8;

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

function needsKevinReasons(review: ReviewVerdict): string[] {
  return review.needsKevin === undefined ? [] : [`the reviewer: ${review.needsKevin}`];
}

function plainRequest(title: string, review: KegReview, verdict: ReviewVerdict, diff: string, notes: ReleaseNotes | undefined): { title: string; review: KegReview } {
  if (notes === undefined || verdict.verdict === 'block') return { title, review };
  const tap = verdict.needsKevin === undefined ? [] : [...riskCategories(diff).map(({ category }) => category), 'something the reviewer wants you to judge'];
  const problems = verdict.findings.filter((finding) => finding.severity !== 'minor').length;
  return { title: notesTitle(notes), review: { ...review, reviewer_summary: notesSummary(notes, tap, problems) } };
}

function findingLine(finding: ReviewFinding): string {
  const ticket = finding.ticket === undefined ? '' : ` [${finding.ticket}]`;
  const place = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  const where = finding.file === '' ? '' : `${place}: `;
  const reproduce = finding.reproduce === '' ? 'none' : `\`${finding.reproduce}\` Expected: ${finding.expected || 'not given'}`;
  const labels = [finding.status, finding.kind, finding.blocking ? 'blocking' : 'not blocking'].join(', ');
  return `reviewer ${finding.severity}${ticket} (${labels}): ${where}${finding.text}${REPRODUCE_LABEL}${reproduce}`.replace(/\s+/g, ' ');
}

function printFindings(deps: SelfDeployDeps, review: ReviewVerdict): void {
  for (const item of review.unreachable ?? []) deps.print(unreachableLine(item));
  for (const finding of review.findings) deps.print(findingLine(finding));
}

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

const MEDIA_FILE = /\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|eot|mp3|mp4)$/i;
const BINARY_NUMSTAT = '-\t-\t';

function quotedPath(path: string): string {
  return JSON.stringify(path).replace(/[\u2028\u2029]/g, ' ');
}

async function requireReadableFiles(deps: SelfDeployDeps, base: string): Promise<void> {
  const stats = await deps.git(['diff', `${base}..HEAD`, ...PLAIN_DIFF_FLAGS, '--diff-filter=d', '--numstat', '-z']);
  const unreadable = stats.split('\0').filter((line) => line.startsWith(BINARY_NUMSTAT)).map((line) => line.slice(BINARY_NUMSTAT.length)).filter((path) => !MEDIA_FILE.test(path));
  if (unreadable.length > 0) throw new Refusal(`the reviewer cannot read a changed file that is not a picture, font or recording: ${unreadable.map(quotedPath).join(', ')}`, EXIT_CHANGE_REFUSED);
}

async function requireWholeReview(deps: SelfDeployDeps, base: string, review: ReviewVerdict): Promise<void> {
  if (review.verdict === 'not_run') throw new Refusal(`the reviewer did not review the whole change (not_run): ${review.notRun ?? ''}`);
  const changed = (await deps.git(['diff', `${base}..HEAD`, ...PLAIN_DIFF_FLAGS, '--name-only'])).split('\n').filter((line) => line.trim() !== '').length;
  const reviewed = review.reviewedFiles?.length ?? 0;
  if (reviewed !== changed) throw new Refusal(`the reviewer did not review the whole change (not_run): ${reviewed} of ${changed} files reviewed`);
  deps.print(`self-deploy: the reviewer read all ${changed} changed files`);
}

async function testAndReview(deps: SelfDeployDeps, diff: string, base: string, ticket: ReviewTicket, tickets: readonly string[]): Promise<ReviewVerdict> {
  await requireReadableFiles(deps, base);
  const fileTickets = await fileTicketsOf(deps, base, ticket.id);
  const docs = await readDesignDocs(deps.git, base);
  const about = [ticket.title, ticket.acceptance, ticket.commits ?? ''].join('\n');
  const designFor = (part: DiffPart): string => relevantDesign(docs, part, about);
  const [testsPassed, review] = await Promise.all([deps.runTests(), runReviewer(diff, ticket, deps.claude, fileTickets, designFor)]);
  printFindings(deps, review);
  if (!testsPassed) throw new Refusal('tests failed', EXIT_CHANGE_REFUSED);
  await requireWholeReview(deps, base, review);
  if (review.verdict === 'block') {
    const blamed = blockedTickets(review, tickets);
    if (blamed !== undefined) deps.print(`${BLOCKED_TICKETS_PREFIX}${blamed.join(', ')}`);
    throw new Refusal('the reviewer blocked the change', EXIT_CHANGE_REFUSED);
  }
  return review;
}

function oneLine(words: string): string {
  return words.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

function fittingSentences(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const room = text.slice(0, limit - CUT_RULE.length - 1);
  const whole = room.slice(0, room.lastIndexOf('. ') + 1);
  return `${whole === '' ? '' : `${whole} `}${CUT_RULE}`;
}

function looserRuleOf(loosens: string | undefined): string | undefined {
  return loosens === undefined ? undefined : fittingSentences(plainSentences(oneLine(loosens), UNWRITTEN_RULE), MAX_LOOSENS_CHARS);
}

async function kegReportsLooserRule(deps: SelfDeployDeps, connection: KegConnection, id: string, rule: string): Promise<boolean> {
  try {
    const view = await getSelfDeploy(connection, id, deps.fetch);
    return view.looser_rule === rule && Boolean(view.description);
  } catch (error) {
    deps.print(`self-deploy: could not ask Keg whether it reports the loosened rule: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function announceLoosening(deps: SelfDeployDeps, connection: KegConnection, id: string, loosens: string | undefined, commitSha: string, shipped: string | undefined): Promise<void> {
  const rule = looserRuleOf(loosens);
  if (rule === undefined) return;
  const words = oneLine(loosens ?? '');
  if (rule !== words) deps.print(`self-deploy: the reviewer's full words on the loosened rule: ${words.slice(0, MAX_LOGGED_LOOSENS_CHARS)}`);
  const whatShipped = rule.includes(UNWRITTEN_RULE) && shipped !== undefined ? ` What shipped: ${shipped}` : '';
  const text = `This release loosens a rule: ${rule}${whatShipped} This message needs nothing from you. If you do not want the change, use Roll back once it is live.`;
  deps.print(`self-deploy: ${text}`);
  if (await kegReportsLooserRule(deps, connection, id, rule)) return;
  try {
    await deps.announceLoosening?.({ commitSha, text });
  } catch (error) {
    deps.print(`self-deploy: could not send the loosening notice: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
}

function countBefore(line: string, word: RegExp): number {
  const match = word.exec(line);
  return match === null ? 0 : Number(match[1]);
}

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

async function diffStatOrUndefined(git: GitRunner, base: string): Promise<DiffStat | undefined> {
  try {
    return parseShortstat(await git(['diff', '--shortstat', `${base}..HEAD`]));
  } catch {
    return undefined;
  }
}

function recordText(record: Record<string, unknown>, review: ReleaseReview): string {
  const texts = [review, { clean: review.clean }, undefined].map((kept) => `${JSON.stringify({ ...record, review: kept })}\n`);
  return texts.find((text) => Buffer.byteLength(text) <= MAX_RESULT_BYTES) ?? `${JSON.stringify(record)}\n`;
}

async function recordSelfDeploy(deps: SelfDeployDeps, settings: RunSettings, accepted: SelfDeployAccepted, commitSha: string, review: { diff: DiffStat | undefined; reviewedFiles: string[]; summary: ReleaseReview }, notes: ReleaseNotes | undefined): Promise<void> {
  if (settings.recordFile === undefined) {
    deps.print('self-deploy: BULLPEN_SELF_DEPLOY_FILE is not set; not recording the self_deploy_id');
    return;
  }
  const { diff, reviewedFiles, summary } = review;
  const record = { self_deploy_id: accepted.self_deploy_id, ticket: settings.ticket.id, commit_sha: commitSha, ...(diff === undefined ? {} : { diff }), reviewed_files: reviewedFiles, ...(notes === undefined ? {} : { notes }) };
  try {
    await deps.writeTextFile(settings.recordFile, recordText(record, summary));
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

async function attestationFor(deps: SelfDeployDeps, commitSha: string, verdict: KegReview['reviewer_verdict']): Promise<ReviewerAttestation | undefined> {
  if (verdict === 'objected') return undefined;
  const signing = await deps.attest?.({ commitSha, verdict });
  return signing?.signed === true ? signing.attestation : undefined;
}

const RUN_RESULT_FILE_ENV = 'BULLPEN_RESULT_FILE';

function refuseCoordinatorRun(env: Record<string, string | undefined>): void {
  if (env[RUN_RESULT_FILE_ENV] === undefined) return;
  throw new Refusal('a Bullpen run never deploys: the release job ships main once the change is merged');
}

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
  const live = await liveCommitOrFirstRelease(deps, connection);
  const base = await chooseDiffBaseFrom(deps, live, settings.ticket.id);
  const range = releaseCommits(settings.ticket.id, await requireScopedRelease(deps, settings, live, base));
  deps.print(`self-deploy: reviewing ${base}..${commitSha} and running tests`);
  const diff = await deps.git(['diff', `${base}..HEAD`, ...PLAIN_DIFF_FLAGS]);
  const verdict = await testAndReview(deps, diff, base, { ...settings.ticket, commits: range.lines }, range.tickets);
  const needsKevin = needsKevinReasons(verdict);
  if (needsKevin.length > 0) deps.print(`self-deploy: needs Kevin's approval (${needsKevin.join('; ')}); Keg holds it for his tap`);
  const kegReview = toKegReview(verdict, needsKevin);
  const diffStat = await diffStatOrUndefined(deps.git, base);
  if (kegReview === undefined) throw new Refusal('the reviewer blocked the change');
  const notes = settings.releasePlain === undefined ? undefined : await writeReleaseNotes(settings.releasePlain, deps.claude);
  const { title, review } = plainRequest(settings.ticket.title, kegReview, verdict, diff, notes);
  const description = notes === undefined ? undefined : releaseDescription(notes);
  const looserRule = looserRuleOf(verdict.loosens);
  const told = { releaseBranch: settings.releaseBranch, ticketIds: range.tickets.filter((id) => KEG_TASK_ID.test(id)).slice(0, MAX_TICKET_IDS), ...(description === undefined ? {} : { description }), ...(looserRule === undefined ? {} : { looserRule }) };
  const submission = { commitSha, workbenchTaskId: settings.ticket.id, title, review, ...(notes === undefined ? {} : { notes }), ...told, attempt };
  deps.reportUsage();
  const swap = await deps.beforeSubmit?.();
  if (swap?.go === false) throw new Refusal(`not submitted: ${swap.reason}`, EXIT_KEG_BUSY);
  if (swap !== undefined) connection.token = swap.kegToken;
  const attestation = await attestationFor(deps, commitSha, review.reviewer_verdict);
  const accepted = await submitOrRefuse(connection, { ...submission, attestation }, deps.fetch);
  deps.print(JSON.stringify(accepted));
  const summary = releaseReviewOf(verdict, riskCategories(diff).map(({ category }) => category));
  await recordSelfDeploy(deps, settings, accepted, commitSha, { diff: diffStat, reviewedFiles: verdict.reviewedFiles ?? [], summary }, notes === undefined || looserRule === undefined ? notes : { ...notes, looserRule });
  await announceLoosening(deps, connection, accepted.self_deploy_id, verdict.loosens, commitSha, description);
  const poll = pollSettingsFrom(deps);
  const outcome = await awaitSelfDeployOutcome(connection, accepted.self_deploy_id, accepted.state, deps.fetch, poll);
  reportOutcome(deps, accepted.self_deploy_id, outcome, poll.timeoutMs);
}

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
