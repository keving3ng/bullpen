import { DEFAULT_SHADOW_DAILY_TOKENS, isShadowFunction, SHADOW_FUNCTIONS } from './shadow/settings.js';
import type { ShadowFunction, ShadowSettings } from './shadow/settings.js';
import { DEFAULT_FACTORY_PHASE, FACTORY_PHASES } from './audit/phase.js';
import type { FactoryPhase } from './audit/phase.js';
import type { GrantPeriod } from './usage/credit-window.js';
import type { FailoverCaps } from './usage/failover.js';
import { isIP } from 'node:net';
import { BECKWITH_REFUSED_PROJECTS, BECKWITH_REFUSED_WORKBENCH_PROJECTS } from './coordinator/reporter/beckwith-projects.js';
import { assertBindRange, isWildcardHost, sourceAllowlist } from './coordinator/reporter/source-allowlist.js';
import { errorMessage } from './errors.js';
import { z } from 'zod';
import { parsePrivateTerms } from './blog/check.js';
import { parseSchedule } from './scheduler/schedule.js';
import { deniedPatternProblem } from './coordinator/denied-paths.js';
import { infraBranchProblems, infraBranchProject } from './infra-branches.js';
import { CONDITION_IDS } from './healing/healer.js';
import type { ConditionId } from './healing/healer.js';
import { FOREGROUND_AGENT } from './reroute/label.js';
import { REROUTE_MODES, ROUTABLE_REASONS } from './reroute/policy.js';
import type { RerouteAgent, RerouteMode } from './reroute/policy.js';
import { DEFAULT_WEB_CLIENT_NETS, parseClientNets } from './web/client-gate.js';
import { beckwithNamesOf } from './coordinator/reporter/beckwith-projects.js';

const DEFAULT_DATA_DIR = '/data';
const SCREENSHOTS_ON_VALUE = 'on';
const LIVE_CHECK_ON_VALUE = 'on';
const LEON_ADVISOR_ON_VALUE = 'on';
const FLAG_OFF_VALUE = 'off';
const USAGE_TARGET_ON_VALUE = 'on';
const DEFAULT_API_CREDIT_MONTHLY_USD = 100;
const DEFAULT_API_CREDIT_RESERVE_USD = 40;
const DEFAULT_OPENROUTER_MONTHLY_USD = 25;
export const DEFAULT_FAILOVER_CAPS: FailoverCaps = { apiCreditMonthlyUsd: DEFAULT_API_CREDIT_MONTHLY_USD, openrouterMonthlyUsd: DEFAULT_OPENROUTER_MONTHLY_USD };
const TRUSTED_STARTS_ON_VALUE = 'on';
const INFRA_BRANCHES_ON_VALUE = 'on';
export const LIVE_PROOFS = ['release', 'health', 'screenshots', 'health_reasons', 'ui_smoke'] as const;
export type LiveProof = (typeof LIVE_PROOFS)[number];
const ALLOW_UNISOLATED_VALUE = '1';
const ROTATION_WRITES_OFF_VALUE = '0';
const DEFAULT_CANARY_MAX_AGE_DAYS = '7';
const DEFAULT_COMMAND_MAX_MINUTES = '45';
const MAX_COMMAND_MINUTES = 120;
const MIN_COORD_MEMORY_MB = 512;
const POSITIVE_DECIMAL_PATTERN = /^\d+(\.\d+)?$/;
export const DEFAULT_TZ = 'America/Toronto';
const DEFAULT_HEARTBEAT_MINUTES = '30';
const DEFAULT_DAYTIME_MAX_RUNS = 3;
const DEFAULT_SPRINT_MAX_RUNS = 3;
export const MAX_RUN_LIMIT = 16;
const HEARTBEAT_MINUTES_ALLOWED: readonly string[] = ['5', '10', '15', '20', '30', '60'];

export type ProjectDeploy =
  | { kind: 'keg'; kegService: string; deployCommand: string[] }
  | { kind: 'push' }
  | { kind: 'none' };

export type ProjectKind = 'code' | 'docs';

export type DeliveryMode = 'push' | 'pr';
export const DELIVERY_MODES: readonly DeliveryMode[] = ['push', 'pr'];

export const DEFAULT_GITHUB_TOKEN_SECRET = 'github-token';
export const KEG_CLI_TOKEN_SECRET = 'github-keg-cli-token';
export const INFRA_BRANCH_TOKEN_SECRET = 'github-token-infra-branches';
export const PROJECT_GITHUB_TOKEN_SECRET_PATTERN = /^github-token-[a-z0-9]+(-[a-z0-9]+)*$/;
export type GithubTokenSecretName = typeof DEFAULT_GITHUB_TOKEN_SECRET | typeof KEG_CLI_TOKEN_SECRET | `github-token-${string}`;

export interface ProjectConfig {
  name: string;
  kind: ProjectKind;
  workbenchProject: string;
  repo: string;
  testCommand: string[];
  deploy: ProjectDeploy;
  healthUrl?: string;
  ticketPrefix?: string;
  deliveryMode?: DeliveryMode;
  githubTokenSecret?: GithubTokenSecretName;
  deniedPaths?: string[];
  readingList?: boolean;
  liveCheckProofs?: LiveProof[];
  prototype?: string;
  author?: GitIdentity;
  sideBranch?: true;
}

export function deniedPathsOf(project: Pick<ProjectConfig, 'deniedPaths'>): readonly string[] {
  return project.deniedPaths ?? [];
}

export type Sandbox = 'coord' | 'guarded' | 'prototype';

export function sandboxOf(project: Pick<ProjectConfig, 'deniedPaths' | 'prototype'>): Sandbox {
  if (hasGuardedPush(project)) return 'guarded';
  return project.prototype === undefined ? 'coord' : 'prototype';
}

export function hasGuardedPush(project: Pick<ProjectConfig, 'deniedPaths'>): boolean {
  return deniedPathsOf(project).length > 0;
}

export function deliveryModeOf(project: Pick<ProjectConfig, 'deliveryMode'>): DeliveryMode {
  return project.deliveryMode ?? 'push';
}

export function githubTokenSecretOf(project: Pick<ProjectConfig, 'githubTokenSecret'>): GithubTokenSecretName {
  return project.githubTokenSecret ?? DEFAULT_GITHUB_TOKEN_SECRET;
}

export function prBranchFor(ticketId: string): string {
  return `bullpen/${ticketId}`;
}

export function revertBranchFor(ticketId: string): string {
  return `revert/${ticketId}`;
}

export const LOW_URGENCY_PRIORITY = 3;

export function dispatchPriorityOf(project: Pick<ProjectConfig, 'kind' | 'prototype'>, ticketPriority: number): number {
  return project.kind === 'docs' || project.prototype !== undefined ? Math.max(ticketPriority, LOW_URGENCY_PRIORITY) : ticketPriority;
}

export function ticketPrefixOf(project: ProjectConfig): string {
  return project.ticketPrefix ?? project.workbenchProject.toUpperCase();
}

export function kegServicesOf(projects: ProjectConfig[]): string[] {
  return projects.flatMap((project) => (project.deploy.kind === 'keg' ? [project.deploy.kegService] : []));
}

export const PUSH_HEALTH_KEY_PREFIX = 'push:';

export function healthServiceKey(project: ProjectConfig): string | undefined {
  if (project.healthUrl === undefined) return undefined;
  if (project.deploy.kind === 'keg') return project.deploy.kegService;
  if (project.deploy.kind === 'push') return `${PUSH_HEALTH_KEY_PREFIX}${project.name}`;
  return undefined;
}

export interface GitIdentity {
  name: string;
  email: string;
}

export function gitIdentityOf(project: Pick<ProjectConfig, 'author'>, fallback: GitIdentity): GitIdentity {
  return project.author ?? fallback;
}

export interface CoordUser {
  uid: number;
  gid: number;
}

export interface AppConfig {
  dataDir: string;
  workbenchUrl: string;
  kegUrl: string;
  kegCliRepo: string;
  baoAddr: string;
  baoRoleId: string;
  baoSecretIdFile: string;
  telegramOwnerId: number;
  gitIdentity: GitIdentity;
  coordUser: CoordUser | undefined;
  coordSlotUidBase?: number | undefined;
  guardedCoordUser: CoordUser | undefined;
  prototypeCoordUser: CoordUser | undefined;
  screenshotUser: CoordUser | undefined;
  depsUser: CoordUser | undefined;
  releaseTestUser?: CoordUser | undefined;
  chatgptUsers?: { codex: CoordUser; git: CoordUser } | undefined;
  depCache: boolean;
  containerProjects?: string[];
  beckwithProjects?: string[];
  appTokenProjects?: string[];
  agentPort?: number;
  agentBind?: string;
  agentSources?: string[];
  agentEndedRuns?: string[];
  screenshots: boolean;
  screenshotDiffRoutes: boolean;
  liveCheck: boolean;
  actThenTell: boolean;
  capture: boolean;
  decisionQueue: boolean;
  credentialProbe: boolean;
  setupTiming: boolean;
  ticketPriority: boolean;
  usageTarget: boolean;
  usageOverride: boolean;
  failoverCaps: FailoverCaps;
  apiCreditKeyId: string | undefined;
  runtimeSettings: boolean;
  trustedStarts: boolean;
  liveCheckProjects: boolean;
  allowUnisolated: boolean;
  runLimits: { daytime: number; sprint: number };
  tz: string;
  heartbeatMinutes: number;
  rotationWrites: boolean;
  canaryMaxAgeDays: number;
  factoryPhase: FactoryPhase;
  leonAdvisor: boolean;
  shadow: ShadowSettings;
  blogSchedule: string | undefined;
  blogPublishUrl: string | undefined;
  boardroomUrl: string | undefined;
  publicUrl: string;
  webClientNets: string[];
  trustedProxies: string[];
  sttUrl: string;
  blogPrivateTerms: string[];
  publicProjects: string[];
  selfTrustedCreators: string[];
  excludedProjects?: string[];
  coordMemoryCapMiB: number | undefined;
  commandMaxMinutes: number;
  healing?: HealingSettings;
  reroute: { mode: RerouteMode; agents: RerouteAgent[] };
  projects: ProjectConfig[];
}

export interface HealingSettings {
  enabled: boolean;
  disabled: ConditionId[];
  exitOnLoopStall: boolean;
}

export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

const requiredString = z.string().min(1);

function leonAdvisorOf(flag: string | undefined, shadow: string | undefined): boolean {
  const on = flag === LEON_ADVISOR_ON_VALUE;
  if (on && shadowFunctionsOf(shadow).includes('leon_chat')) {
    throw new ConfigError('BULLPEN_LEON_ADVISOR=on and BULLPEN_SHADOW=leon_chat: Leon would shadow itself; turn one off');
  }
  return on;
}

function shadowFunctionsOf(text: string | undefined): ShadowFunction[] {
  if (text === undefined) return [];
  const names = text.split(',').map((name) => name.trim()).filter((name) => name !== '');
  const unknown = names.filter((name) => !isShadowFunction(name));
  if (unknown.length > 0) throw new ConfigError(`BULLPEN_SHADOW: unknown function ${unknown.join(', ')}; known: ${SHADOW_FUNCTIONS.join(', ')}`);
  return names.filter(isShadowFunction);
}

function apiCreditGrantOf(start: string | undefined, end: string | undefined): GrantPeriod | undefined {
  if (start === undefined && end === undefined) return undefined;
  if (start === undefined || end === undefined || Date.parse(start) >= Date.parse(end)) {
    throw new ConfigError('BULLPEN_API_CREDIT_GRANT_START and BULLPEN_API_CREDIT_GRANT_END must be set together, start before end');
  }
  return { start: new Date(start), end: new Date(end) };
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

export function isHttpUrl(value: string): boolean {
  return URL.canParse(value) && ['http:', 'https:'].includes(new URL(value).protocol);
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

function isHttpsOrigin(value: string): boolean {
  if (!isHttpsUrl(value)) return false;
  const url = new URL(value);
  return url.username === '' && url.password === '' && url.search === '' && url.hash === '' && url.pathname === '/';
}

const rerouteAgentsSchema = z.array(z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be a Workbench agent name in lower case').refine((name) => !name.startsWith('bullpen'), 'must not be one of Bullpen\'s own agents').refine((name) => name !== FOREGROUND_AGENT, 'is kept for hand-offs to Kevin\'s laptop agent'),
  handles: z.array(z.enum(ROUTABLE_REASONS)).min(1),
  workbench_projects: z.array(requiredString).min(1),
  workbench_write: z.boolean(),
}).strict()).refine((agents) => findDuplicateNames(agents.map((agent) => agent.name)).length === 0, 'agent names must be unique');

function parseJson(value: string, ctx: z.RefinementCtx): unknown {
  try {
    return JSON.parse(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be JSON' });
    return z.NEVER;
  }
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
  BULLPEN_INFRA_BRANCHES: z.string().optional(),
  BULLPEN_GUARDED_COORD_GID: optionalIdSchema,
  BULLPEN_PROTOTYPE_COORD_UID: optionalIdSchema,
  BULLPEN_PROTOTYPE_COORD_GID: optionalIdSchema,
  BULLPEN_SCREENSHOTS: z.string().optional(),
  BULLPEN_LIVE_CHECK: z.string().optional(),
  BULLPEN_LEON_ADVISOR: z.string().optional(),
  BULLPEN_SCREENSHOT_UID: optionalIdSchema,
  BULLPEN_SCREENSHOT_GID: optionalIdSchema,
  BULLPEN_DEPS_UID: optionalIdSchema,
  BULLPEN_COORD_SLOT_UID_BASE: optionalIdSchema,
  BULLPEN_JOB_UID: optionalIdSchema,
  BULLPEN_CHATGPT_UID: optionalIdSchema,
  BULLPEN_CHATGPT_GID: optionalIdSchema,
  BULLPEN_CHATGPT_GIT_UID: optionalIdSchema,
  BULLPEN_CHATGPT_GIT_GID: optionalIdSchema,
  BULLPEN_DEPS_GID: optionalIdSchema,
  BULLPEN_RELEASE_TEST_UID: optionalIdSchema,
  BULLPEN_RELEASE_TEST_GID: optionalIdSchema,
  BULLPEN_DEP_CACHE: z.string().optional(),
  BULLPEN_CONTAINER_PROJECTS: z.string().optional(),
  BULLPEN_BECKWITH_PROJECTS: z.string().optional(),
  BULLPEN_APP_TOKEN_PROJECTS: z.string().optional(),
  BULLPEN_AGENT_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
  BULLPEN_AGENT_BIND: z.preprocess(emptyToUndefined, z.string().optional()),
  BULLPEN_AGENT_SOURCES: z.string().optional(),
  BULLPEN_AGENT_ENDED_RUNS: z.string().optional(),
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
  BULLPEN_API_CREDIT_RESERVE_USD: z.preprocess(emptyToUndefined, z.coerce.number().finite().min(0).default(DEFAULT_API_CREDIT_RESERVE_USD)),
  BULLPEN_API_CREDIT_GRANT_START: z.preprocess(emptyToUndefined, z.iso.datetime({ offset: true }).optional()),
  BULLPEN_API_CREDIT_GRANT_END: z.preprocess(emptyToUndefined, z.iso.datetime({ offset: true }).optional()),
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
  BULLPEN_BOARDROOM_URL: z.preprocess(emptyToUndefined, z.string().refine(isHttpUrl, 'must be an http or https URL').optional()),
  BULLPEN_PUBLIC_URL: z.string().min(1).refine(isHttpsOrigin, 'must be an https origin with no path'),
  BULLPEN_WEB_CLIENT_NETS: z.preprocess(emptyToUndefined, z.string().refine(isNetList, 'must be a comma-separated list of address/prefix networks').optional()),
  BULLPEN_TRUSTED_PROXY: z.preprocess(emptyToUndefined, z.string().refine(isIpList, 'must be a comma-separated list of IP addresses').optional()),
  BULLPEN_STT_URL: z.preprocess(emptyToUndefined, z.string().url().default('http://stt:8000')),
  BULLPEN_BLOG_PRIVATE_TERMS: z.string().optional(),
  BULLPEN_SELF_TRUSTED_CREATORS: z.string().optional(),
  BULLPEN_EXCLUDED_PROJECTS: z.string().optional(),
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
  BULLPEN_REROUTE: z.preprocess(emptyToUndefined, z.enum(REROUTE_MODES).default('shadow')),
  BULLPEN_REROUTE_AGENTS: z.preprocess(emptyToUndefined, z.string().default('[]').transform(parseJson).pipe(rerouteAgentsSchema)),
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
const NO_MERGE_DEPLOY_SERVICES: readonly string[] = ['bullpen', 'workbench', 'keg-config'];

const deliverySchema = z.object({ mode: z.enum(DELIVERY_MODES as [DeliveryMode, ...DeliveryMode[]]) }).strict();

const AUTHOR_NAME_PATTERN = /^[^<>\p{Cc}]+$/u;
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
    github_token_secret: z.string().regex(PROJECT_GITHUB_TOKEN_SECRET_PATTERN, 'must name a vault secret like "github-token-infra"').refine((name) => name !== INFRA_BRANCH_TOKEN_SECRET, `${INFRA_BRANCH_TOKEN_SECRET} is reserved for Bullpen's own side-branch push`).optional(),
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
    if (project.delivery?.mode === 'pr' && project.deploy.kind === 'keg' && NO_MERGE_DEPLOY_SERVICES.includes(project.deploy.keg_service)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delivery', 'mode'], message: `PR mode is not supported for the Keg services ${NO_MERGE_DEPLOY_SERVICES.join(', ')}: Bullpen may not deploy them from a ticket run` });
    }
    if (project.kind === DOCS_KIND && project.deploy.kind !== 'none') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['deploy', 'kind'], message: 'a docs project never deploys: use {"kind": "none"}' });
    }
    if (project.kind !== DOCS_KIND && project.test_command === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['test_command'], message: 'required for a code project (only a docs project may leave it out)' });
    }
  });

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

export function slotUidsFrom(base: number | undefined): number[] {
  return base === undefined ? [] : Array.from({ length: MAX_RUN_LIMIT }, (_, index) => base + index);
}

function parseCoordSlotUidBase(raw: string | undefined, coordUser: CoordUser | undefined, usedUids: ReadonlyArray<number | undefined>, problems: string[]): number | undefined {
  if (raw === undefined) return undefined;
  if (coordUser === undefined) {
    problems.push('BULLPEN_COORD_SLOT_UID_BASE needs BULLPEN_COORD_UID/GID: slot users share the coordinator gid');
    return undefined;
  }
  const uids = slotUidsFrom(Number(raw));
  const taken = usedUids.filter((uid): uid is number => uid !== undefined && uids.includes(uid));
  if (taken.length > 0) problems.push(`BULLPEN_COORD_SLOT_UID_BASE: the ${MAX_RUN_LIMIT} slot uids from ${raw} include the configured uid ${taken.join(', ')}`);
  return Number(raw);
}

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

export function prototypeRunRefusal(
  config: Pick<AppConfig, 'coordUser' | 'prototypeCoordUser'>,
  project: Pick<ProjectConfig, 'prototype'>,
): string | undefined {
  if (project.prototype === undefined) return undefined;
  if (config.coordUser !== undefined && config.prototypeCoordUser !== undefined) return undefined;
  return 'a prototype runs only as the dedicated prototype user, and BULLPEN_PROTOTYPE_COORD_UID/GID (with BULLPEN_COORD_UID/GID) is not configured';
}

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

function parseSeparateUser(
  prefix: 'BULLPEN_SCREENSHOT' | 'BULLPEN_DEPS' | 'BULLPEN_CHATGPT' | 'BULLPEN_CHATGPT_GIT' | 'BULLPEN_RELEASE_TEST',
  uid: string | undefined,
  gid: string | undefined,
  others: ReadonlyArray<CoordUser | undefined>,
  problems: string[],
): CoordUser | undefined {
  const user = parseCoordUser(uid, gid, problems, prefix);
  if (user === undefined) return undefined;
  if (others.some((other) => other !== undefined && (other.uid === user.uid || other.gid === user.gid))) {
    problems.push(`${prefix}_UID/GID must differ from every coordinator uid and gid (coord, guarded and prototype)${prefix === 'BULLPEN_SCREENSHOT' ? '' : ' and the screenshot user'}`);
    return undefined;
  }
  return user;
}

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

function defaultOn(raw: string | undefined): boolean {
  return raw !== FLAG_OFF_VALUE;
}

function parseCommaList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export const ALL_PUBLIC_PROJECTS = 'all';

function resolvePublicProjects(raw: string | undefined, projects: readonly ProjectConfig[]): string[] {
  if (raw !== undefined && raw.trim().toLowerCase() === ALL_PUBLIC_PROJECTS) return projects.filter((project) => project.sideBranch !== true).map((project) => project.name);
  return parseCommaList(raw);
}

interface ContainerValues {
  BULLPEN_CONTAINER_PROJECTS?: string | undefined;
  BULLPEN_BECKWITH_PROJECTS?: string | undefined;
  BULLPEN_AGENT_PORT?: number | undefined;
  BULLPEN_AGENT_BIND?: string | undefined;
  BULLPEN_AGENT_SOURCES?: string | undefined;
  BULLPEN_AGENT_ENDED_RUNS?: string | undefined;
}

function listenerSettings(values: ContainerValues, required: boolean): Pick<AppConfig, 'agentPort' | 'agentBind' | 'agentSources'> {
  const port = values.BULLPEN_AGENT_PORT === undefined ? {} : { agentPort: values.BULLPEN_AGENT_PORT };
  const bind = values.BULLPEN_AGENT_BIND;
  const sources = parseCommaList(values.BULLPEN_AGENT_SOURCES);
  if (bind === undefined || sources.length === 0) {
    if (required) throw new ConfigError('the agent listener needs BULLPEN_AGENT_BIND (the host to listen on) and BULLPEN_AGENT_SOURCES (the addresses of the TLS proxy)');
    return port;
  }
  if (isWildcardHost(bind)) throw new ConfigError('BULLPEN_AGENT_BIND must name one host or address, not every interface');
  try {
    sourceAllowlist(sources);
  } catch (error) {
    throw new ConfigError(`BULLPEN_AGENT_SOURCES: ${errorMessage(error)}`, { cause: error });
  }
  try {
    assertBindRange(bind);
  } catch (error) {
    throw new ConfigError(`BULLPEN_AGENT_BIND: ${errorMessage(error)}`, { cause: error });
  }
  return { ...port, agentBind: bind, agentSources: sources };
}

function runsInAnyContainer(project: ProjectConfig): boolean {
  return sandboxOf(project) === 'coord' && project.deploy.kind !== 'keg';
}

function mayRunOnBeckwith(project: ProjectConfig): boolean {
  return runsInAnyContainer(project) && !BECKWITH_REFUSED_PROJECTS.has(project.name) && !BECKWITH_REFUSED_WORKBENCH_PROJECTS.has(project.workbenchProject);
}

function requireListable(variable: string, names: readonly string[], projects: readonly ProjectConfig[], usable: (project: ProjectConfig) => boolean): void {
  const unusable = names.filter((name) => !projects.some((project) => project.name === name && usable(project)));
  if (unusable.length > 0) throw new ConfigError(`${variable} names unknown, guarded, prototype, Keg-deployed or refused projects: ${unusable.join(', ')}`);
}

type ContainerLists = Pick<AppConfig, 'containerProjects' | 'beckwithProjects'>;

function containerSettings(values: ContainerValues, projects: readonly ProjectConfig[]): Pick<AppConfig, 'containerProjects' | 'beckwithProjects' | 'agentPort' | 'agentBind' | 'agentSources' | 'agentEndedRuns'> {
  const containerProjects = parseCommaList(values.BULLPEN_CONTAINER_PROJECTS);
  const beckwithProjects = parseCommaList(values.BULLPEN_BECKWITH_PROJECTS);
  const ended = parseCommaList(values.BULLPEN_AGENT_ENDED_RUNS);
  const required = containerProjects.length > 0 || beckwithProjects.length > 0 || values.BULLPEN_AGENT_PORT !== undefined;
  const listener = {
    ...listenerSettings(values, required),
    ...(ended.length === 0 ? {} : { agentEndedRuns: ended }),
  };
  requireListable('BULLPEN_CONTAINER_PROJECTS', containerProjects, projects, runsInAnyContainer);
  requireListable('BULLPEN_BECKWITH_PROJECTS', beckwithProjects, projects, mayRunOnBeckwith);
  return {
    ...(containerProjects.length === 0 ? {} : { containerProjects }),
    ...(beckwithProjects.length === 0 ? {} : { beckwithProjects }),
    ...listener,
  };
}

function appTokenRefusal(name: string, projects: readonly ProjectConfig[], containers: ContainerLists): string | undefined {
  const project = projects.find((candidate) => candidate.name === name);
  if (project === undefined) return 'is not a known project';
  if (hasGuardedPush(project)) return 'has denied_paths: Bullpen pushes it after the run, so its run holds no GitHub token';
  if (project.prototype !== undefined) return 'is a prototype, which already gets a repo token of its own';
  if (beckwithNamesOf(containers.beckwithProjects ?? []).includes(name)) return 'may run on beckwith, which is sent its own GitHub token';
  if (containers.containerProjects?.includes(name) === true) return 'runs in a container, where Bullpen cannot refresh a token file';
  return undefined;
}

function appTokenSettings(raw: string | undefined, projects: readonly ProjectConfig[], containers: ContainerLists, slotUidBase: number | undefined): Pick<AppConfig, 'appTokenProjects'> {
  const appTokenProjects = parseCommaList(raw);
  if (appTokenProjects.length === 0) return {};
  if (slotUidBase === undefined) throw new ConfigError('BULLPEN_APP_TOKEN_PROJECTS needs BULLPEN_COORD_SLOT_UID_BASE: each run keeps its token in files only its own slot user can read');
  const refused = appTokenProjects.flatMap((name) => {
    const why = appTokenRefusal(name, projects, containers);
    return why === undefined ? [] : [`${name} ${why}`];
  });
  if (refused.length > 0) throw new ConfigError(`BULLPEN_APP_TOKEN_PROJECTS cannot list these projects: ${refused.join('; ')}`);
  return { appTokenProjects };
}

function withInfraBranches(listed: ProjectConfig[], repo: string, problems: string[]): ProjectConfig[] {
  problems.push(...infraBranchProblems(listed, repo));
  return [...listed, infraBranchProject(repo, KEG_CLI_TOKEN_SECRET)];
}

export function loadConfig(env: NodeJS.ProcessEnv, projectsJson: string): AppConfig {
  const problems: string[] = [];
  const envResult = envSchema.safeParse(env);
  if (!envResult.success) problems.push(...formatIssues('', envResult.error));
  const listed = parseProjectsJson(projectsJson, problems);
  const projects = envResult.success && envResult.data.BULLPEN_INFRA_BRANCHES === INFRA_BRANCHES_ON_VALUE
    ? withInfraBranches(listed, envResult.data.BULLPEN_KEG_CLI_REPO, problems)
    : listed;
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

  const others = [coordUser, guardedCoordUser, prototypeCoordUser, screenshotUser, depsUser];
  const chatgptUser = envResult.success
    ? parseSeparateUser('BULLPEN_CHATGPT', envResult.data.BULLPEN_CHATGPT_UID, envResult.data.BULLPEN_CHATGPT_GID, others, problems)
    : undefined;
  const chatgptGitUser = envResult.success
    ? parseSeparateUser('BULLPEN_CHATGPT_GIT', envResult.data.BULLPEN_CHATGPT_GIT_UID, envResult.data.BULLPEN_CHATGPT_GIT_GID, [...others, chatgptUser], problems)
    : undefined;
  const releaseTestUser = envResult.success
    ? parseSeparateUser('BULLPEN_RELEASE_TEST', envResult.data.BULLPEN_RELEASE_TEST_UID, envResult.data.BULLPEN_RELEASE_TEST_GID, [...others, chatgptUser, chatgptGitUser], problems)
    : undefined;

  const configured = [...others, chatgptUser, chatgptGitUser, releaseTestUser].map((user) => user?.uid);
  const coordSlotUidBase = envResult.success
    ? parseCoordSlotUidBase(envResult.data.BULLPEN_COORD_SLOT_UID_BASE, coordUser, [...configured, envResult.data.BULLPEN_JOB_UID === undefined ? undefined : Number(envResult.data.BULLPEN_JOB_UID)], problems)
    : undefined;

  if (!envResult.success || problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n${problems.join('\n')}`);
  }
  const values = envResult.data;
  const containers = containerSettings(values, projects);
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
    ...(coordSlotUidBase === undefined ? {} : { coordSlotUidBase }),
    guardedCoordUser,
    prototypeCoordUser,
    screenshotUser,
    depsUser,
    ...(releaseTestUser === undefined ? {} : { releaseTestUser }),
    ...(chatgptUser === undefined || chatgptGitUser === undefined ? {} : { chatgptUsers: { codex: chatgptUser, git: chatgptGitUser } }),
    depCache: defaultOn(values.BULLPEN_DEP_CACHE),
    ...containers,
    ...appTokenSettings(values.BULLPEN_APP_TOKEN_PROJECTS, projects, containers, coordSlotUidBase),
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
    failoverCaps: { apiCreditMonthlyUsd: values.BULLPEN_API_CREDIT_MONTHLY_USD, openrouterMonthlyUsd: values.BULLPEN_OPENROUTER_MONTHLY_USD, apiCreditResetDay: values.BULLPEN_API_CREDIT_RESET_DAY, apiCreditReserveUsd: values.BULLPEN_API_CREDIT_RESERVE_USD, apiCreditGrant: apiCreditGrantOf(values.BULLPEN_API_CREDIT_GRANT_START, values.BULLPEN_API_CREDIT_GRANT_END) },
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
    boardroomUrl: values.BULLPEN_BOARDROOM_URL,
    publicUrl: new URL(values.BULLPEN_PUBLIC_URL).origin,
    webClientNets: values.BULLPEN_WEB_CLIENT_NETS === undefined ? [...DEFAULT_WEB_CLIENT_NETS] : parseCommaList(values.BULLPEN_WEB_CLIENT_NETS),
    trustedProxies: values.BULLPEN_TRUSTED_PROXY === undefined ? [] : parseCommaList(values.BULLPEN_TRUSTED_PROXY),
    sttUrl: values.BULLPEN_STT_URL,
    blogPrivateTerms: parsePrivateTerms(values.BULLPEN_BLOG_PRIVATE_TERMS),
    publicProjects: resolvePublicProjects(values.BULLPEN_PUBLIC_PROJECTS, projects),
    selfTrustedCreators: parseCommaList(values.BULLPEN_SELF_TRUSTED_CREATORS),
    excludedProjects: parseCommaList(values.BULLPEN_EXCLUDED_PROJECTS),
    coordMemoryCapMiB: values.BULLPEN_COORD_MEMORY_MB === undefined ? undefined : Number(values.BULLPEN_COORD_MEMORY_MB),
    commandMaxMinutes: Number(values.BULLPEN_COMMAND_MAX_MINUTES),
    healing: {
      enabled: values.BULLPEN_HEALING !== 'off' && values.BULLPEN_HEALING !== '0',
      disabled: parseCommaList(values.BULLPEN_HEALING_DISABLE) as ConditionId[],
      exitOnLoopStall: values.BULLPEN_HEALING_EXIT_ON_STALL === '1',
    },
    reroute: {
      mode: values.BULLPEN_REROUTE,
      agents: values.BULLPEN_REROUTE_AGENTS.map((agent) => ({ name: agent.name, handles: agent.handles, workbenchProjects: agent.workbench_projects, workbenchWrite: agent.workbench_write })),
    },
    projects,
  };
}
