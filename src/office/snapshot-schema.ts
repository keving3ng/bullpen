/**
 * The public office snapshot Bullpen pushes to kgeng.dev (BULLPEN-29), schema v1, agreed with the site.
 * Only enums, counts, timestamps and allowlisted project keys and labels: no ticket ids, titles,
 * hostnames or any other free text. The site rejects unknown keys, duplicate ids and keys, and an
 * agents[].project that is not in projects; validateOfficeSnapshot enforces the same rules here, so an
 * invalid body is never sent.
 */

export const SNAPSHOT_VERSION = 1;
/** The site answers 413 above this many bytes; the schema's own limits keep every valid body far below it. */
export const MAX_SNAPSHOT_BYTES = 16 * 1024;
export const MAX_AGENTS = 12;
export const MAX_PROJECTS = 20;
export const MAX_READY = 999;
export const MAX_TOTAL = 9999;
export const MAX_LABEL_LENGTH = 40;

export const AGENT_ROLES = ['chief_of_staff', 'triage', 'coordinator'] as const;
export const AGENT_STATES = ['idle', 'working', 'blocked', 'paused'] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];
export type AgentState = (typeof AGENT_STATES)[number];

export interface SnapshotAgent {
  id: string;
  role: AgentRole;
  state: AgentState;
  project: string | null;
  since: string;
}

export interface SnapshotProject {
  key: string;
  label: string;
  ready: number;
  running: boolean;
  last_shipped_at: string | null;
}

export interface SnapshotTotals {
  shipped_24h: number;
  runs_24h: number;
  triaged_24h: number;
}

export interface OfficeSnapshot {
  version: typeof SNAPSHOT_VERSION;
  generated_at: string;
  agents: SnapshotAgent[];
  projects: SnapshotProject[];
  totals: SnapshotTotals;
}

export const AGENT_ID_PATTERN = /^(leon|tess|coord-([1-9]|1[0-9]))$/;
export const PROJECT_KEY_PATTERN = /^[a-z0-9-]{2,40}$/;
export const LABEL_PATTERN = /^[A-Za-z0-9 .-]{1,40}$/;
/** A UTC ISO-8601 timestamp as Date.toISOString writes it (the millisecond part is optional). */
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const TOP_KEYS = ['version', 'generated_at', 'agents', 'projects', 'totals'];
const AGENT_KEYS = ['id', 'role', 'state', 'project', 'since'];
const PROJECT_KEYS = ['key', 'label', 'ready', 'running', 'last_shipped_at'];
const TOTALS_KEYS = ['shipped_24h', 'runs_24h', 'triaged_24h'];

type Problems = string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoUtc(value: unknown): boolean {
  return typeof value === 'string' && ISO_UTC_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

function isIntegerInRange(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

/** An object with exactly these keys (all required, no others). Returns it, or undefined after recording the problem. */
function exactObject(value: unknown, keys: string[], where: string, problems: Problems): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    problems.push(`${where}: not an object`);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) problems.push(`${where}: unknown key ${key}`);
  }
  for (const key of keys) {
    if (!(key in value)) problems.push(`${where}: missing key ${key}`);
  }
  return value;
}

function checkAgent(value: unknown, index: number, projectKeys: Set<string>, problems: Problems): string | undefined {
  const where = `agents[${index}]`;
  const agent = exactObject(value, AGENT_KEYS, where, problems);
  if (agent === undefined) return undefined;
  const id = agent['id'];
  if (typeof id !== 'string' || !AGENT_ID_PATTERN.test(id)) problems.push(`${where}.id: invalid`);
  if (!AGENT_ROLES.some((role) => role === agent['role'])) problems.push(`${where}.role: invalid`);
  if (!AGENT_STATES.some((state) => state === agent['state'])) problems.push(`${where}.state: invalid`);
  if (!isIsoUtc(agent['since'])) problems.push(`${where}.since: invalid`);
  const project = agent['project'];
  if (project !== null && (typeof project !== 'string' || !projectKeys.has(project))) problems.push(`${where}.project: not null or a projects key`);
  return typeof id === 'string' ? id : undefined;
}

function checkProject(value: unknown, index: number, problems: Problems): string | undefined {
  const where = `projects[${index}]`;
  const project = exactObject(value, PROJECT_KEYS, where, problems);
  if (project === undefined) return undefined;
  const key = project['key'];
  if (typeof key !== 'string' || !PROJECT_KEY_PATTERN.test(key)) problems.push(`${where}.key: invalid`);
  const label = project['label'];
  if (typeof label !== 'string' || !LABEL_PATTERN.test(label)) problems.push(`${where}.label: invalid`);
  if (!isIntegerInRange(project['ready'], MAX_READY)) problems.push(`${where}.ready: invalid`);
  if (typeof project['running'] !== 'boolean') problems.push(`${where}.running: invalid`);
  const shipped = project['last_shipped_at'];
  if (shipped !== null && !isIsoUtc(shipped)) problems.push(`${where}.last_shipped_at: invalid`);
  return typeof key === 'string' ? key : undefined;
}

function checkDuplicates(ids: Array<string | undefined>, where: string, problems: Problems): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (id === undefined) continue;
    if (seen.has(id)) problems.push(`${where}: duplicate ${id}`);
    seen.add(id);
  }
}

function checkProjects(value: unknown, problems: Problems): Set<string> {
  if (!Array.isArray(value)) {
    problems.push('projects: not an array');
    return new Set();
  }
  if (value.length > MAX_PROJECTS) problems.push(`projects: more than ${MAX_PROJECTS}`);
  const keys = value.map((entry: unknown, index) => checkProject(entry, index, problems));
  checkDuplicates(keys, 'projects', problems);
  return new Set(keys.flatMap((key) => (key === undefined ? [] : [key])));
}

function checkAgents(value: unknown, projectKeys: Set<string>, problems: Problems): void {
  if (!Array.isArray(value)) {
    problems.push('agents: not an array');
    return;
  }
  if (value.length > MAX_AGENTS) problems.push(`agents: more than ${MAX_AGENTS}`);
  const ids = value.map((entry: unknown, index) => checkAgent(entry, index, projectKeys, problems));
  checkDuplicates(ids, 'agents', problems);
}

function checkTotals(value: unknown, problems: Problems): void {
  const totals = exactObject(value, TOTALS_KEYS, 'totals', problems);
  if (totals === undefined) return;
  for (const key of TOTALS_KEYS) {
    if (!isIntegerInRange(totals[key], MAX_TOTAL)) problems.push(`totals.${key}: invalid`);
  }
}

/** Every way `value` breaks the v1 schema (messages carry paths and rule names, never values). Empty means valid. */
export function validateOfficeSnapshot(value: unknown): string[] {
  const problems: Problems = [];
  const body = exactObject(value, TOP_KEYS, 'snapshot', problems);
  if (body === undefined) return problems;
  if (body['version'] !== SNAPSHOT_VERSION) problems.push('version: must be 1');
  if (!isIsoUtc(body['generated_at'])) problems.push('generated_at: invalid');
  const projectKeys = checkProjects(body['projects'], problems);
  checkAgents(body['agents'], projectKeys, problems);
  checkTotals(body['totals'], problems);
  return problems;
}
