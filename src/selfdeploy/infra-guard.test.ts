import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { holdForInfraGuard, infraGuardChanges } from './infra-guard.js';

const COMMITTER = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];

function repo(): { root: string; git: (args: string[]) => Promise<string>; commit: (files: Record<string, string>) => string } {
  const root = mkdtempSync(join(tmpdir(), 'infra-guard-'));
  const run = (args: string[]): string => execFileSync('git', [...COMMITTER, ...args], { cwd: root, encoding: 'utf8' });
  run(['init', '--quiet']);
  return {
    root,
    git: async (args) => run(args),
    commit: (files) => {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
      }
      run(['add', '-A']);
      run(['commit', '--quiet', '--allow-empty', '-m', 'x']);
      return run(['rev-parse', 'HEAD']).trim();
    },
  };
}

test('BULLPEN-649: the guard files and any source line that handles the infra token count as guard changes', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases: Array<[string, string, string, string[]]> = [
    ['a guard file', 'src/coordinator/side-branch.ts', 'a', ['src/coordinator/side-branch.ts']],
    ['the rule itself', 'src/selfdeploy/infra-guard.ts', 'a', ['src/selfdeploy/infra-guard.ts']],
    ['the launcher of the rule', 'src/release/live-deploy-child.ts', 'a', ['src/release/live-deploy-child.ts']],
    ['a new reader of the token', 'src/other.ts', "read('github-token-infra-branches')", ['src/other.ts']],
    ['the push guard wiring', 'src/coordinator/supervisor.ts', '      push: this.deps.guardedPush ?? guardedPush,', ['src/coordinator/supervisor.ts']],
    ['the git credential helper', 'src/coordinator/env.ts', 'a', ['src/coordinator/env.ts']],
    ['the hook switch-off', 'src/coordinator/git.ts', 'a', ['src/coordinator/git.ts']],
    ['the Keg sender', 'src/clients/keg.ts', 'a', ['src/clients/keg.ts']],
    ['the fetch wrapper', 'src/clients/abortable-fetch.ts', 'a', ['src/clients/abortable-fetch.ts']],
    ['any change to the submitting file', 'src/selfdeploy/run.ts', 'const x = 1;', ['src/selfdeploy/run.ts']],
    ['BULLPEN-649: a second sender elsewhere', 'src/scheduler/ship.ts', 'await submitSelfDeploy(connection, submission, send);', ['src/scheduler/ship.ts']],
    ['a second requester', 'src/leon/ship.ts', 'createKegRequester(url, agent, send)', ['src/leon/ship.ts']],
    ['the submission path spelled out', 'src/web/ship.ts', 'const path = `${base}/self-deploys`;', ['src/web/ship.ts']],
    ['a raw fetch in the release code', 'src/release/ship.ts', 'await fetch(url, init);', ['src/release/ship.ts']],
    ['a raw fetch handed on in self-deploy', 'src/selfdeploy/ship.ts', '  fetch: globalThis.fetch,', ['src/selfdeploy/ship.ts']],
    ['INFRA-424: the signer', 'src/selfdeploy/reviewer-attestation.ts', 'a', ['src/selfdeploy/reviewer-attestation.ts']],
    ['INFRA-424: the vault reader', 'src/secrets.ts', 'a', ['src/secrets.ts']],
    ['INFRA-424: a new reader of the reviewer key', 'src/leon/key.ts', 'await secrets.getReviewerKey();', ['src/leon/key.ts']],
    ['INFRA-424: a new signer', 'src/leon/sign.ts', 'signAttestation(key, reviewed, at)', ['src/leon/sign.ts']],
    ['INFRA-424: the attester wiring', 'src/app.ts', 'attest: createReviewerAttester({', ['src/app.ts']],
    ['INFRA-424: the key path spelled out', 'src/web/key.ts', "read('infra/keg-reviewer/key')", ['src/web/key.ts']],
    ['INFRA-424: the read result the signer depends on', 'src/read-result.ts', 'a', ['src/read-result.ts']],
    ['INFRA-424: the redactor', 'src/store/redact.ts', 'a', ['src/store/redact.ts']],
    ['INFRA-424: the release wiring', 'src/release/create.ts', 'a', ['src/release/create.ts']],
    ['INFRA-424: the user candidate code runs as', 'src/release/run-as.ts', 'a', ['src/release/run-as.ts']],
    ['INFRA-424: the image build', 'Dockerfile', 'FROM x', ['Dockerfile']],
    ['INFRA-424: the build context', '.dockerignore', 'x', ['.dockerignore']],
    ['INFRA-424: the installed packages', 'package-lock.json', '{}', ['package-lock.json']],
    ['INFRA-424: the compiler settings', 'tsconfig.json', '{}', ['tsconfig.json']],
    ['INFRA-424: the web compiler settings', 'web/tsconfig.json', '{}', ['web/tsconfig.json']],
    ['INFRA-424: the web build step', 'scripts/build-web.mjs', 'a', ['scripts/build-web.mjs']],
    ['INFRA-424: a shipped config file', 'config/projects.example.json', '{}', ['config/projects.example.json']],
    ['INFRA-424: a file of a kind nobody listed', 'patches/x.mjs', 'a', ['patches/x.mjs']],
    ['INFRA-424: a package planted beside the build step', 'scripts/node_modules/esbuild/index.js', 'a', ['scripts/node_modules/esbuild/index.js']],
    ['INFRA-424: a manifest beside the build step', 'scripts/package.json', '{}', ['scripts/package.json']],
    ['INFRA-424: a browser file', 'web/app.ts', 'a', []],
    ['INFRA-424: another script', 'scripts/run-tests.mjs', 'a', []],
    ['INFRA-424: a test fixture', 'test/fixture.json', 'a', []],
    ['INFRA-424: a document', 'docs/x.md', 'a', []],
    ['INFRA-424: the readme', 'README.md', 'b', []],
    ['INFRA-424: the lint settings', 'knip.json', '{}', []],
    ['INFRA-424: a use of the signer', 'src/leon/use.ts', 'await options.attest(reviewed, head);', ['src/leon/use.ts']],
    ['INFRA-424: another vault login', 'src/leon/login.ts', 'readSecretId: deps.readSecretId,', ['src/leon/login.ts']],
    ['a passed-in fetch and a git fetch', 'src/release/plain.ts', "await deps.fetch(url); await git(['fetch', remote]);", []],
    ['an ordinary change', 'src/plain.ts', 'const x = 1;', []],
    ['a test that names the token', 'src/plain.test.ts', 'branchToken', []],
    ['a document that names the token', 'docs/OPERATIONS.md', 'branchToken', []],
  ];
  let live = commit({ 'README.md': 'start' });
  for (const [label, path, content, expected] of cases) {
    const next = commit({ [path]: `${content}\n` });
    assert.deepEqual(await infraGuardChanges(git, live, next), expected, label);
    live = next;
  }
});

test('BULLPEN-649, INFRA-424: a passed release that changes the guard, or cannot be compared, is sent to Keg as objected with no attestation; others are untouched', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const live = commit({ 'src/a.ts': 'a\n' });
  const ordinary = commit({ 'src/a.ts': 'b\n' });
  const guarded = commit({ 'src/infra-branches.ts': 'c\n' });
  const sent: string[] = [];
  const keg = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push(String(init?.body));
    return new Response('{}');
  }) as typeof fetch;
  const cases: Array<[string, string, () => Promise<Array<string | undefined>>, string]> = [
    ['ordinary', ordinary, async () => [live, live], 'pass'],
    ['no successful update to compare with', ordinary, async () => [live, undefined], 'objected'],
    ['guard change', guarded, async () => [live], 'objected'],
    ['a newest release that never went live cannot hide a guard change', guarded, async () => [guarded, live], 'objected'],
    ['nothing known to be live', ordinary, async () => [undefined, undefined], 'objected'],
    ['Keg cannot be asked', ordinary, async () => Promise.reject(new Error('down')), 'objected'],
  ];
  for (const [label, commitSha, liveCommits, verdict] of cases) {
    const body = JSON.stringify({ commit_sha: commitSha, reviewer_verdict: 'pass', reviewer_summary: 'reviewer: no findings', reviewer_attestation: { verdict: 'pass' } });
    await holdForInfraGuard(keg, git, liveCommits)('http://keg.test/x', { method: 'POST', body });
    const got = JSON.parse(sent.at(-1) ?? '{}') as Record<string, string>;
    assert.equal(got['reviewer_verdict'], verdict, label);
    assert.equal('reviewer_attestation' in got, verdict === 'pass', label);
    assert.match(String(got['reviewer_summary']), verdict === 'pass' ? /^reviewer: no findings$/ : /^needs Kevin: it /, label);
  }
  const guard = holdForInfraGuard(keg, git, async () => [live]);
  const unreadable: Array<[string, string | URL | Request, RequestInit?]> = [
    ['bytes', 'http://keg.test/x', { method: 'POST', body: new Uint8Array() }],
    ['an unknown shape', 'http://keg.test/api/services/bullpen/self-deploys', { method: 'post', body: '{"commit":"a"}' }],
    ['a request object', new Request('http://keg.test/api/services/bullpen/self-deploys', { method: 'POST', body: '{}' })],
  ];
  const before = sent.length;
  for (const [label, input, init] of unreadable) await assert.rejects(guard(input, init), /cannot be read/, label);
  assert.equal(sent.length, before);
});

test('BULLPEN-649: every module the guard runs is itself a guard file', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync(new URL('../../src/selfdeploy/infra-guard.ts', import.meta.url), 'utf8');
  const imported = [...source.matchAll(/^import (?!type )[^;]*? from '(\.[^']+)\.js';/gm)].map((match) => posix.join('src/selfdeploy', `${match[1]}.ts`));
  assert.notEqual(imported.length, 0);
  const live = commit({ 'README.md': 'start' });
  const next = commit(Object.fromEntries(imported.map((path) => [path, 'changed\n'])));
  assert.deepEqual((await infraGuardChanges(git, live, next)).sort(), imported.sort());
});

test('INFRA-424: every module the signer and the vault reader run is itself a guard file', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const imported = ['src/selfdeploy/reviewer-attestation.ts', 'src/secrets.ts'].flatMap((module) => {
    const source = readFileSync(new URL(`../../${module}`, import.meta.url), 'utf8');
    return [...source.matchAll(/^import (?!type )[^;]*? from '(\.[^']+)\.js';/gm)].map((match) => posix.join(posix.dirname(module), `${match[1]}.ts`));
  });
  assert.notEqual(imported.length, 0);
  const live = commit({ 'README.md': 'start' });
  const next = commit(Object.fromEntries(imported.map((path) => [path, 'changed\n'])));
  assert.deepEqual((await infraGuardChanges(git, live, next)).sort(), [...new Set(imported)].sort());
});

test('INFRA-424: a package.json change waits unless only harmless keys changed', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = { name: 'x', type: 'module', scripts: { build: 'tsc', test: 'a' }, dependencies: { ws: '1' } };
  const held = ['package.json'];
  const cases: Array<[string, string, string[]]> = [
    ['only the test command and version', JSON.stringify({ ...base, version: '2', scripts: { build: 'tsc', test: 'b', lint: 'c' } }), []],
    ['the build command', JSON.stringify({ ...base, scripts: { build: 'tsc && node x.js', test: 'a' } }), held],
    ['the build command, spread over lines', JSON.stringify(base).replace('"build":"tsc"', '"build"\n:\n"node x.js"'), held],
    ['the build command, its name escaped', JSON.stringify(base).replace('"build":"tsc"', '"build":"tsc","b\\u0075ild":"node x.js"'), held],
    ['an install hook', JSON.stringify({ ...base, scripts: { ...base.scripts, postinstall: 'node x.js' } }), held],
    ['an import alias', JSON.stringify({ ...base, imports: { '#a': './b.js' } }), held],
    ['a dependency', JSON.stringify({ ...base, dependencies: { ws: '2' } }), held],
  ];
  for (const [label, next, expected] of cases) {
    const live = commit({ 'package.json': JSON.stringify(base) });
    assert.deepEqual(await infraGuardChanges(git, live, commit({ 'package.json': next })), expected, label);
  }
  const live = commit({ 'package.json': JSON.stringify(base) });
  const unreadable = commit({ 'package.json': '{' });
  await assert.rejects(infraGuardChanges(git, live, unreadable), SyntaxError);
});

test('INFRA-424: test files never reach the shipped image, so the guard may skip them', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.ok(dockerfile.includes("COPY --from=build /src/dist ./dist\nRUN find dist -name '*.test.*' -prune -exec rm -r {} +\n"));
});

test('INFRA-424: a symlink or a node_modules entry waits wherever it is', async (t) => {
  const { root, git, commit } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let live = commit({ 'web/app.ts': 'a' });
  const expectHeld = async (expected: string[], label: string): Promise<void> => {
    const next = commit({});
    assert.deepEqual(await infraGuardChanges(git, live, next), expected, label);
    live = next;
  };
  mkdirSync(join(root, 'scripts'), { recursive: true });
  symlinkSync('../web', join(root, 'scripts', 'node_modules'));
  await expectHeld(['scripts/node_modules'], 'a node_modules link');
  symlinkSync('app.ts', join(root, 'web', 'linked.ts'));
  await expectHeld(['web/linked.ts'], 'a link added');
  rmSync(join(root, 'web', 'linked.ts'));
  writeFileSync(join(root, 'web', 'linked.ts'), 'a');
  await expectHeld(['web/linked.ts'], 'a link turned into a file');
  writeFileSync(join(root, 'scripts', 'node_modules_note.txt'), 'a');
  await expectHeld([], 'a name that only starts like node_modules');
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'node_modules'), 'a');
  await expectHeld(['docs/node_modules'], 'a plain file named node_modules');
});
