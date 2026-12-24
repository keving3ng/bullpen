import { DEFAULT_SHADOW_DAILY_TOKENS, isShadowFunction, SHADOW_FUNCTIONS } from './shadow/settings.js';
import type { ShadowFunction, ShadowSettings } from './shadow/settings.js';
import { DEFAULT_FACTORY_PHASE, FACTORY_PHASES } from './audit/phase.js';
import type { FactoryPhase } from './audit/phase.js';
import type { FailoverCaps } from './usage/failover.js';
import { isIP } from 'node:net';
import { z } from 'zod';
import { parsePrivateTerms } from './blog/check.js';
import { parseSchedule } from './scheduler/schedule.js';
import { deniedPatternProblem } from './coordinator/denied-paths.js';
import { CONDITION_IDS } from './healing/healer.js';
import type { ConditionId } from './healing/healer.js';
import { DEFAULT_WEB_CLIENT_NETS, parseClientNets } from './web/client-gate.js';

const DEFAULT_DATA_DIR = '/data';
const SCREENSHOTS_ON_VALUE = 'on';
const LIVE_CHECK_ON_VALUE = 'on';
const LEON_ADVISOR_ON_VALUE = 'on';
/** BULLPEN-163: new behaviour ships on; exactly this value turns a default-on flag off. */
const FLAG_OFF_VALUE = 'off';
const USAGE_TARGET_ON_VALUE = 'on';
/** BULLPEN-159: the plan's monthly API credit; 0 turns the API-credit tier off. */
const DEFAULT_API_CREDIT_MONTHLY_USD = 100;
const DEFAULT_OPENROUTER_MONTHLY_USD = 25;
export const DEFAULT_FAILOVER_CAPS: FailoverCaps = { apiCreditMonthlyUsd: DEFAULT_API_CREDIT_MONTHLY_USD, openrouterMonthlyUsd: DEFAULT_OPENROUTER_MONTHLY_USD };
const TRUSTED_STARTS_ON_VALUE = 'on';
/**
 * BULLPEN-147: what a live check can rest on: Keg's release row, the health URL, and before/after screenshots.
 * BULLPEN-134 added two a project must name to use (never counted for a project that does not): `health_reasons`
 * (the health URL's JSON `reasons` list gains none during the run) and `ui_smoke` (the commit's `ui-smoke` CI job
 * passed and kept its screenshots artifact, linked with the one before it on main).
 */
export const LIVE_PROOFS = ['release', 'health', 'screenshots', 'health_reasons', 'ui_smoke'] as const;
export type LiveProof = (typeof LIVE_PROOFS)[number];
const ALLOW_UNISOLATED_VALUE = '1';
/** BULLPEN_ROTATION_WRITES: on by default (the vault lets Bullpen write only the canary); this value turns it off. */
const ROTATION_WRITES_OFF_VALUE = '0';
const DEFAULT_CANARY_MAX_AGE_DAYS = '7';
/** BULLPEN-70: one coordinator command's wall-clock limit (a self-deploy fits: tests, reviewer up to 15 min, Keg up to 15 min). */
const DEFAULT_COMMAND_MAX_MINUTES = '45';
/** A run is at most 2 h (MAX_RUN_MS): a longer command limit would never apply. */
const MAX_COMMAND_MINUTES = 120;
/** The derived cap's floor (MIN_MEMORY_CAP_BYTES): one coordinator alone takes about 250 MB. */
const MIN_COORD_MEMORY_MB = 512;
/** A plain positive decimal: digits with an optional fraction (no sign, exponent, unit or Infinity). */
const POSITIVE_DECIMAL_PATTERN = /^\d+(\.\d+)?$/;
/** BULLPEN_TZ when unset. */
export const DEFAULT_TZ = 'America/Toronto';
const DEFAULT_HEARTBEAT_MINUTES = '30';
/** BULLPEN-298: run-limit defaults (see AppConfig.runLimits); the upper bound is the largest a setting may take. */
const DEFAULT_DAYTIME_MAX_RUNS = 3;
const DEFAULT_SPRINT_MAX_RUNS = 3;
export const MAX_RUN_LIMIT = 16;
const HEARTBEAT_MINUTES_ALLOWED: readonly string[] = ['5', '10', '15', '20', '30', '60'];

/** How a project ships: `keg` deploys through Keg, `push` ships when main merges (CI or Pages), `none` never deploys. */
export type ProjectDeploy =
  | { kind: 'keg'; kegService: string; deployCommand: string[] }
  | { kind: 'push' }
  | { kind: 'none' };

/**
 * What a project holds: `code` (the default) or `docs`, a documentation-only repo. A docs project never deploys,
 * its coordinator gets the docs prompt and may change only documentation paths (src/coordinator/docs-guard.ts),
 * and its tickets are low urgency for dispatch and triage (dispatchPriorityOf, LOW_URGENCY_PRIORITY).
 */
export type ProjectKind = 'code' | 'docs';

/**
 * How a coordinator delivers its commit: `push` (the default) pushes main; `pr` pushes branch `bullpen/<ticket id>`,
 * opens a pull request to main and turns on auto-merge, and never pushes main. In PR mode GitHub decides the merge
 * (the repo's rulesets: required checks, Code Owner review); Bullpen watches the PR (src/coordinator/pr-watch.ts).
 */
export type DeliveryMode = 'push' | 'pr';
export const DELIVERY_MODES: readonly DeliveryMode[] = ['push', 'pr'];

/** The default GitHub credential: Kevin's `github-token`, used by every project without github_token_secret. */
export const DEFAULT_GITHUB_TOKEN_SECRET = 'github-token';
/** BULLPEN-63: the Keg CLI clone's own read-only token. */
export const KEG_CLI_TOKEN_SECRET = 'github-keg-cli-token';
/** A per-project GitHub credential must be a vault name of this shape (`github-token-infra`), never another secret. */
export const PROJECT_GITHUB_TOKEN_SECRET_PATTERN = /^github-token-[a-z0-9]+(-[a-z0-9]+)*$/;
export type GithubTokenSecretName = typeof DEFAULT_GITHUB_TOKEN_SECRET | `github-token-${string}`;

export interface ProjectConfig {
  name: string;
  kind: ProjectKind;
  workbenchProject: string;
  repo: string;
  /** The test gate; empty only for a docs project that configures none. */
  testCommand: string[];
  deploy: ProjectDeploy;
  healthUrl?: string;
  /** Workbench ticket id prefix (`ticket_prefix`, upper-cased); when unset, ticketPrefixOf uses the upper-cased workbenchProject. */
  ticketPrefix?: string;
  /** `delivery.mode`: `push` or `pr`; undefined (no `delivery`) is `push`. Read it through deliveryModeOf. */
  deliveryMode?: DeliveryMode;
  /**
   * `github_token_secret`: the vault secret holding this project's own GitHub credential. When set, this
   * project's coordinators and Bullpen's git and GitHub calls for it use only that token, and no other project
   * ever receives it. Unset: `github-token`.
   */
  githubTokenSecret?: GithubTokenSecretName;
  /**
   * `denied_paths` (BULLPEN-62): globs of paths no agent may change (src/coordinator/denied-paths.ts). When set,
   * the coordinator gets no GitHub credential and Bullpen itself pushes after checking every changed path
   * (src/coordinator/guarded-push.ts). Unset or empty: the coordinator pushes as before.
   */
  deniedPaths?: string[];
  /**
   * `reading_list` (BULLPEN-72 trial): triage adds a "Start here" / "Skip" list to the ticket and the coordinator
   * prompt says to begin with it and keep command output small. Unset: no list, no extra prompt text.
   */
  readingList?: boolean;
  /**
   * `live_check_proofs` (BULLPEN-147): which proof sources the live check counts for this project, with
   * BULLPEN_LIVE_CHECK_PROJECTS=on (off, only its `health_reasons` and `ui_smoke` are read). Unset: the built-in
   * enrolment (src/coordinator/live-check-proofs.ts), else not enrolled.
   */
  liveCheckProofs?: LiveProof[];
  /** Set only for a project Bullpen reads from Keg's catalog: the prototype's name (src/prototypes/). Never in projects.json. */
  prototype?: string;
  /** BULLPEN-375: `author`, the name and email of Bullpen's commits to this project. Unset: the global identity. Read it through gitIdentityOf. */
  author?: GitIdentity;
}

/** The project's denied-path globs; empty when it has none (its coordinators push as before). */
export function deniedPathsOf(project: Pick<ProjectConfig, 'deniedPaths'>): readonly string[] {
  return project.deniedPaths ?? [];
}

/** Whether Bullpen, not the coordinator, pushes this project's work after the denied-paths check. */
/** Which Unix user, clones and memory areas a project's coordinator gets. */
export type Sandbox = 'coord' | 'guarded' | 'prototype';

export function sandboxOf(project: Pick<ProjectConfig, 'deniedPaths' | 'prototype'>): Sandbox {
  if (hasGuardedPush(project)) return 'guarded';
  return project.prototype === undefined ? 'coord' : 'prototype';
}

export function hasGuardedPush(project: Pick<ProjectConfig, 'deniedPaths'>): boolean {
  return deniedPathsOf(project).length > 0;
}

/** How this project's coordinators deliver: `pr` only when projects.json says so, else `push` to main. */
export function deliveryModeOf(project: Pick<ProjectConfig, 'deliveryMode'>): DeliveryMode {
  return project.deliveryMode ?? 'push';
}

/** The vault secret of the GitHub token used for this project (and only for this project when it is its own). */
export function githubTokenSecretOf(project: Pick<ProjectConfig, 'githubTokenSecret'>): GithubTokenSecretName {
  return project.githubTokenSecret ?? DEFAULT_GITHUB_TOKEN_SECRET;
}

/** The branch a PR-mode coordinator pushes for a ticket: `bullpen/<ticket id>`. */
export function prBranchFor(ticketId: string): string {
  return `bullpen/${ticketId}`;
}

/** The priority docs tickets are dispatched and paced at, whatever their own: P3, the lowest. */
export const LOW_URGENCY_PRIORITY = 3;

/** The priority a dispatch of this project's ticket is admitted and ordered at: docs tickets never above P3. */
export function dispatchPriorityOf(project: Pick<ProjectConfig, 'kind' | 'prototype'>, ticketPriority: number): number {
  return project.kind === 'docs' || project.prototype !== undefined ? Math.max(ticketPriority, LOW_URGENCY_PRIORITY) : ticketPriority;
}

/** The prefix of this project's Workbench ticket ids (BULLPEN in BULLPEN-51): `ticket_prefix`, else the upper-cased workbench_project. */
export function ticketPrefixOf(project: ProjectConfig): string {
  return project.ticketPrefix ?? project.workbenchProject.toUpperCase();
}

/** The Keg services of the `keg` projects, in order (push and none have none). */
export function kegServicesOf(projects: ProjectConfig[]): string[] {
  return projects.flatMap((project) => (project.deploy.kind === 'keg' ? [project.deploy.kegService] : []));
}

/** Prefix of a push project's synthetic health key; such keys go to the health_url map, never to Keg tokens. */
export const PUSH_HEALTH_KEY_PREFIX = 'push:';

/**
 * The key the heartbeat and `service_status` check health under: the Keg service for a `keg` project with a
 * health_url, `push:<name>` for a `push` project with a health_url, undefined otherwise (never checked).
 */
export function healthServiceKey(project: ProjectConfig): string | undefined {
  if (project.healthUrl === undefined) return undefined;
  if (project.deploy.kind === 'keg') return project.deploy.kegService;
  if (project.deploy.kind === 'push') return `${PUSH_HEALTH_KEY_PREFIX}${project.name}`;
  return undefined;
}

/** Whose name coordinator commits carry (Kevin's; supplied by env, never committed to the repo). */
export interface GitIdentity {
  name: string;
  email: string;
}

/** BULLPEN-375: the identity of Bullpen's commits to this project: its own `author`, else the global identity. */
export function gitIdentityOf(project: Pick<ProjectConfig, 'author'>, fallback: GitIdentity): GitIdentity {
  return project.author ?? fallback;
}

/**
 * The unprivileged uid/gid coordinators and the supervisor's git run as (BULLPEN_COORD_UID/GID).
 * Undefined in local dev and tests: no uid switch and no chown.
 */
export interface CoordUser {
  uid: number;
  gid: number;
}

export interface AppConfig {
  dataDir: string;
  workbenchUrl: string;
  kegUrl: string;
  /** https URL of the jonas-config repo Bullpen keeps checked out at `${dataDir}/repos/jonas-config` (tool-only). */
  kegCliRepo: string;
  baoAddr: string;
  baoRoleId: string;
  baoSecretIdFile: string;
  telegramOwnerId: number;
  gitIdentity: GitIdentity;
  coordUser: CoordUser | undefined;
  /**
   * BULLPEN-62: the dedicated uid/gid denied_paths (guarded) coordinators run as (BULLPEN_GUARDED_COORD_UID/GID),
   * never the same uid or gid as coordUser. Undefined: every guarded run is refused (guardedRunRefusal).
   */
  guardedCoordUser: CoordUser | undefined;
  /**
   * The uid/gid prototype coordinators run as (BULLPEN_PROTOTYPE_COORD_UID/GID), shared with no other coordinator.
   * Undefined: every prototype run is refused (prototypeRunRefusal).
   */
  prototypeCoordUser: CoordUser | undefined;
  /**
   * BULLPEN-90: the uid/gid the live check's headless browser runs as (BULLPEN_SCREENSHOT_UID/GID), shared with no
   * coordinator. Chromium's own sandbox cannot start in the container, so this user is the browser's sandbox.
   * Undefined: no screenshots are taken (the browser never runs as a coordinator or as Bullpen).
   */
  screenshotUser: CoordUser | undefined;
  /**
   * BULLPEN-94: the uid/gid that builds the ready-made dependency snapshots (BULLPEN_DEPS_UID/GID), shared with no
   * coordinator or the browser. Undefined: no snapshot is built or used; coordinators install as before.
   */
  depsUser: CoordUser | undefined;
  /** BULLPEN_DEP_CACHE (BULLPEN-94, on by default): with depsUser set, coord runs start with node_modules copied from a read-only snapshot per project and lockfile. `off`: none. */
  depCache: boolean;
  /**
   * BULLPEN_SCREENSHOTS=on. Off by default; Kevin turns it on. Directive #27: the browser runs only as
   * `screenshotUser`, and its own requests reach only the photographed origin (live-screenshot.ts); code that
   * escapes it still shares the container's network.
   */
  screenshots: boolean;
  /**
   * BULLPEN_SCREENSHOT_DIFF_ROUTES=on (BULLPEN-148): with screenshots on, the live check also photographs the pages a change's
   * files map to (kgeng.dev, vivisualizer), after the pages the ticket names, at most two in all. On by default (BULLPEN-163); `off` turns it off.
   */
  screenshotDiffRoutes: boolean;
  /**
   * BULLPEN_LIVE_CHECK=on: BULLPEN-90's independent check of a finished change. Off by default: it would block
   * finished tickets until the gaps listed in docs/OPERATIONS.md ("Independent live check") are closed.
   */
  liveCheck: boolean;
  /**
   * BULLPEN_ACT_THEN_TELL (BULLPEN-127): Leon acts on his recommendation for a reversible step and tells Kevin with an
   * Undo button, and a reviewer deadlock is split instead of asked. On by default (BULLPEN-163); `off` restores Leon's
   * prompt, tools and questions exactly as before (docs/OPERATIONS.md, "Act, then tell").
   */
  actThenTell: boolean;
  /** BULLPEN_CAPTURE (BULLPEN-95, on by default since BULLPEN-163): Kevin's links, pictures and forwarded messages are filed as parked tickets with Undo. `off`: they go to Leon as before. */
  capture: boolean;
  /** BULLPEN_DECISION_QUEUE (BULLPEN-174, on by default): Kevin's questions and notices wait in one self-updating "N in decision queue" message and come one at a time on his Ready tap. `off`: each is sent as before. */
  decisionQueue: boolean;
  /** BULLPEN_CREDENTIAL_PROBE (BULLPEN-153, on by default since BULLPEN-163): GitHub credentials are probed at boot and every 30 minutes; a 401 sets the credential pause. `off`: no probe (/readyz still reports the state it can see). */
  credentialProbe: boolean;
  /** BULLPEN_SETUP_TIMING (BULLPEN-94, on by default since BULLPEN-163): each run records how long its workspace setup took (a `setup_timing` event). `off`: nothing recorded. */
  setupTiming: boolean;
  /** BULLPEN_TICKET_PRIORITY (BULLPEN-150, on by default since BULLPEN-163): create_ticket and update_ticket accept a priority. `off`: a given priority is refused. */
  ticketPriority: boolean;
  /** BULLPEN_USAGE_TARGET=on (BULLPEN-146): Leon has set_usage_target, Kevin's time-boxed five-hour usage target. Anything else: no such tool. */
  usageTarget: boolean;
  /** BULLPEN_USAGE_OVERRIDE (BULLPEN-149, on by default since BULLPEN-163): usage overrides by button tap or "those", offer_usage_override, and "sprint until HH:MM". `off`: none of them. */
  usageOverride: boolean;
  /**
   * BULLPEN-159: monthly caps of the off-subscription tiers: BULLPEN_API_CREDIT_MONTHLY_USD (default 100) and
   * BULLPEN_OPENROUTER_MONTHLY_USD (default 25). 0 turns a tier off. BULLPEN-171: BULLPEN_API_CREDIT_RESET_DAY (1-28,
   * default 1) is the local day the API credit renews; its cap and "credit used up" switch run from that day.
   */
  failoverCaps: FailoverCaps;
  /** BULLPEN-172: the API-credit key's id in the Console (`apikey_...`, not a secret); with the `anthropic-admin-key` secret it switches on the daily check of the ledger against Anthropic's count. */
  apiCreditKeyId: string | undefined;
  /** BULLPEN_RUNTIME_SETTINGS (BULLPEN-145, on by default since BULLPEN-163): fast mode pinned off at every Claude spawn, Leon's runtime_settings tool and a weekly digest line. `off`: none of them. */
  runtimeSettings: boolean;
  /**
   * BULLPEN_TRUSTED_STARTS=on (BULLPEN-126): Bullpen's half of tap-free starts for tickets a trusted creator filed in a
   * protected project (Keg's half is INFRA-123, which decides the approval). Off by default: Bullpen asks one start at a
   * time per project and Leon's prompt is unchanged. Kevin turns it on himself (docs/OPERATIONS.md, "Trusted-creator starts").
   */
  trustedStarts: boolean;
  /**
   * BULLPEN_LIVE_CHECK_PROJECTS (BULLPEN-147, on by default since BULLPEN-163): with BULLPEN_LIVE_CHECK=on, the live check
   * applies only to enrolled projects and counts only the proof sources each names (`live_check_proofs`). `off`: every Keg
   * or push project is checked with every proof, as before. Has no effect while BULLPEN_LIVE_CHECK is off.
   */
  liveCheckProjects: boolean;
  /** BULLPEN_ALLOW_UNISOLATED=1: lets a root process start without a coord user (never set in the image). */
  allowUnisolated: boolean;
  /**
   * BULLPEN-298: concurrency ceilings, read at start. BULLPEN_DAYTIME_MAX_RUNS (default 3) and BULLPEN_SPRINT_MAX_RUNS
   * (default 3) cap runs in the whole process by band.
   */
  runLimits: { daytime: number; sprint: number };
  /** IANA zone (BULLPEN_TZ) all time-of-day logic uses, never the container TZ. */
  tz: string;
  /** Minutes between heartbeat turns (BULLPEN_HEARTBEAT_MINUTES). */
  heartbeatMinutes: number;
  /** BULLPEN_ROTATION_WRITES (default on, `0` off): the rotation job may write the canary. Off: age reminders only. */
  rotationWrites: boolean;
  /** BULLPEN_CANARY_MAX_AGE_DAYS (default 7): the rotation canary's max and act-at age, in days. */
  canaryMaxAgeDays: number;
  /** FACTORY_PHASE: `early` (default) audits daily plus a weekly roll-up; `mature` audits weekly. One switch (BULLPEN-130). */
  factoryPhase: FactoryPhase;
  /**
   * BULLPEN_LEON_ADVISOR=on (BULLPEN-129 trial): Leon runs on Haiku 5.5 and may consult Opus 5.6 through the SDK's advisor
   * tool. Off by default (Leon stays on Opus). Refused together with BULLPEN_SHADOW=leon_chat, which would compare Haiku with itself.
   */
  leonAdvisor: boolean;
  /** BULLPEN_SHADOW and BULLPEN_SHADOW_DAILY_TOKENS: which live functions a candidate model shadows (BULLPEN-129). Off by default. */
  shadow: ShadowSettings;
  /** BULLPEN_BLOG_SCHEDULE: when the `blog-draft` job runs. Undefined: no blog job (opt-in). */
  blogSchedule: string | undefined;
  /** Origin of BULLPEN_BLOG_PUBLISH_URL (kgeng.dev). Undefined: `/publish` only approves (SITE-31 pending). */
  blogPublishUrl: string | undefined;
  /** Origin of BULLPEN_PUBLIC_URL: the web UI's address, the only Host it answers and the stream's only Origin. */
  publicUrl: string;
  /** BULLPEN_WEB_CLIENT_NETS (comma-separated CIDRs): where the open web UI may be read from (BULLPEN-89). */
  webClientNets: string[];
  /** BULLPEN_TRUSTED_PROXY (comma-separated IPs): Keg's proxy, the only peer the web UI answers. Empty: none. */
  trustedProxies: string[];
  /** BULLPEN_STT_URL: the speech-to-text service for Kevin's voice messages. */
  sttUrl: string;
  /** BULLPEN_BLOG_PRIVATE_TERMS: extra terms checkDraft rejects. */
  blogPrivateTerms: string[];
  /** BULLPEN_PUBLIC_PROJECTS: Bullpen project names the public office snapshot may name. Empty: none. `all`: every project in projects.json. */
  publicProjects: string[];
  /** BULLPEN_SELF_TRUSTED_CREATORS: Workbench creators trusted for Bullpen self-improvement tickets, beyond the built-in ones. */
  selfTrustedCreators: string[];
  /**
   * BULLPEN-70 BULLPEN_COORD_MEMORY_MB: cap on the resident memory of all coordinator process trees together.
   * Undefined: the container's memory limit minus Bullpen's headroom (src/coordinator/resource-guard.ts).
   */
  coordMemoryCapMiB: number | undefined;
  /** BULLPEN-70 BULLPEN_COMMAND_MAX_MINUTES (default 45): longest one coordinator command may run. */
  commandMaxMinutes: number;
  /** BULLPEN-73: the self-check (src/healing). Absent (tests that build a config by hand): healing off. */
  healing?: HealingSettings;
  projects: ProjectConfig[];
}

/** BULLPEN-73 self-check settings. */
export interface HealingSettings {
  /** BULLPEN_HEALING: on unless set to `off` (or `0`). Off: no self-check runs at all. */
  enabled: boolean;
  /** BULLPEN_HEALING_DISABLE: condition ids that are never checked. */
  disabled: ConditionId[];
  /**
   * BULLPEN_HEALING_EXIT_ON_STALL=1: a stalled Telegram or scheduler loop that a restart did not fix makes Bullpen shut
   * down cleanly and exit, so the container restarts. Off by default until the container's restart policy is confirmed.
   */
  exitOnLoopStall: boolean;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const requiredString = z.string().min(1);

/** An env var set to the empty string (e.g. `BULLPEN_KEG_CLI_REPO=`) counts as unset. */
/** BULLPEN-129: the live Haiku-plus-advisor trial; refused with Leon's shadow on, whose candidate would then be the live model. */
function leonAdvisorOf(flag: string | undefined, shadow: string | undefined): boolean {
  const on = flag === LEON_ADVISOR_ON_VALUE;
  if (on && shadowFunctionsOf(shadow).includes('leon_chat')) {
    throw new ConfigError('BULLPEN_LEON_ADVISOR=on and BULLPEN_SHADOW=leon_chat: Leon would shadow itself; turn one off');
  }
  return on;
}

/** The functions BULLPEN_SHADOW names (comma-separated); an unknown name refuses to start, so a typo cannot silently shadow nothing. */
function shadowFunctionsOf(text: string | undefined): ShadowFunction[] {
  if (text === undefined) return [];
  const names = text.split(',').map((name) => name.trim()).filter((name) => name !== '');
  const unknown = names.filter((name) => !isShadowFunction(name));
  if (unknown.length > 0) throw new ConfigError(`BULLPEN_SHADOW: unknown function ${unknown.join(', ')}; known: ${SHADOW_FUNCTIONS.join(', ')}`);
  return names.filter(isShadowFunction);
}

function emptyToUndefined(value: unknown): unknown {
  return value === '' ? undefined : value;
}

function isPositiveDecimal(value: string): boolean {
  return POSITIVE_DECIMAL_PATTERN.test(value) && Number(value) > 0;
}

function isPositiveSafeInteger(value: string): boolean {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0;
}

/** Optional uid/gid: a decimal integer > 0 (never 0: coordinators must not run as root). */
const optionalIdSchema = z.preprocess(
  emptyToUndefined,
  z.string().regex(/^\d+$/, 'must be an integer').refine(isPositiveSafeInteger, 'must be an integer greater than 0').optional(),
);

const DEFAULT_KEG_CLI_REPO = 'https://github.com/keving3ng/jonas-config.git';

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidSchedule(value: string): boolean {
  try {
    parseSchedule(value);
    return true;
  } catch {
    return false;
  }
}

function isIpList(value: string): boolean {
  const addresses = parseCommaList(value);
  return addresses.length > 0 && addresses.every((address) => isIP(address) !== 0);
}

function isNetList(value: string): boolean {
  const nets = parseCommaList(value);
  try {
    parseClientNets(nets);
    return nets.length > 0;
  } catch {
    return false;
  }
}

/** An https origin only (no path, query or credentials): publish paths are appended to it. */
function isHttpsOrigin(value: string): boolean {
  if (!isHttpsUrl(value)) return false;
  const url = new URL(value);
  return url.username === '' && url.password === '' && url.search === '' && url.hash === '' && url.pathname === '/';
}

const envSchema = z.object({
  BULLPEN_DATA_DIR: requiredString.default(DEFAULT_DATA_DIR),
  WORKBENCH_URL: requiredString,
  KEG_URL: requiredString,
  BULLPEN_KEG_CLI_REPO: z.preprocess(emptyToUndefined, z.string().refine(isHttpsUrl, 'must be an https URL').default(DEFAULT_KEG_CLI_REPO)),
  BAO_ADDR: requiredString,
  BAO_ROLE_ID: requiredString,
  BAO_SECRET_ID_FILE: requiredString,
  TELEGRAM_OWNER_ID: z.string().regex(/^\d+$/, 'must be a numeric Telegram user id'),
  BULLPEN_GIT_NAME: requiredString,
  BULLPEN_GIT_EMAIL: requiredString,
  BULLPEN_COORD_UID: optionalIdSchema,
  BULLPEN_COORD_GID: optionalIdSchema,
  BULLPEN_GUARDED_COORD_UID: optionalIdSchema,
  BULLPEN_GUARDED_COORD_GID: optionalIdSchema,
  BULLPEN_PROTOTYPE_COORD_UID: optionalIdSchema,
  BULLPEN_PROTOTYPE_COORD_GID: optionalIdSchema,
  BULLPEN_SCREENSHOTS: z.string().optional(),
  BULLPEN_LIVE_CHECK: z.string().optional(),
  BULLPEN_LEON_ADVISOR: z.string().optional(),
  BULLPEN_SCREENSHOT_UID: optionalIdSchema,
  BULLPEN_SCREENSHOT_GID: optionalIdSchema,
  BULLPEN_DEPS_UID: optionalIdSchema,
  BULLPEN_DEPS_GID: optionalIdSchema,
  BULLPEN_DEP_CACHE: z.string().optional(),
  BULLPEN_ALLOW_UNISOLATED: z.string().optional(),
  BULLPEN_TZ: z.preprocess(emptyToUndefined, z.string().refine(isValidTimeZone, 'must be a valid IANA time zone').default(DEFAULT_TZ)),
  BULLPEN_HEARTBEAT_MINUTES: z.preprocess(
    emptyToUndefined,
    z.string().refine((value) => HEARTBEAT_MINUTES_ALLOWED.includes(value), `must be one of ${HEARTBEAT_MINUTES_ALLOWED.join(', ')}`).default(DEFAULT_HEARTBEAT_MINUTES),
  ),
  BULLPEN_ROTATION_WRITES: z.string().optional(),
  BULLPEN_ACT_THEN_TELL: z.string().optional(),
  BULLPEN_CAPTURE: z.string().optional(),
  BULLPEN_DECISION_QUEUE: z.string().optional(),
  BULLPEN_CREDENTIAL_PROBE: z.string().optional(),
  BULLPEN_SETUP_TIMING: z.string().optional(),
  BULLPEN_TICKET_PRIORITY: z.string().optional(),
  BULLPEN_USAGE_TARGET: z.string().optional(),
  BULLPEN_USAGE_OVERRIDE: z.string().optional(),
  BULLPEN_RUNTIME_SETTINGS: z.string().optional(),
  BULLPEN_API_CREDIT_MONTHLY_USD: z.preprocess(emptyToUndefined, z.coerce.number().finite().min(0).default(DEFAULT_API_CREDIT_MONTHLY_USD)),
  BULLPEN_OPENROUTER_MONTHLY_USD: z.preprocess(emptyToUndefined, z.coerce.number().finite().min(0).default(DEFAULT_OPENROUTER_MONTHLY_USD)),
  BULLPEN_API_CREDIT_RESET_DAY: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(28).default(1)),
  BULLPEN_API_CREDIT_KEY_ID: z.string().optional(),
  BULLPEN_TRUSTED_STARTS: z.string().optional(),
  BULLPEN_SCREENSHOT_DIFF_ROUTES: z.string().optional(),
  BULLPEN_LIVE_CHECK_PROJECTS: z.string().optional(),
  BULLPEN_DAYTIME_MAX_RUNS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(MAX_RUN_LIMIT).default(DEFAULT_DAYTIME_MAX_RUNS)),
  BULLPEN_SPRINT_MAX_RUNS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(MAX_RUN_LIMIT).default(DEFAULT_SPRINT_MAX_RUNS)),
  BULLPEN_CANARY_MAX_AGE_DAYS: z.preprocess(
    emptyToUndefined,
    z.string().refine(isPositiveDecimal, 'must be a positive number of days').default(DEFAULT_CANARY_MAX_AGE_DAYS),
  ),
  FACTORY_PHASE: z.preprocess(emptyToUndefined, z.enum(FACTORY_PHASES).default(DEFAULT_FACTORY_PHASE)),
  BULLPEN_SHADOW: z.preprocess(emptyToUndefined, z.string().optional()),
  BULLPEN_SHADOW_DAILY_TOKENS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(DEFAULT_SHADOW_DAILY_TOKENS)),
  BULLPEN_BLOG_SCHEDULE: z.preprocess(emptyToUndefined, z.string().refine(isValidSchedule, 'must be a valid schedule').optional()),
  BULLPEN_BLOG_PUBLISH_URL: z.preprocess(emptyToUndefined, z.string().refine(isHttpsOrigin, 'must be an https origin with no path').optional()),
  /** Where the owner reaches the web UI. Required: there is no default host in the repo (BULLPEN-118). */
  BULLPEN_PUBLIC_URL: z.string().min(1).refine(isHttpsOrigin, 'must be an https origin with no path'),
  BULLPEN_WEB_CLIENT_NETS: z.preprocess(emptyToUndefined, z.string().refine(isNetList, 'must be a comma-separated list of address/prefix networks').optional()),
  BULLPEN_TRUSTED_PROXY: z.preprocess(emptyToUndefined, z.string().refine(isIpList, 'must be a comma-separated list of IP addresses').optional()),
  BULLPEN_STT_URL: z.preprocess(emptyToUndefined, z.string().url().default('http://stt:8000')),
  BULLPEN_BLOG_PRIVATE_TERMS: z.string().optional(),
  BULLPEN_SELF_TRUSTED_CREATORS: z.string().optional(),
  BULLPEN_PUBLIC_PROJECTS: z.string().optional(),
  BULLPEN_COORD_MEMORY_MB: z.preprocess(
    emptyToUndefined,
    z.string().regex(/^\d+$/, 'must be a whole number of MiB').refine((value) => isPositiveSafeInteger(value) && Number(value) >= MIN_COORD_MEMORY_MB, `must be at least ${MIN_COORD_MEMORY_MB}`).optional(),
  ),
  BULLPEN_HEALING: z.preprocess(emptyToUndefined, z.enum(['on', 'off', '1', '0']).optional()),
  BULLPEN_HEALING_DISABLE: z.preprocess(
    emptyToUndefined,
    z.string().refine((value) => parseCommaList(value).every((id) => (CONDITION_IDS as readonly string[]).includes(id)), `must be a comma-separated list of ${CONDITION_IDS.join(', ')}`).optional(),
  ),
  BULLPEN_HEALING_EXIT_ON_STALL: z.preprocess(emptyToUndefined, z.enum(['1', '0']).optional()),
  BULLPEN_COMMAND_MAX_MINUTES: z.preprocess(
    emptyToUndefined,
    z.string().regex(/^\d+$/, 'must be a whole number of minutes').refine((value) => isPositiveSafeInteger(value) && Number(value) <= MAX_COMMAND_MINUTES, `must be 1..${MAX_COMMAND_MINUTES}`).default(DEFAULT_COMMAND_MAX_MINUTES),
  ),
});

const commandSchema = z.array(requiredString).min(1);

const LEGACY_FLAT_KEYS = ['keg_service', 'deploy_command'];
const LEGACY_FLAT_MESSAGE =
  'the flat form (keg_service, deploy_command) is no longer supported; use "deploy": {"kind": "keg", "keg_service": "...", "command": [...]}, {"kind": "push"} or {"kind": "none"}';

const deploySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('keg'), keg_service: requiredString, command: commandSchema }).strict(),
  z.object({ kind: z.literal('push') }).strict(),
  z.object({ kind: z.literal('none') }).strict(),
]);

const DOCS_KIND = 'docs';

const deliverySchema = z.object({ mode: z.enum(DELIVERY_MODES as [DeliveryMode, ...DeliveryMode[]]) }).strict();

/** BULLPEN-375: git would split a name on `<` or `>` and the env carries it as is, so neither they nor control characters may appear. */
const AUTHOR_NAME_PATTERN = /^[^<>\p{Cc}]+$/u;
/** One `@`, no whitespace, no angle brackets: the shape git writes between `<` and `>`. */
const AUTHOR_EMAIL_PATTERN = /^[^\s<>@]+@[^\s<>@]+$/;

const authorSchema = z.object({
  name: z.string().regex(AUTHOR_NAME_PATTERN, 'must be a non-empty name with no <, > or control characters'),
  email: z.string().regex(AUTHOR_EMAIL_PATTERN, 'must be an email like name@example.com'),
}).strict();

const projectSchema = z
  .object({
    name: requiredString,
    kind: z.enum(['code', DOCS_KIND]).default('code'),
    workbench_project: requiredString,
    repo: requiredString,
    test_command: commandSchema.optional(),
    deploy: deploySchema,
    health_url: requiredString.optional(),
    ticket_prefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'letters, digits and _ only, starting with a letter').optional(),
    delivery: deliverySchema.optional(),
    github_token_secret: z.string().regex(PROJECT_GITHUB_TOKEN_SECRET_PATTERN, 'must name a vault secret like "github-token-infra"').optional(),
    denied_paths: z.array(z.string().superRefine((pattern, ctx) => {
      const problem = deniedPatternProblem(pattern);
      if (problem !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    })).optional(),
    reading_list: z.boolean().optional(),
    live_check_proofs: z.array(z.enum(LIVE_PROOFS)).optional(),
    author: authorSchema.optional(),
  })
  .superRefine((project, ctx) => {
    if ((project.denied_paths?.length ?? 0) > 0 && project.deploy.kind === 'keg') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['denied_paths'],
        message: 'Bullpen pushes a denied_paths project after the run, but a Keg project deploys its push during the run: use deploy "push" or "none"',
      });
    }
    if ((project.denied_paths?.length ?? 0) > 0 && project.kind === DOCS_KIND) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['denied_paths'], message: 'a docs project is already limited to documentation paths: denied_paths is for code projects' });
    }
    if (project.delivery?.mode === 'pr' && project.kind === DOCS_KIND) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delivery', 'mode'], message: 'a docs project pushes main only: PR mode is for code projects' });
    }
    if (project.delivery?.mode === 'pr' && project.github_token_secret === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['github_token_secret'],
        message: 'PR mode needs the project\'s own GitHub token: the shared default token is not held to the PR rules, so GitHub could not stop a push to main',
      });
    }
    if (project.delivery?.mode === 'pr' && project.deploy.kind === 'keg') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delivery', 'mode'], message: 'a Keg-deployed project deploys its pushed main commit: PR mode needs deploy "push" or "none"' });
    }
    if (project.kind === DOCS_KIND && project.deploy.kind !== 'none') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['deploy', 'kind'], message: 'a docs project never deploys: use {"kind": "none"}' });
    }
    if (project.kind !== DOCS_KIND && project.test_command === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['test_command'], message: 'required for a code project (only a docs project may leave it out)' });
    }
  });

/** Names the new form when an entry still uses the old flat keys (checked before the schema, so the message is not buried). */
function legacyFlatProblems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const problems: string[] = [];
  raw.forEach((entry: unknown, index) => {
    if (typeof entry !== 'object' || entry === null) return;
    if (LEGACY_FLAT_KEYS.some((key) => key in entry)) problems.push(`projects.json ${index}: ${LEGACY_FLAT_MESSAGE}`);
  });
  return problems;
}

const projectsSchema = z.array(projectSchema).min(1);

function formatIssues(prefix: string, error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `${prefix}${path}: ${issue.message}`;
  });
}

function findDuplicateNames(names: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}

function toProjectDeploy(deploy: z.infer<typeof deploySchema>): ProjectDeploy {
  if (deploy.kind === 'keg') return { kind: 'keg', kegService: deploy.keg_service, deployCommand: deploy.command };
  return { kind: deploy.kind };
}

function toProjectConfig(project: z.infer<typeof projectSchema>): ProjectConfig {
  const config: ProjectConfig = {
    name: project.name,
    kind: project.kind,
    workbenchProject: project.workbench_project,
    repo: project.repo,
    testCommand: project.test_command ?? [],
    deploy: toProjectDeploy(project.deploy),
  };
  if (project.delivery !== undefined) config.deliveryMode = project.delivery.mode;
  if (project.github_token_secret !== undefined) config.githubTokenSecret = project.github_token_secret as GithubTokenSecretName;
  if (project.health_url !== undefined) config.healthUrl = project.health_url;
  if (project.ticket_prefix !== undefined) config.ticketPrefix = project.ticket_prefix.toUpperCase();
  if (project.denied_paths !== undefined && project.denied_paths.length > 0) config.deniedPaths = [...project.denied_paths];
  if (project.reading_list === true) config.readingList = true;
  if (project.live_check_proofs !== undefined) config.liveCheckProofs = [...new Set(project.live_check_proofs)];
  if (project.author !== undefined) config.author = { name: project.author.name, email: project.author.email };
  return config;
}

function parseProjectsJson(projectsJson: string, problems: string[]): ProjectConfig[] {
  let raw: unknown;
  try {
    raw = JSON.parse(projectsJson);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    problems.push(`projects.json: invalid JSON (${reason})`);
    return [];
  }
  const legacy = legacyFlatProblems(raw);
  if (legacy.length > 0) {
    problems.push(...legacy);
    return [];
  }
  const parsed = projectsSchema.safeParse(raw);
  if (!parsed.success) {
    problems.push(...formatIssues('projects.json ', parsed.error));
    return [];
  }
  const duplicates = findDuplicateNames(parsed.data.map((project) => project.name));
  if (duplicates.length > 0) {
    problems.push(`projects.json: duplicate project names: ${duplicates.join(', ')}`);
  }
  // A project's own GitHub token is that project's alone: no two projects may name the same one (BULLPEN-61).
  const sharedTokens = findDuplicateNames(parsed.data.flatMap((project) => (project.github_token_secret === undefined ? [] : [project.github_token_secret])));
  if (sharedTokens.length > 0) {
    problems.push(`projects.json: github_token_secret used by more than one project: ${sharedTokens.join(', ')}`);
  }
  return parsed.data.map((project) => toProjectConfig(project));
}

function parseCoordUser(uid: string | undefined, gid: string | undefined, problems: string[], prefix = 'BULLPEN_COORD'): CoordUser | undefined {
  if (uid === undefined && gid === undefined) return undefined;
  if (uid === undefined || gid === undefined) {
    problems.push(`${prefix}_UID and ${prefix}_GID must be set together`);
    return undefined;
  }
  return { uid: Number(uid), gid: Number(gid) };
}

/** BULLPEN-62: the guarded user needs the normal coord user, and shares neither its uid nor its gid. */
function parseGuardedCoordUser(
  uid: string | undefined,
  gid: string | undefined,
  coordUser: CoordUser | undefined,
  problems: string[],
): CoordUser | undefined {
  const guarded = parseCoordUser(uid, gid, problems, 'BULLPEN_GUARDED_COORD');
  if (guarded === undefined) return undefined;
  if (coordUser === undefined) {
    problems.push('BULLPEN_GUARDED_COORD_UID/GID need BULLPEN_COORD_UID/GID: guarded coordinators are isolated from normal ones');
    return undefined;
  }
  if (guarded.uid === coordUser.uid || guarded.gid === coordUser.gid) {
    problems.push('BULLPEN_GUARDED_COORD_UID/GID must differ from BULLPEN_COORD_UID/GID (both the uid and the gid)');
    return undefined;
  }
  return guarded;
}

/**
 * Why a prototype may not run, or undefined. A prototype coordinator reads the web and starts by itself, so it runs
 * only as its own user: never one that can read another coordinator's environment or files.
 */
export function prototypeRunRefusal(
  config: Pick<AppConfig, 'coordUser' | 'prototypeCoordUser'>,
  project: Pick<ProjectConfig, 'prototype'>,
): string | undefined {
  if (project.prototype === undefined) return undefined;
  if (config.coordUser !== undefined && config.prototypeCoordUser !== undefined) return undefined;
  return 'a prototype runs only as the dedicated prototype user, and BULLPEN_PROTOTYPE_COORD_UID/GID (with BULLPEN_COORD_UID/GID) is not configured';
}

/** The prototype user needs the normal coord user, and shares no uid or gid with any other coordinator user. */
function parsePrototypeCoordUser(
  uid: string | undefined,
  gid: string | undefined,
  others: ReadonlyArray<CoordUser | undefined>,
  problems: string[],
): CoordUser | undefined {
  const user = parseCoordUser(uid, gid, problems, 'BULLPEN_PROTOTYPE_COORD');
  if (user === undefined) return undefined;
  if (others[0] === undefined) {
    problems.push('BULLPEN_PROTOTYPE_COORD_UID/GID need BULLPEN_COORD_UID/GID: prototype coordinators are isolated from normal ones');
    return undefined;
  }
  if (others.some((other) => other !== undefined && (other.uid === user.uid || other.gid === user.gid))) {
    problems.push('BULLPEN_PROTOTYPE_COORD_UID/GID must differ from the coordinator and guarded coordinator ids');
    return undefined;
  }
  return user;
}

/** BULLPEN-90 (the browser) and BULLPEN-94 (dependency builds): a user that shares no uid or gid with `others`. */
function parseSeparateUser(
  prefix: 'BULLPEN_SCREENSHOT' | 'BULLPEN_DEPS',
  uid: string | undefined,
  gid: string | undefined,
  others: ReadonlyArray<CoordUser | undefined>,
  problems: string[],
): CoordUser | undefined {
  const user = parseCoordUser(uid, gid, problems, prefix);
  if (user === undefined) return undefined;
  if (others.some((other) => other !== undefined && (other.uid === user.uid || other.gid === user.gid))) {
    problems.push(`${prefix}_UID/GID must differ from every coordinator uid and gid (coord, guarded and prototype)${prefix === 'BULLPEN_DEPS' ? ' and the screenshot user' : ''}`);
    return undefined;
  }
  return user;
}

/**
 * BULLPEN-62, fail closed: why a run of this project must be refused, or undefined. A denied_paths project runs only
 * as the dedicated guarded user, so without BULLPEN_GUARDED_COORD_UID/GID (or without isolation) it never runs.
 */
export function guardedRunRefusal(
  config: Pick<AppConfig, 'coordUser' | 'guardedCoordUser'>,
  project: Pick<ProjectConfig, 'deniedPaths'>,
): string | undefined {
  if (!hasGuardedPush(project)) return undefined;
  if (config.coordUser === undefined || config.guardedCoordUser === undefined) {
    return 'a denied_paths project runs only as the dedicated guarded user, and BULLPEN_GUARDED_COORD_UID/GID (with BULLPEN_COORD_UID/GID) is not configured';
  }
  return undefined;
}

/** A comma-separated env list: each entry trimmed, empty entries ignored. */
/** A default-on feature flag (BULLPEN-163): on unless the value is exactly `off`. */
function defaultOn(raw: string | undefined): boolean {
  return raw !== FLAG_OFF_VALUE;
}

function parseCommaList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** The BULLPEN_PUBLIC_PROJECTS value meaning every configured project, including ones added later. */
export const ALL_PUBLIC_PROJECTS = 'all';

/** Names the public snapshot may show: the listed ones, or every configured project for `all` (any case). */
function resolvePublicProjects(raw: string | undefined, projects: readonly ProjectConfig[]): string[] {
  if (raw !== undefined && raw.trim().toLowerCase() === ALL_PUBLIC_PROJECTS) return projects.map((project) => project.name);
  return parseCommaList(raw);
}

export function loadConfig(env: NodeJS.ProcessEnv, projectsJson: string): AppConfig {
  const problems: string[] = [];
  const envResult = envSchema.safeParse(env);
  if (!envResult.success) problems.push(...formatIssues('', envResult.error));
  const projects = parseProjectsJson(projectsJson, problems);
  const coordUser = envResult.success
    ? parseCoordUser(envResult.data.BULLPEN_COORD_UID, envResult.data.BULLPEN_COORD_GID, problems)
    : undefined;
  const guardedCoordUser = envResult.success
    ? parseGuardedCoordUser(envResult.data.BULLPEN_GUARDED_COORD_UID, envResult.data.BULLPEN_GUARDED_COORD_GID, coordUser, problems)
    : undefined;
  const prototypeCoordUser = envResult.success
    ? parsePrototypeCoordUser(envResult.data.BULLPEN_PROTOTYPE_COORD_UID, envResult.data.BULLPEN_PROTOTYPE_COORD_GID, [coordUser, guardedCoordUser], problems)
    : undefined;
  const screenshotUser = envResult.success
    ? parseSeparateUser('BULLPEN_SCREENSHOT', envResult.data.BULLPEN_SCREENSHOT_UID, envResult.data.BULLPEN_SCREENSHOT_GID, [coordUser, guardedCoordUser, prototypeCoordUser], problems)
    : undefined;
  const depsUser = envResult.success
    ? parseSeparateUser('BULLPEN_DEPS', envResult.data.BULLPEN_DEPS_UID, envResult.data.BULLPEN_DEPS_GID, [coordUser, guardedCoordUser, prototypeCoordUser, screenshotUser], problems)
    : undefined;

  if (!envResult.success || problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n${problems.join('\n')}`);
  }
  const values = envResult.data;
  return {
    dataDir: values.BULLPEN_DATA_DIR,
    workbenchUrl: values.WORKBENCH_URL,
    kegUrl: values.KEG_URL,
    kegCliRepo: values.BULLPEN_KEG_CLI_REPO,
    baoAddr: values.BAO_ADDR,
    baoRoleId: values.BAO_ROLE_ID,
    baoSecretIdFile: values.BAO_SECRET_ID_FILE,
    telegramOwnerId: Number(values.TELEGRAM_OWNER_ID),
    gitIdentity: { name: values.BULLPEN_GIT_NAME, email: values.BULLPEN_GIT_EMAIL },
    coordUser,
    guardedCoordUser,
    prototypeCoordUser,
    screenshotUser,
    depsUser,
    depCache: defaultOn(values.BULLPEN_DEP_CACHE),
    screenshots: values.BULLPEN_SCREENSHOTS === SCREENSHOTS_ON_VALUE,
    screenshotDiffRoutes: defaultOn(values.BULLPEN_SCREENSHOT_DIFF_ROUTES),
    liveCheck: values.BULLPEN_LIVE_CHECK === LIVE_CHECK_ON_VALUE,
    actThenTell: defaultOn(values.BULLPEN_ACT_THEN_TELL),
    capture: defaultOn(values.BULLPEN_CAPTURE),
    decisionQueue: defaultOn(values.BULLPEN_DECISION_QUEUE),
    credentialProbe: defaultOn(values.BULLPEN_CREDENTIAL_PROBE),
    setupTiming: defaultOn(values.BULLPEN_SETUP_TIMING),
    ticketPriority: defaultOn(values.BULLPEN_TICKET_PRIORITY),
    usageTarget: values.BULLPEN_USAGE_TARGET === USAGE_TARGET_ON_VALUE,
    usageOverride: defaultOn(values.BULLPEN_USAGE_OVERRIDE),
    runtimeSettings: defaultOn(values.BULLPEN_RUNTIME_SETTINGS),
    apiCreditKeyId: values.BULLPEN_API_CREDIT_KEY_ID === undefined || values.BULLPEN_API_CREDIT_KEY_ID.trim() === '' ? undefined : values.BULLPEN_API_CREDIT_KEY_ID.trim(),
    failoverCaps: { apiCreditMonthlyUsd: values.BULLPEN_API_CREDIT_MONTHLY_USD, openrouterMonthlyUsd: values.BULLPEN_OPENROUTER_MONTHLY_USD, apiCreditResetDay: values.BULLPEN_API_CREDIT_RESET_DAY },
    trustedStarts: values.BULLPEN_TRUSTED_STARTS === TRUSTED_STARTS_ON_VALUE,
    liveCheckProjects: defaultOn(values.BULLPEN_LIVE_CHECK_PROJECTS),
    allowUnisolated: values.BULLPEN_ALLOW_UNISOLATED === ALLOW_UNISOLATED_VALUE,
    tz: values.BULLPEN_TZ,
    heartbeatMinutes: Number(values.BULLPEN_HEARTBEAT_MINUTES),
    rotationWrites: values.BULLPEN_ROTATION_WRITES !== ROTATION_WRITES_OFF_VALUE,
    canaryMaxAgeDays: Number(values.BULLPEN_CANARY_MAX_AGE_DAYS),
    runLimits: { daytime: values.BULLPEN_DAYTIME_MAX_RUNS, sprint: values.BULLPEN_SPRINT_MAX_RUNS },
    factoryPhase: values.FACTORY_PHASE,
    leonAdvisor: leonAdvisorOf(values.BULLPEN_LEON_ADVISOR, values.BULLPEN_SHADOW),
    shadow: { functions: shadowFunctionsOf(values.BULLPEN_SHADOW), dailyTokenCap: values.BULLPEN_SHADOW_DAILY_TOKENS },
    blogSchedule: values.BULLPEN_BLOG_SCHEDULE,
    blogPublishUrl: values.BULLPEN_BLOG_PUBLISH_URL === undefined ? undefined : new URL(values.BULLPEN_BLOG_PUBLISH_URL).origin,
    publicUrl: new URL(values.BULLPEN_PUBLIC_URL).origin,
    webClientNets: values.BULLPEN_WEB_CLIENT_NETS === undefined ? [...DEFAULT_WEB_CLIENT_NETS] : parseCommaList(values.BULLPEN_WEB_CLIENT_NETS),
    trustedProxies: values.BULLPEN_TRUSTED_PROXY === undefined ? [] : parseCommaList(values.BULLPEN_TRUSTED_PROXY),
    sttUrl: values.BULLPEN_STT_URL,
    blogPrivateTerms: parsePrivateTerms(values.BULLPEN_BLOG_PRIVATE_TERMS),
    publicProjects: resolvePublicProjects(values.BULLPEN_PUBLIC_PROJECTS, projects),
    selfTrustedCreators: parseCommaList(values.BULLPEN_SELF_TRUSTED_CREATORS),
    coordMemoryCapMiB: values.BULLPEN_COORD_MEMORY_MB === undefined ? undefined : Number(values.BULLPEN_COORD_MEMORY_MB),
    commandMaxMinutes: Number(values.BULLPEN_COMMAND_MAX_MINUTES),
    healing: {
      enabled: values.BULLPEN_HEALING !== 'off' && values.BULLPEN_HEALING !== '0',
      disabled: parseCommaList(values.BULLPEN_HEALING_DISABLE) as ConditionId[],
      exitOnLoopStall: values.BULLPEN_HEALING_EXIT_ON_STALL === '1',
    },
    projects,
  };
}
