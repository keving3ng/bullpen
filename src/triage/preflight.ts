import type { WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';

/**
 * BULLPEN-203: a deterministic preflight of what a ticket needs against what a Bullpen run for its project can do,
 * made before a paid coordinator starts. Leon's audit of 2026-12-14/15 found runs that worked for a while and then
 * blocked on a mismatch visible in the ticket text: code asked of a docs-only project, work that needs Kevin's Mac,
 * a deploy the project does not have, Bullpen's own database, or another repository. Each cost a run and then a
 * question for Kevin.
 *
 * The check reads only the ticket text and Bullpen's project config: it never starts a run, changes a permission or
 * asks for an approval. Its verdict is about capability only (dependencies, approvals, holds and the pacer are
 * checked elsewhere). In this phase a mismatch is a recommendation: an autonomous start is refused with the route,
 * and Kevin's own start goes ahead.
 */

export type CapabilityVerdict = 'supported' | 'unavailable' | 'unknown';

/** Where a mismatch goes: a one-tap Bullpen config change, a handoff to Kevin's Mac or foreground agent, or a split/link to another repo. */
export type CapabilityRoute = 'config_change' | 'handoff' | 'split_or_link' | 'attach_data';

/** Stable reason codes, one per capability a run lacks. */
export type CapabilityReason = 'code_in_docs_project' | 'needs_kevins_mac' | 'needs_bigger_model' | 'no_deploy' | 'bullpen_data' | 'other_repo' | 'no_ticket_text';

export interface CapabilityGap {
  reason: CapabilityReason;
  /** The words in the ticket that showed the need (at most 60 characters). */
  evidence: string;
  route: CapabilityRoute;
  remedy: string;
  owner: 'kevin' | 'leon' | 'foreground_agent';
}

export interface PreflightResult {
  verdict: CapabilityVerdict;
  /** The ticket version the verdict was computed from: a later edit makes it stale. */
  version: number;
  gaps: CapabilityGap[];
}

/** The refusal reason prefix for a Ready ticket a run cannot do (src/scheduler/auto-dispatch.ts, Leon's dispatch). */
export const CAPABILITY_MISMATCH_REASON = 'capability_mismatch';

/** A line naming another ticket (an example, a precedent) describes that ticket, not this one's needs. */
const OTHER_TICKET_ID = /\b[A-Z][A-Z0-9]+-\d+\b/;

const CODE_FILE = /\b(?:edit|change|update|fix|modify|add|write)\s+(?:the\s+|a\s+)?`?[\w./-]+\.(?:ts|tsx|js|mjs|cjs|py|sh|go|rs|rb|java|swift|kt|json|ya?ml|toml)\b/i;
const CODE_WORK = /\b(?:write|add|change|fix|implement|build|refactor|create)\s+(?:a\s+|an\s+|the\s+|some\s+)?(?:code|script|function|hook|cli|command|test|tests|module|bot|endpoint|api)\b|\bcode change|\(code\)/i;
const MAC = /\b(?:on|from|in|to)\s+kevin'?s\s+(?:mac|laptop|machine|computer)\b|\bon\s+the\s+mac\b|\bhis\s+(?:mac|home\s+folder|laptop)\b|(?:^|[\s`(])~\/|\/Users\/kevin\b|\bmac[- ]only\b|\bkeychain\b|\blaunchd\b/i;
const BIG_MODEL = /\b(?:max(?:imum)?\s+effort|effort\s+max|bigger\s+model|ultrathink)\b/i;
const DEPLOY = /\b(?:deploy(?:ed|ing|s)?|go(?:es)?\s+live|live\s+via|ship\s+to\s+production|self-deploy)\b/i;
const BULLPEN_DATA = /\b(?:read|reads|query|queries|look\s+at|inspect|pull|count|from)\s+(?:the\s+)?(?:bullpen'?s\s+(?:own\s+)?(?:database|db|sqlite)|bullpen\.db|(?:production|live)\s+database)\b/i;
const NAMED_REPO = /\b(?:the|in|from|to)\s+([a-z][\w.-]{2,})\s+(?:repo|repository)\b/gi;
const REPO_URL = /github\.com\/[\w.-]+\/([\w.-]+?)(?:\.git)?(?![\w-]|\.[\w-])/gi;
/** Words before "repo" that name no particular repository. */
const NOT_A_REPO_NAME = new Set(['this', 'that', 'same', 'other', 'another', 'project', 'project\'s', 'its', 'own', 'main', 'docs', 'code', 'new', 'right', 'wrong', 'shared', 'git', 'github', 'remote', 'local', 'upstream', 'target', 'source', 'whole', 'entire', 'kevin\'s', 'his', 'a', 'an', 'the', 'one', 'each', 'every', 'any']);

/** The ticket text the rules read: title, description and acceptance, without lines that cite another ticket. */
function ticketLines(ticket: Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance'>): string[] {
  const own = ticket.id.toUpperCase();
  return [ticket.title, ticket.description, ticket.acceptance].join('\n').split('\n').filter((line) => {
    const cited = line.match(new RegExp(OTHER_TICKET_ID.source, 'g')) ?? [];
    return cited.every((id) => id === own);
  });
}

/** A keyword the ticket negates ("no deploy needed") or only documents ("Document how it is deployed") does not count. */
const NEGATION = /\b(?:no|not|never|without|don'?t|doesn'?t|needn'?t|nothing|skip)\b/i;
const DOCUMENTATION = /\b(?:document|documents|documenting|docs?|explain|describe)\b/i;

/** The text before a match in its own clause: a word in an earlier sentence or clause does not negate or document it (BULLPEN-312). */
function clauseBefore(line: string, index: number): string {
  const head = line.slice(0, index);
  const boundary = [...head.matchAll(/(?<!\b(?:e\.g|i\.e))[.;!?](?=\s|$)/gi)].at(-1);
  return boundary === undefined ? head : head.slice(boundary.index + 1);
}

function unnegatedMatch(line: string, pattern: RegExp): string | undefined {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  for (const match of line.matchAll(new RegExp(pattern.source, flags))) {
    const clause = clauseBefore(line, match.index);
    if (!NEGATION.test(clause.slice(-40)) && !DOCUMENTATION.test(clause)) return match[0].trim().slice(0, 60);
  }
  return undefined;
}

/** The first line with an affirmative match of a keyword rule: negated or documentation-only matches are skipped. */
function affirmativeMatch(lines: readonly string[], pattern: RegExp): string | undefined {
  for (const line of lines) {
    const found = unnegatedMatch(line, pattern);
    if (found !== undefined) return found;
  }
  return undefined;
}

function firstMatch(lines: readonly string[], pattern: RegExp): string | undefined {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match !== null) return match[0].trim().slice(0, 60);
  }
  return undefined;
}

function repoBasename(url: string): string {
  return (url.split('/').at(-1) ?? '').replace(/\.git$/, '').toLowerCase();
}

/** Every repository name the ticket names ("the botkit repo", a GitHub URL), lower case, in order. */
function namedRepos(lines: readonly string[]): string[] {
  const text = lines.join('\n');
  return [...text.matchAll(NAMED_REPO), ...text.matchAll(REPO_URL)].map((match) => (match[1] ?? '').toLowerCase());
}

function projectNames(project: ProjectConfig): string[] {
  return [project.name.toLowerCase(), project.workbenchProject.toLowerCase(), repoBasename(project.repo)];
}

/** Another repository the ticket names: one no Bullpen project carries, or another project's. */
function otherRepo(lines: readonly string[], project: ProjectConfig, projects: readonly ProjectConfig[]): { name: string; project?: string } | undefined {
  const own = new Set(projectNames(project));
  const name = namedRepos(lines).find((candidate) => candidate !== '' && !own.has(candidate) && !NOT_A_REPO_NAME.has(candidate));
  if (name === undefined) return undefined;
  const managed = projects.find((other) => projectNames(other).includes(name));
  return managed === undefined ? { name } : { name, project: managed.name };
}

function codeGap(lines: readonly string[], project: ProjectConfig, protectedProject: boolean): CapabilityGap | undefined {
  if (project.kind !== 'docs') return undefined;
  const evidence = affirmativeMatch(lines, CODE_WORK) ?? firstMatch(lines, CODE_FILE);
  if (evidence === undefined) return undefined;
  return protectedProject
    ? { reason: 'code_in_docs_project', evidence, route: 'handoff', owner: 'foreground_agent', remedy: `${project.name} is a protected docs-only project: hand the code part to Kevin's foreground agent` }
    : { reason: 'code_in_docs_project', evidence, route: 'config_change', owner: 'kevin', remedy: `${project.name} allows documentation only: make it a code project (kind "code" with a test command) or split the code part into a code project's ticket` };
}

function deployGap(lines: readonly string[], project: ProjectConfig): CapabilityGap | undefined {
  if (project.deploy.kind !== 'none') return undefined;
  const evidence = affirmativeMatch(lines, DEPLOY);
  if (evidence === undefined) return undefined;
  return { reason: 'no_deploy', evidence, route: 'config_change', owner: 'kevin', remedy: `${project.name} has no deploy: add one to its Bullpen config, or drop the deploy from the ticket` };
}

function repoGap(lines: readonly string[], project: ProjectConfig, projects: readonly ProjectConfig[]): CapabilityGap | undefined {
  const other = otherRepo(lines, project, projects);
  if (other === undefined) return undefined;
  const remedy = other.project === undefined
    ? `${other.name} is not a Bullpen project: add it as one, or split that part off for Kevin's foreground agent`
    : `${other.name} belongs to the ${other.project} project: split that part into a ${other.project} ticket and link the two`;
  return { reason: 'other_repo', evidence: other.name, route: 'split_or_link', owner: other.project === undefined ? 'kevin' : 'leon', remedy };
}

/**
 * What the ticket needs that a run for `project` cannot do. `protectedProject` is isProtectedProject(project); it is
 * passed in so this module stays free of the dispatch-authority import.
 */
export function preflightTicket(
  ticket: Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'version'>, project: ProjectConfig, projects: readonly ProjectConfig[], protectedProject: boolean,
): PreflightResult {
  if (`${ticket.description}${ticket.acceptance}`.trim() === '') {
    return { verdict: 'unknown', version: ticket.version, gaps: [{ reason: 'no_ticket_text', evidence: '', route: 'attach_data', owner: 'leon', remedy: 'the ticket has no description or acceptance to check' }] };
  }
  const lines = ticketLines(ticket);
  const mac = affirmativeMatch(lines, MAC);
  const model = affirmativeMatch(lines, BIG_MODEL);
  const data = firstMatch(lines, BULLPEN_DATA);
  const gaps = [
    codeGap(lines, project, protectedProject),
    mac === undefined ? undefined : { reason: 'needs_kevins_mac' as const, evidence: mac, route: 'handoff' as const, owner: 'foreground_agent' as const, remedy: 'runs are in Bullpen\'s container, without Kevin\'s Mac, home folder or local skills: hand it to his foreground agent' },
    model === undefined ? undefined : { reason: 'needs_bigger_model' as const, evidence: model, route: 'handoff' as const, owner: 'foreground_agent' as const, remedy: 'runs use their configured model at medium effort: hand it to Kevin\'s foreground agent, or drop the effort requirement' },
    deployGap(lines, project),
    data === undefined ? undefined : { reason: 'bullpen_data' as const, evidence: data, route: 'attach_data' as const, owner: 'leon' as const, remedy: 'runs cannot read Bullpen\'s database: Leon can query it and attach the rows to the ticket' },
    repoGap(lines, project, projects),
  ].filter((gap): gap is CapabilityGap => gap !== undefined);
  return { verdict: gaps.length === 0 ? 'supported' : 'unavailable', version: ticket.version, gaps };
}

/** The dispatch refusal for an unavailable verdict, or undefined: `capability_mismatch: <reason>: <remedy>` per gap. */
export function capabilityRefusal(result: PreflightResult): string | undefined {
  if (result.verdict !== 'unavailable') return undefined;
  return `${CAPABILITY_MISMATCH_REASON}: ${result.gaps.map((gap) => `${gap.reason} ("${gap.evidence}"): ${gap.remedy}`).join('; ')}`;
}
