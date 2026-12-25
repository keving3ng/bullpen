import type { StoredFinding } from './store.js';

export const MAX_FALLBACK_TRIES = 3;

const LOCATION = /^((?:[\w@.-]+\/)*(?:[\w@.-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|html|css|sql)|Dockerfile)):([1-9]\d{0,6}): /;

export interface FindingLocation {
  path: string;
  line: number;
}

export function fallbackHolds(delivered: readonly string[]): string[][] {
  const most = Math.max(Math.min(MAX_FALLBACK_TRIES, delivered.length - 1), 0);
  return Array.from({ length: most }, (_, index) => delivered.slice(delivered.length - (index + 1)));
}

function locationIn(text: string): FindingLocation | undefined {
  const [, path, line] = LOCATION.exec(text) ?? [];
  if (path === undefined || path.startsWith('-') || path.split('/').includes('..')) return undefined;
  return { path, line: Number(line) };
}

export function findingLocations(findings: readonly StoredFinding[]): FindingLocation[] | undefined {
  const found = findings.map((finding) => locationIn(finding.text));
  const located = found.filter((location) => location !== undefined);
  return located.length === 0 || located.length !== findings.length ? undefined : located;
}
