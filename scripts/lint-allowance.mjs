import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export const BASELINE_PATH = join('scripts', 'lint-baseline.json');
export const REQUIRE_COMPARE_ENV = 'BULLPEN_REQUIRE_BASELINE_COMPARE';
const BASE_BRANCH = 'origin/main';

function total(sites) {
  return typeof sites === 'number' ? sites : Object.values(sites).reduce((sum, count) => sum + count, 0);
}

export function allowedSites(raw) {
  const allowed = new Map();
  for (const [rule, entry] of Object.entries(raw)) {
    const sites = Object.entries(entry.files).flatMap(([file, counts]) =>
      Object.entries(counts).map(([site, count]) => [[rule, file, site].join('\t'), { count, ticket: entry.ticket }]),
    );
    for (const [key, allowance] of sites) allowed.set(key, allowance);
  }
  return allowed;
}

function fileRises(label, sites, baseSites) {
  if (baseSites === undefined) return [`${label}: the file is new to the allowance`];
  if (typeof baseSites === 'number')
    return total(sites) > baseSites ? [`${label}: ${baseSites} -> ${total(sites)}`] : [];
  return Object.entries(sites)
    .filter(([site, count]) => count > (baseSites[site] ?? 0))
    .map(([site, count]) => `${label}  ${site}: ${baseSites[site] ?? 0} -> ${count}`);
}

export function risesAgainst(base, head) {
  return Object.entries(head).flatMap(([rule, entry]) => {
    const baseFiles = base[rule]?.files;
    if (baseFiles === undefined) return [];
    return Object.entries(entry.files).flatMap(([file, sites]) => fileRises(`${rule}  ${file}`, sites, baseFiles[file]));
  });
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? { read: true, value: result.stdout } : { read: false, error: result.error ?? result.stderr };
}

export function allowanceAtBase(root) {
  const prefix = git(root, ['rev-parse', '--show-prefix']);
  if (!prefix.read || prefix.value.trim() !== '') return { read: false, error: 'not the top of a git checkout' };
  const base = git(root, ['merge-base', 'HEAD', BASE_BRANCH]);
  if (!base.read) return base;
  const shown = git(root, ['show', `${base.value.trim()}:${BASELINE_PATH}`]);
  return shown.read ? { read: true, value: JSON.parse(shown.value) } : shown;
}
