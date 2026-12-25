import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { WorkbenchProject } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { SuiteRunRecord } from '../coordinator/suite-runs.js';
import { SUITE_RUN_EVENT } from '../coordinator/suite-runs.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import { parseTestLog, TEST_PATHS, testLogArgs } from './test-changes.js';
import type { ChangedTest, TestCommit } from './test-changes.js';

const CATALOG_EVENT = 'test_catalog';
const TEST_BLOCK_TICKET = 'BENCH-229';
const MAIN_REF = 'origin/main';
const ACTIVE = 'active';
const DAY_MS = 24 * 60 * 60 * 1000;
const RUNTIME_HISTORY_MS = 28 * DAY_MS;
const SAMPLE_SIZE = 8;
const MAX_CASES = 3;
const MAX_LISTED = 5;
const MAX_CANDIDATES = 20;
const MAX_TEXT_CHARS = 200;
const MAX_REASON_CHARS = 300;
const MIN_LIKE_RUNS = 3;
const SLOW_RATIO = 1.5;
const SLOW_EXTRA_MS = 30_000;
const MIN_LIKE_CHANGES = 5;
const GROWTH_RATIO = 3;
const GROWTH_EXTRA_LINES = 200;

export const TEST_REVIEW_SCHEMA = z.object({
  id: z.string().regex(/^T[1-9]\d?$/, 'not a sampled test id'),
  verdict: z.enum(['guards_behaviour', 'unnecessary', 'unsure']),
  reason: z.string().trim().min(1).max(MAX_REASON_CHARS),
});
export type TestVerdict = z.output<typeof TEST_REVIEW_SCHEMA>;
export const MAX_TEST_REVIEWS = SAMPLE_SIZE;

export interface TestSources {
  projects: readonly ProjectConfig[];
  listProjects: () => Promise<WorkbenchProject[]>;
  repoOf: (project: ProjectConfig) => { git: GitRunner; dir: string };
}

export interface TestReviewDeps {
  db: DatabaseSync;
  redactor: Redactor;
  sources: TestSources | undefined;
  from: string;
  end: string;
}

interface SuiteRun extends SuiteRunRecord {
  project: string;
  ticket: string;
  at: string;
}

interface SampledTest extends ChangedTest {
  id: string;
  project: string;
  ticket: string;
  sha: string;
}

type Changes = { kind: 'read'; commits: TestCommit[]; earlier: TestCommit[] } | { kind: 'missing'; why: string };

interface ProjectTests {
  name: string;
  hasSuite: boolean;
  coordinatorRuns: number;
  suiteStarts: number;
  runs: SuiteRun[];
  earlierRuns: SuiteRun[];
  changes: Changes;
}

interface Catalog {
  measured: string[];
  held: string[];
  unseen: string[];
  added: string[];
  reactivated: string[];
  newlyHeld: string[];
  compared: boolean;
  statuses: Record<string, string>;
}

interface Regression {
  project: string;
  ticket: string;
  name: string;
}

export type TestReview =
  | { kind: 'missing'; why: string }
  | {
    kind: 'ok';
    from: string;
    catalog: Catalog;
    projects: ProjectTests[];
    sample: SampledTest[];
    regressions: { confirmed: Regression[]; unconfirmed: number };
    blocks: { recorded: number; named: string[] };
  };

function previousStatuses(db: DatabaseSync, end: string): Record<string, unknown> | undefined {
  const row = db.prepare("SELECT json_extract(payload, '$.statuses') AS statuses FROM events WHERE kind = ? AND json_extract(payload, '$.at') < ? ORDER BY id DESC LIMIT 1").get(CATALOG_EVENT, end);
  return row === undefined ? undefined : JSON.parse(String(row['statuses'])) as Record<string, unknown>;
}

function catalogOf(db: DatabaseSync, projects: readonly ProjectConfig[], listed: readonly WorkbenchProject[], end: string): Catalog {
  const statuses = Object.fromEntries(listed.map((project) => [project.id, project.status]));
  const before = previousStatuses(db, end);
  const label = (id: string): string => {
    const known = projects.find((project) => project.workbenchProject === id);
    return known?.prototype === undefined ? known?.name ?? id : `${known.name} (prototype)`;
  };
  const changed = (test: (now: string, then: unknown) => boolean): string[] =>
    before === undefined ? [] : listed.filter((project) => test(project.status, before[project.id])).map((project) => label(project.id));
  const statusOf = (project: ProjectConfig): string | undefined => statuses[project.workbenchProject];
  return {
    statuses, compared: before !== undefined,
    measured: projects.filter((project) => statusOf(project) === ACTIVE).map((project) => project.name),
    held: listed.filter((project) => project.status !== ACTIVE).map((project) => `${label(project.id)} (${project.status})`),
    unseen: [
      ...projects.filter((project) => statusOf(project) === undefined).map((project) => `${project.name} (not in Workbench's catalog)`),
      ...listed.filter((project) => project.status === ACTIVE && !projects.some((known) => known.workbenchProject === project.id)).map((project) => `${project.id} (not run by Bullpen)`),
    ],
    added: changed((now, then) => now === ACTIVE && then === undefined),
    reactivated: changed((now, then) => now === ACTIVE && then !== undefined && then !== ACTIVE),
    newlyHeld: changed((now, then) => now !== ACTIVE && then === ACTIVE),
  };
}

function suiteRunsOf(db: DatabaseSync, project: string, since: string, end: string): SuiteRun[] {
  return db.prepare('SELECT ts, ticket, payload FROM events WHERE kind = ? AND project = ? AND ts > ? AND ts <= ? ORDER BY id ASC').all(SUITE_RUN_EVENT, project, since, end)
    .map((row) => ({ ...(JSON.parse(String(row['payload'])) as SuiteRunRecord), project, ticket: String(row['ticket'] ?? ''), at: String(row['ts']) }));
}

function countIn(db: DatabaseSync, sql: string, project: string, from: string, end: string): number {
  return Number(db.prepare(sql).get(project, from, end)?.['n'] ?? 0);
}

function logFailure(deps: TestReviewDeps, stage: string, error: unknown, project?: string): void {
  appendEvent(deps.db, deps.redactor, { actor: 'audit', kind: 'error', ...(project === undefined ? {} : { project }), payload: { stage, message: errorMessage(error) } });
}

async function readChanges(deps: TestReviewDeps, sources: TestSources, project: ProjectConfig, coordinatorRuns: number): Promise<Changes> {
  if (coordinatorRuns === 0) return { kind: 'missing', why: 'no run refreshed its copy of main' };
  const earlierFrom = new Date(2 * Date.parse(deps.from) - Date.parse(deps.end)).toISOString();
  try {
    const { git, dir } = sources.repoOf(project);
    const result = await git(testLogArgs(earlierFrom, deps.end, MAIN_REF), dir);
    if (result.code !== 0) throw new Error(`git log failed (exit ${result.code}): ${result.stderr.slice(0, MAX_TEXT_CHARS)}`);
    const commits = parseTestLog(result.stdout);
    return { kind: 'read', commits: commits.filter((commit) => commit.at > deps.from), earlier: commits.filter((commit) => commit.at <= deps.from) };
  } catch (error) {
    logFailure(deps, 'audit test changes', error, project.name);
    return { kind: 'missing', why: 'its test changes could not be read' };
  }
}

async function projectTests(deps: TestReviewDeps, sources: TestSources, project: ProjectConfig): Promise<ProjectTests> {
  const { db, from, end } = deps;
  const all = suiteRunsOf(db, project.name, new Date(Date.parse(from) - RUNTIME_HISTORY_MS).toISOString(), end);
  const coordinatorRuns = countIn(db, 'SELECT COUNT(*) AS n FROM runs WHERE project = ? AND started_at > ? AND started_at <= ?', project.name, from, end);
  return {
    name: project.name, hasSuite: project.testCommand.length > 0, coordinatorRuns,
    suiteStarts: countIn(db, "SELECT COUNT(*) AS n FROM events WHERE kind = 'test' AND project = ? AND ts > ? AND ts <= ?", project.name, from, end),
    runs: all.filter((run) => run.at > from), earlierRuns: all.filter((run) => run.at <= from),
    changes: await readChanges(deps, sources, project, coordinatorRuns),
  };
}

function sampleOf(projects: readonly ProjectTests[], seed: string): SampledTest[] {
  const rank = (test: Omit<SampledTest, 'id'>): string => createHash('sha256').update(`${seed} ${test.project} ${test.sha} ${test.path} ${test.name}`).digest('hex');
  const queues = projects.map(({ name, changes }) => (changes.kind === 'missing' ? [] : changes.commits.flatMap((commit) =>
    commit.changed.map((test) => ({ ...test, project: name, ticket: commit.ticket ?? commit.sha.slice(0, 10), sha: commit.sha }))))
    .sort((a, b) => rank(a).localeCompare(rank(b))));
  const rounds = Array.from({ length: SAMPLE_SIZE }, (_, round) => queues.flatMap((queue) => queue[round] ?? []));
  return rounds.flat().slice(0, SAMPLE_SIZE).map((test, index) => ({ id: `T${index + 1}`, ...test }));
}

async function isOlderTest(sources: TestSources, project: ProjectConfig, changes: Changes, ticket: string, name: string): Promise<boolean> {
  if (changes.kind === 'missing') return false;
  if ([...changes.commits, ...changes.earlier].some((commit) => commit.ticket === ticket && commit.changed.some((test) => test.isNew && test.name === name))) return false;
  const { git, dir } = sources.repoOf(project);
  return (await git(['grep', '--quiet', '--fixed-strings', '-e', name, MAIN_REF, '--', ...TEST_PATHS], dir)).code === 0;
}

async function regressionsOf(sources: TestSources, projects: readonly ProjectTests[]): Promise<{ confirmed: Regression[]; unconfirmed: number }> {
  const caught = projects.flatMap((project) => project.runs.filter((run) => run.outcome === 'passed' && run.afterFailure?.change === 'edited')
    .flatMap((run) => (run.afterFailure?.failing ?? []).map((name) => ({ project: project.name, ticket: run.ticket, name, changes: project.changes }))));
  const unique = [...new Map(caught.map((item) => [`${item.project} ${item.ticket} ${item.name}`, item])).values()];
  const confirmed: Regression[] = [];
  for (const { project: projectName, ticket, name, changes } of unique.slice(0, MAX_CANDIDATES)) {
    const project = sources.projects.find((known) => known.name === projectName);
    if (project !== undefined && await isOlderTest(sources, project, changes, ticket, name)) confirmed.push({ project: projectName, ticket, name });
  }
  const namesABug = (item: Regression): number => (/\b[A-Z][A-Z0-9]*-\d+\b/.test(item.name) ? 0 : 1);
  return { confirmed: confirmed.sort((a, b) => namesABug(a) - namesABug(b)), unconfirmed: unique.length - confirmed.length };
}

function blocksOf(db: DatabaseSync, projects: readonly string[], from: string, end: string): { recorded: number; named: string[] } {
  const rows = db.prepare("SELECT project, ticket, payload FROM events WHERE kind IN ('blocked', 'refused') AND ts > ? AND ts <= ? ORDER BY id ASC").all(from, end)
    .filter((row) => projects.includes(String(row['project'])));
  const named = rows.filter((row) => new RegExp(`\\b${TEST_BLOCK_TICKET}\\b`).test(String(row['payload'])));
  return { recorded: rows.length, named: [...new Set(named.map((row) => String(row['ticket'] ?? 'no ticket')))] };
}

export async function collectTestReview(deps: TestReviewDeps): Promise<TestReview> {
  const { sources, db, from, end } = deps;
  if (sources === undefined) return { kind: 'missing', why: 'no source of test data is connected' };
  let listed: WorkbenchProject[];
  try {
    listed = await sources.listProjects();
  } catch (error) {
    logFailure(deps, 'audit project catalog', error);
    return { kind: 'missing', why: 'Workbench\'s project catalog could not be read, so Bullpen cannot tell which projects are on hold' };
  }
  const catalog = catalogOf(db, sources.projects, listed, end);
  const projects: ProjectTests[] = [];
  for (const project of sources.projects.filter((known) => catalog.measured.includes(known.name))) projects.push(await projectTests(deps, sources, project));
  return {
    kind: 'ok', from, catalog, projects, sample: sampleOf(projects, from),
    regressions: await regressionsOf(sources, projects),
    blocks: blocksOf(db, catalog.measured, from, end),
  };
}

export function recordCatalog(db: DatabaseSync, redactor: Redactor, review: TestReview, at: string): void {
  if (review.kind === 'ok') appendEvent(db, redactor, { actor: 'audit', kind: CATALOG_EVENT, payload: { at, statuses: review.catalog.statuses } });
}

export function sampledTestsNote(review: TestReview): string | undefined {
  if (review.kind === 'missing' || review.sample.length === 0) return undefined;
  const tests = review.sample.map(({ id, project, ticket, path, name, isNew, excerpt }) => ({ id, project, ticket, path, name, new: isNew, diff: excerpt }));
  return 'Sampled changed tests: give one test_reviews entry per id. guards_behaviour: it fails if a behaviour someone relies on breaks. '
    + 'unnecessary: it repeats another test, checks trivial code or cannot fail. unsure: the diff is not enough to tell. Never judge by the number of tests.\n'
    + fenceUntrusted('repo', JSON.stringify(tests));
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] ?? 0 : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

interface TimedRun extends SuiteRun {
  durationMs: number;
}

function timedRuns(runs: readonly SuiteRun[]): Map<string, TimedRun[]> {
  const groups = new Map<string, TimedRun[]>();
  for (const run of runs) {
    if (!run.full || run.outcome !== 'passed' || run.durationMs === null) continue;
    const key = `${run.runner}, ${run.shared ? 'other runs active' : 'nothing else running'}`;
    groups.set(key, [...(groups.get(key) ?? []), { ...run, durationMs: run.durationMs }]);
  }
  return groups;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

function count(amount: number, one: string, many = `${one}s`): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

function clean(value: string, max = MAX_TEXT_CHARS): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

function limited(items: readonly string[], max = MAX_LISTED): string[] {
  return items.length > max ? [...items.slice(0, max), `- and ${items.length - max} more`] : [...items];
}

interface Lines {
  shown: string[];
  flags: string[];
}

function runtimeLines(project: ProjectTests): Lines {
  if (!project.hasSuite) return { shown: [`- ${project.name}: no test command configured`], flags: [] };
  if (project.coordinatorRuns === 0) return { shown: [`- ${project.name}: missing, no run this period`], flags: [] };
  const groups = timedRuns(project.runs);
  const earlier = timedRuns(project.earlierRuns);
  const flags: string[] = [];
  const shown = [...groups].map(([runner, runs]) => {
    const like = (earlier.get(runner) ?? []).map((run) => run.durationMs);
    const line = `- ${project.name} (${runner}): median ${seconds(median(runs.map((run) => run.durationMs)))} over ${count(runs.length, 'passing full run')}`;
    if (like.length < MIN_LIKE_RUNS) return `${line}; not compared, only ${count(like.length, 'earlier like run')}`;
    const usual = median(like);
    const slow = runs.filter((run) => run.durationMs > usual * SLOW_RATIO && run.durationMs > usual + SLOW_EXTRA_MS).sort((a, b) => b.durationMs - a.durationMs);
    if (slow[0] !== undefined) flags.push(`- ${project.name}: ${count(slow.length, 'suite run')} much slower than the usual ${seconds(usual)} on the same runner, slowest ${seconds(slow[0].durationMs)} (${slow[0].ticket})`);
    return `${line}; before, ${seconds(usual)} over ${like.length} like runs`;
  });
  return { shown: shown.length === 0 ? [`- ${project.name}: missing, no timed passing full run was recorded`] : shown, flags };
}

function rerunLines(project: ProjectTests): Lines {
  if (!project.hasSuite || project.coordinatorRuns === 0) return { shown: [], flags: [] };
  const full = project.runs.filter((run) => run.full);
  const unknown = full.filter((run) => run.outcome === 'unknown').length;
  const unseen = Math.max(0, project.suiteStarts - project.runs.length);
  const gaps = [
    ...(unknown === 0 ? [] : [`${count(unknown, 'full run')} with no visible result`]),
    ...(unseen === 0 ? [] : [`${count(unseen, 'start')} with no recorded end`]),
  ];
  const missing = gaps.length === 0 ? '' : `; missing: ${gaps.join(', ')}`;
  const judged = full.length - unknown;
  if (judged === 0) return { shown: [`- ${project.name}: missing, no full run with a visible result${missing}`], flags: [] };
  const passedAfter = (change: string): SuiteRun[] => full.filter((run) => run.outcome === 'passed' && run.afterFailure?.change === change);
  const flaky = passedAfter('none');
  const unclear = passedAfter('unclear').length;
  const doubt = unclear === 0 ? '' : `, ${unclear} more where it is unclear whether anything changed`;
  return {
    shown: [`- ${project.name}: ${count(flaky.length, 'flaky rerun')} in ${count(judged, 'full run')}${doubt}${missing}`],
    flags: flaky.map((run) => `- ${project.name}: the suite failed, then passed with nothing changed (${run.ticket})${(run.afterFailure?.failing ?? []).slice(0, MAX_CASES).map((name) => `: ${clean(name)}`).join('')}`),
  };
}

function netByTicket(commits: readonly TestCommit[]): Map<string, number> {
  const net = new Map<string, number>();
  for (const commit of commits) {
    const key = commit.ticket ?? commit.sha.slice(0, 10);
    net.set(key, (net.get(key) ?? 0) + commit.linesAdded - commit.linesRemoved);
  }
  return net;
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function growthLines({ name, changes }: ProjectTests): Lines {
  if (changes.kind === 'missing') return { shown: [`- ${name}: missing, ${changes.why}`], flags: [] };
  const total = (commits: readonly TestCommit[]): number => commits.reduce((sum, commit) => sum + commit.linesAdded - commit.linesRemoved, 0);
  const now = netByTicket(changes.commits);
  const sizes = [...now.values(), ...netByTicket(changes.earlier).values()];
  const usual = median(sizes.map(Math.abs));
  const large = sizes.length < MIN_LIKE_CHANGES ? [] : [...now].filter(([, net]) => net > usual * GROWTH_RATIO && net > usual + GROWTH_EXTRA_LINES);
  return {
    shown: [`- ${name}: ${signed(total(changes.commits))} test lines over ${count(now.size, 'change')} (period before: ${signed(total(changes.earlier))})`],
    flags: large.sort((a, b) => b[1] - a[1]).map(([ticket, net]) => `- ${name}: ${ticket} added ${net} test lines, far above the usual ${Math.round(usual)}`),
  };
}

const VERDICT_WORDS: Record<TestVerdict['verdict'], string> = { guards_behaviour: 'guards a behaviour', unnecessary: 'looks unnecessary', unsure: 'unsure' };

function verdictOf(test: SampledTest, verdicts: readonly TestVerdict[]): TestVerdict | undefined {
  return verdicts.find((verdict) => verdict.id === test.id);
}

function sampleLines(review: Extract<TestReview, { kind: 'ok' }>, verdicts: readonly TestVerdict[]): string[] {
  const read = review.projects.flatMap(({ changes }) => (changes.kind === 'read' ? [changes] : []));
  if (read.length === 0) return ['Missing: no project\'s test changes could be read.'];
  const total = read.reduce((sum, { commits }) => sum + commits.reduce((tests, commit) => tests + commit.changed.length, 0), 0);
  if (total === 0) return ['No test changed on main in the projects that could be read.'];
  return [`${review.sample.length} of ${total} changed tests:`, ...review.sample.map((test) => {
    const verdict = verdictOf(test, verdicts);
    const judged = verdict === undefined ? 'not reviewed' : `${VERDICT_WORDS[verdict.verdict]}: ${clean(verdict.reason, MAX_REASON_CHARS)}`;
    return `- ${test.project} ${test.ticket}, "${clean(test.name)}": ${judged}`;
  })];
}

function unnecessaryCases(review: Extract<TestReview, { kind: 'ok' }>, verdicts: readonly TestVerdict[]): string[] {
  const sampled = review.sample.filter((test) => verdictOf(test, verdicts)?.verdict === 'unnecessary')
    .map((test) => `- ${test.project} ${test.ticket}: "${clean(test.name)}" looks unnecessary, for Kevin to check`);
  const cut = review.projects.flatMap(({ name, changes }) => (changes.kind === 'missing' ? [] : changes.commits.flatMap((commit) =>
    commit.cut.slice(0, 1).map((test) => `- ${name} ${commit.ticket ?? commit.sha.slice(0, 10)}: cut "${clean(test)}" and kept the rest of its file`))));
  return [...sampled, ...cut].slice(0, MAX_CASES);
}

function catalogLines(catalog: Catalog): string[] {
  const named = (label: string, names: readonly string[]): string[] => (names.length === 0 ? [] : [`- ${label}: ${names.join(', ')}`]);
  return [
    `- Active and measured: ${catalog.measured.length === 0 ? 'none' : catalog.measured.join(', ')}`,
    ...named('On hold, nothing read or sampled', catalog.held),
    ...named('No data', catalog.unseen),
    ...(catalog.compared ? [] : ['- First catalog on record: new and reactivated projects are unknown until next week']),
    ...named('New', catalog.added), ...named('Reactivated', catalog.reactivated), ...named('Newly on hold', catalog.newlyHeld),
  ];
}

function flagsOf(review: Extract<TestReview, { kind: 'ok' }>): string[] {
  return review.projects.flatMap((project) => [runtimeLines(project), rerunLines(project), growthLines(project)].flatMap(({ flags }) => flags));
}

export function testReviewHasNews(review: TestReview, verdicts: readonly TestVerdict[]): boolean {
  if (review.kind === 'missing') return false;
  const { added, reactivated, newlyHeld } = review.catalog;
  return [flagsOf(review), unnecessaryCases(review, verdicts), review.regressions.confirmed, review.blocks.named, added, reactivated, newlyHeld].some((items) => items.length > 0);
}

function orNone(lines: readonly string[], none: string): string[] {
  return lines.length === 0 ? [none] : [...lines];
}

function blockLine({ recorded, named }: { recorded: number; named: string[] }): string {
  const where = 'Bullpen sees these only when a run\'s block names the ticket';
  return named.length === 0 ? `None of ${count(recorded, 'recorded block')} names ${TEST_BLOCK_TICKET}. ${where}, so others may be missing.`
    : `${count(named.length, 'ticket')} blocked naming ${TEST_BLOCK_TICKET}, of ${count(recorded, 'recorded block')}: ${named.slice(0, MAX_LISTED).join(', ')}. ${where}.`;
}

export function renderTestReview(review: TestReview, verdicts: readonly TestVerdict[]): string[] {
  const heading = '### Test value and friction';
  if (review.kind === 'missing') return [heading, `Missing, not zero: ${review.why}.`];
  const { confirmed, unconfirmed } = review.regressions;
  const unproven = unconfirmed === 0 ? [] : [`- ${count(unconfirmed, 'more failing test')} fixed before shipping, not confirmed as older than the change`];
  return [
    heading,
    `Since ${review.from}. "Missing" means nothing was measured; it never means zero. There is no target for the number of tests.`,
    '', 'Projects:', ...catalogLines(review.catalog),
    '', 'Sampled changed tests:', ...sampleLines(review, verdicts),
    '', 'Unnecessary cases caught:', ...orNone(unnecessaryCases(review, verdicts), 'None in what was read.'),
    '', 'Regressions protected (an older test failed, the code was edited, the suite passed):',
    ...orNone([...confirmed.slice(0, MAX_CASES).map((item) => `- ${item.project} ${item.ticket}: "${clean(item.name)}"`), ...unproven], 'None recorded.'),
    '', 'Suite time, like runners only:', ...review.projects.flatMap((project) => runtimeLines(project).shown),
    '', 'Flaky reruns:', ...orNone(review.projects.flatMap((project) => rerunLines(project).shown), 'Missing: no suite could have run.'),
    '', 'Test growth on main:', ...review.projects.flatMap((project) => growthLines(project).shown),
    '', 'Test blocks:', blockLine(review.blocks),
    '', 'Outliers for Kevin to look at:', ...orNone(limited(flagsOf(review)), 'None flagged in what could be compared.'),
  ];
}
