import { runReviewer, toKegReview } from './reviewer.js';
import type { ClaudeRunner, ReviewTicket, ReviewVerdict } from './reviewer.js';
import { awaitSelfDeployOutcome, DEFAULT_POLL_INTERVAL_MS, DEFAULT_POLL_TIMEOUT_MS, failureReason } from './await-outcome.js';
import type { PollSettings, SelfDeployOutcome } from './await-outcome.js';
import { lastSucceededCommit, listRecentSelfDeploys, refusalReason, submitSelfDeploy } from './submit.js';
import type { KegConnection, SelfDeployAccepted, SelfDeploySubmission } from './submit.js';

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
const MS_PER_MINUTE = 60_000;

/** Used when Keg has no succeeded self-deploy to diff against: review the last commit only. */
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  return {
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

/**
 * The commit to diff against: Keg's newest succeeded self-deploy when it is an ancestor of HEAD,
 * else HEAD~1. Only the reviewer sees this diff; Keg classifies against its own recorded base.
 */
export async function chooseDiffBase(deps: SelfDeployDeps, connection: KegConnection): Promise<string> {
  let live: string | undefined;
  try {
    live = lastSucceededCommit(await listRecentSelfDeploys(connection, deps.fetch));
  } catch {
    live = undefined;
  }
  if (live !== undefined && (await isAncestor(deps.git, live))) return live;
  return FALLBACK_DIFF_BASE;
}

function printFindings(deps: SelfDeployDeps, review: ReviewVerdict): void {
  for (const finding of review.findings) deps.print(`reviewer ${finding.severity}: ${finding.text}`);
}

async function testAndReview(deps: SelfDeployDeps, diff: string, ticket: ReviewTicket): Promise<ReviewVerdict> {
  const [testsPassed, review] = await Promise.all([deps.runTests(), runReviewer(diff, ticket, deps.claude)]);
  printFindings(deps, review);
  if (!testsPassed) throw new Refusal('tests failed');
  if (review.verdict === 'block') throw new Refusal('the reviewer blocked the change');
  return review;
}

/**
 * Records Keg's id where the supervisor finds it after a restart (the run dir is on the /data volume):
 * Keg's deploy replaces the container this script runs in, so the supervisor may finish the run.
 * A failed write is reported but does not stop the wait: Keg already has the self-deploy.
 */
async function recordSelfDeploy(deps: SelfDeployDeps, settings: RunSettings, accepted: SelfDeployAccepted, commitSha: string): Promise<void> {
  if (settings.recordFile === undefined) {
    deps.print('self-deploy: BULLPEN_SELF_DEPLOY_FILE is not set; not recording the self_deploy_id');
    return;
  }
  const record = { self_deploy_id: accepted.self_deploy_id, ticket: settings.ticket.id, commit_sha: commitSha };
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
    throw new Refusal(`keg refused: ${refusalReason(error)}`);
  }
}

async function deploy(deps: SelfDeployDeps): Promise<void> {
  const settings = settingsFrom(deps.env);
  const commitSha = await requireHeadOnMain(deps.git);
  const token = await readToken(deps, settings.tokenFile);
  const connection: KegConnection = { kegUrl: settings.kegUrl, agent: settings.agent, token };
  const base = await chooseDiffBase(deps, connection);
  deps.print(`self-deploy: reviewing ${base}..${commitSha} and running tests`);
  const diff = await deps.git(['diff', `${base}..HEAD`]);
  const review = toKegReview(await testAndReview(deps, diff, settings.ticket));
  // Unreachable: testAndReview refuses a blocked review.
  if (review === undefined) throw new Refusal('the reviewer blocked the change');
  const submission = { commitSha, workbenchTaskId: settings.ticket.id, title: settings.ticket.title, review };
  const accepted = await submitOrRefuse(connection, submission, deps.fetch);
  deps.print(JSON.stringify(accepted));
  await recordSelfDeploy(deps, settings, accepted, commitSha);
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
      deps.print(error.message);
      return error.exitCode;
    }
    const reason = error instanceof Error ? error.message : String(error);
    deps.print(`self-deploy failed: ${reason}`);
    return error instanceof Refusal ? error.exitCode : EXIT_FAIL;
  }
}
