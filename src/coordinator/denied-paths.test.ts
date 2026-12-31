import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INFRA_DENIED_PATHS } from '../infra-branches.js';
import { deniedMatches, deniedPatternProblem, deniedPatternRegExp, isDeniedPath } from './denied-paths.js';

const JONAS_CONFIG = [
  'services/openbao/**',
  'scripts/vaultctl-*',
  'services/keg-config/compose.yaml',
  '**/*setup*.sh',
  'services/keg-config/upgrade-control-plane.sh',
  '.github/**',
  'CLAUDE.md',
  'AGENTS.md',
  '**/CLAUDE.md',
];

test('** as a whole segment matches zero or more segments', () => {
  assert.ok(isDeniedPath('services/openbao/config.hcl', ['services/openbao/**']));
  assert.ok(isDeniedPath('services/openbao/a/b/c.yaml', ['services/openbao/**']));
  assert.ok(isDeniedPath('services/openbao', ['services/openbao/**']), 'a file or symlink at the bare directory path is denied too');
  assert.ok(isDeniedPath('.github', ['.github/**']));
  assert.equal(isDeniedPath('services/openbaox', ['services/openbao/**']), false);
  assert.ok(isDeniedPath('x/y/z', ['**']), '`**` alone matches any path');
  assert.equal(isDeniedPath('services/openbao-ui/x', ['services/openbao/**']), false);
  assert.ok(isDeniedPath('setup.sh', ['**/*setup*.sh']), 'leading ** matches zero segments');
  assert.ok(isDeniedPath('a/b/pre-setup-node.sh', ['**/*setup*.sh']));
  assert.ok(isDeniedPath('a/x/y/b', ['a/**/b']));
  assert.ok(isDeniedPath('a/b', ['a/**/b']));
  assert.ok(isDeniedPath('.github/workflows/ci.yml', ['.github/**']));
  assert.ok(isDeniedPath('CLAUDE.md', ['**/CLAUDE.md']));
  assert.ok(isDeniedPath('docs/deep/CLAUDE.md', ['**/CLAUDE.md']));
});

test('single-segment * and ? never cross "/"', () => {
  assert.ok(isDeniedPath('scripts/vaultctl-unseal', ['scripts/vaultctl-*']));
  assert.ok(isDeniedPath('scripts/vaultctl-', ['scripts/vaultctl-*']));
  assert.equal(isDeniedPath('scripts/vaultctl-x/y', ['scripts/vaultctl-*']), false);
  assert.equal(isDeniedPath('scripts/sub/vaultctl-x', ['scripts/vaultctl-*']), false);
  assert.equal(isDeniedPath('a/setup.sh', ['*setup*.sh']), false, 'a pattern without / is anchored at the root');
  assert.ok(isDeniedPath('.setup.sh', ['*setup*.sh']), '* matches dot files');
  assert.ok(isDeniedPath('ab', ['a?']));
  assert.equal(isDeniedPath('a/', ['a?']), false);
  assert.equal(isDeniedPath('docs/CLAUDE.md', ['CLAUDE.md']), false, 'CLAUDE.md alone is only the root file');
  assert.equal(isDeniedPath('claude.md', ['CLAUDE.md']), false, 'case-sensitive');
});

test('a trailing ** matches names with newlines and line separators (no bypass through odd file names)', () => {
  for (const path of ['services/openbao/evil\n.hcl', 'services/openbao/\n', '.github/workflows/x\u2028.yml', '.github/x\u2029', '.github/a\rb']) {
    assert.ok(isDeniedPath(path, ['services/openbao/**', '.github/**']), JSON.stringify(path));
  }
  assert.ok(isDeniedPath('scripts/vaultctl-\n', ['scripts/vaultctl-*']));
  assert.ok(isDeniedPath('a/\n/setup.sh', ['**/*setup*.sh']));
  assert.ok(isDeniedPath('\nsetup.sh', ['**/*setup*.sh']));
});

test('regular expression characters in a pattern match literally', () => {
  assert.ok(isDeniedPath('a.b+c(d)', ['a.b+c(d)']));
  assert.equal(isDeniedPath('aXb+c(d)', ['a.b+c(d)']), false);
  assert.ok(isDeniedPath('x[1].txt', ['x[1].txt']));
});

test('jonas-config: denied and allowed paths', () => {
  const denied = [
    'services/openbao/policy.hcl', 'scripts/vaultctl-init', 'services/keg-config/compose.yaml', 'scripts/node-setup.sh',
    'setup.sh', 'services/keg-config/upgrade-control-plane.sh', '.github/CODEOWNERS', 'CLAUDE.md', 'AGENTS.md', 'services/x/CLAUDE.md',
  ];
  const allowed = ['services/keg-config/other.yaml', 'scripts/keg', 'README.md', 'services/vault/AGENTS.md', 'scripts/setup.py', 'github/x'];
  assert.deepEqual(deniedMatches([...denied, ...allowed], JONAS_CONFIG), denied);
});

test('BULLPEN-779: the side-branch list covers the access-bearing folders at any depth and leaves their neighbours alone', () => {
  const denied = [
    'services/openbao', 'services/openbao/Dockerfile', 'services/openbao/policies/agent-bullpen.hcl', 'services/github-runners/controller/policy.py',
    'services/agent-launcher/a/b.py', 'services/caddy/sites/x.caddy', 'services/verdaccio/config.yaml', 'services/manifest.yml',
    'services/keg-config/catalog.json',
  ];
  const allowed = ['services/openbao-ui/x', 'services/caddyfile', 'services/app/manifest.yml', 'services/keg-config/README.md', 'docs/x.md'];
  assert.deepEqual(deniedMatches([...denied, ...allowed], INFRA_DENIED_PATHS), denied);
});

test('deniedMatches: distinct paths in order; no patterns matches nothing', () => {
  assert.deepEqual(deniedMatches(['b/x', 'a', 'b/x'], ['b/**', 'a']), ['b/x', 'a']);
  assert.deepEqual(deniedMatches(['CLAUDE.md'], []), []);
});

test('unusable patterns are refused', () => {
  for (const pattern of ['', ' a', '/abs', 'dir/', 'a//b', './a', 'a/../b', 'a**/b', 'a/b**', 'a\\b']) {
    assert.notEqual(deniedPatternProblem(pattern), undefined, pattern);
    assert.throws(() => deniedPatternRegExp(pattern));
  }
  for (const pattern of JONAS_CONFIG) assert.equal(deniedPatternProblem(pattern), undefined, pattern);
});

test('consecutive ** segments are refused (they could not widen a match, and must never narrow one)', () => {
  for (const pattern of ['a/**/**', '**/**', '**/**/x']) {
    assert.match(deniedPatternProblem(pattern) ?? '', /consecutive/, pattern);
    assert.throws(() => deniedPatternRegExp(pattern), /consecutive/);
  }
  assert.ok(isDeniedPath('a/b/c', ['a/**']));
  assert.ok(isDeniedPath('a', ['a/**']));
  assert.ok(isDeniedPath('x/a/b/c', ['**/a/**']));
  assert.ok(isDeniedPath('a', ['**/a/**']));
});
