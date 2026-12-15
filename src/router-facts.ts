/**
 * BULLPEN-179: what the message router may answer from, for one project: its link and health, a prototype's brief,
 * the project's open tickets, its last runs and (for Kevin's own projects) the start of its README. Each source that
 * fails is left out with one line saying so; this never throws. Every line is fenced by the router as untrusted.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { PrototypeRecord } from './clients/keg-prototypes.js';
import type { WorkbenchClient } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { listRecentRuns } from './store/runs.js';
import { ticketSummary } from './store/ticket-summaries.js';
import type { RepoDocsReader } from './triage/repo-docs.js';

const MAX_TICKETS = 8;
const MAX_RUNS = 5;
const MAX_LINE_CHARS = 200;
const MAX_README_CHARS = 1_500;

export interface RouterFactsDeps {
  db: DatabaseSync;
  workbench: Pick<WorkbenchClient, 'listTasks'>;
  /** Keg's record of a prototype, or undefined when Keg has none. */
  prototype: (name: string) => Promise<PrototypeRecord | undefined>;
  repoDocs: RepoDocsReader;
}

const clip = (text: string, max = MAX_LINE_CHARS): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

async function prototypeFacts(deps: RouterFactsDeps, name: string): Promise<string[]> {
  const record = await deps.prototype(name);
  if (record === undefined) return ['Keg has no record of this prototype right now.'];
  return [
    `What it does: ${clip(record.brief.does)}`,
    `Left out on purpose: ${clip(record.brief.leaves_out)}`,
    `Link: ${record.url}`,
    `Live: ${record.health?.ok === true ? 'yes, Keg says it is healthy' : 'not healthy or not deployed yet'}`,
  ];
}

async function ownFacts(deps: RouterFactsDeps, project: ProjectConfig): Promise<string[]> {
  const lines: string[] = [];
  if (project.healthUrl !== undefined) lines.push(`Link: ${new URL(project.healthUrl).origin}`);
  const readme = (await deps.repoDocs(project.workbenchProject)).find((doc) => doc.name === 'README.md');
  if (readme !== undefined) lines.push(`README (start): ${clip(readme.text.replace(/\s+/g, ' '), MAX_README_CHARS)}`);
  return lines;
}

async function ticketFacts(deps: RouterFactsDeps, project: ProjectConfig): Promise<string[]> {
  const tasks = (await deps.workbench.listTasks(project.workbenchProject, 'active')).slice(0, MAX_TICKETS);
  if (tasks.length === 0) return ['Open tickets: none.'];
  return ['Open tickets:', ...tasks.map((task) => `- ${clip(task.title)} (${task.status}${task.claimActive ? ', being worked on now' : ''})`)];
}

function runFacts(deps: RouterFactsDeps, project: ProjectConfig): string[] {
  const runs = listRecentRuns(deps.db, { project: project.name, limit: MAX_RUNS });
  if (runs.length === 0) return ['Recent runs: none.'];
  return ['Recent runs, newest first:', ...runs.map((run) => {
    const what = ticketSummary(deps.db, run.ticket)?.what ?? run.ticket;
    return `- ${clip(what)}: ${run.outcome ?? run.status}, ended ${run.endedAt}${run.reason === undefined ? '' : ` (${clip(run.reason, 120)})`}`;
  })];
}

async function guard(label: string, read: () => Promise<string[]> | string[]): Promise<string[]> {
  try {
    return await read();
  } catch {
    return [`(${label} could not be read just now)`];
  }
}

export async function routerFacts(deps: RouterFactsDeps, project: ProjectConfig): Promise<string[]> {
  const about = project.prototype === undefined
    ? guard('the project details', () => ownFacts(deps, project))
    : guard('the prototype details', () => prototypeFacts(deps, project.prototype ?? ''));
  const parts = await Promise.all([about, guard('the tickets', () => ticketFacts(deps, project)), guard('the runs', () => runFacts(deps, project))]);
  const screenshots = project.prototype === undefined
    ? 'Bullpen cannot take screenshots on request.'
    : 'Bullpen cannot take screenshots of prototypes: their sites are never opened in its browser.';
  return [...parts.flat(), screenshots];
}
