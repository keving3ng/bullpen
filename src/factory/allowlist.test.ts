import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitRunner } from '../coordinator/git.js';
import type { RawChange } from '../coordinator/docs-guard.js';
import { checkFactoryCommits, factoryVerdict } from './allowlist.js';
import type { FactoryChange } from './allowlist.js';

const ADDED = (path: string): RawChange => ({ path, oldMode: '000000', newMode: '100644' });
const EDITED = (path: string): RawChange => ({ path, oldMode: '100644', newMode: '100644' });

/** A change whose commits made exactly these path changes, one line each, adding `lines` to every file. */
function change(entries: RawChange[], lines: string[] = ['assert.ok(true);']): FactoryChange {
  return {
    walked: entries,
    net: entries,
    numstat: entries.map((entry) => ({ path: entry.path, added: 1, removed: 0 })),
    addedLines: new Map(entries.map((entry) => [entry.path, lines])),
  };
}

function reasonsOf(project: string, input: FactoryChange): string[] {
  const verdict = factoryVerdict(project, input);
  return verdict.ok ? [] : verdict.reasons;
}

function reasons(entries: RawChange[], project = 'bullpen', lines?: string[]): string[] {
  return reasonsOf(project, change(entries, lines));
}

test('BULLPEN-91: new tests, the named office and blog test edits and edits of plain docs notes pass without a tap', () => {
  const cases: RawChange[][] = [
    [ADDED('src/office/new-scene.test.ts')],
    [ADDED('web/office/new.test.ts'), ADDED('src/blog/new.test.ts')],
    [EDITED('src/office/activity.test.ts'), EDITED('src/blog/draft.test.ts'), EDITED('web/office/summary.test.ts')],
    [EDITED('docs/code-size.md'), EDITED('docs/reading-list-trial.md')],
  ];
  for (const entries of cases) assert.deepEqual(reasons(entries), [], entries.map((entry) => entry.path).join(', '));
});

test('BULLPEN-91: a change to any never-allowed group is stopped, even when it is shaped like a new test', () => {
  const cases: [RawChange, string][] = [
    [EDITED('src/ticket-starts.test.ts'), 'it changed the approval code'],
    [ADDED('src/triage/new.test.ts'), 'it changed the approval code'],
    [EDITED('src/owner-commands.ts'), 'it changed the approval code'],
    [ADDED('src/leon/new.test.ts'), 'it changed the code that decides what agents may start'],
    [EDITED('src/dispatch-authority-cap.test.ts'), 'it changed the code that decides what agents may start'],
    [ADDED('src/web/new.test.ts'), 'it changed the security or login code'],
    [EDITED('web/no-inner-html.test.ts'), 'it changed the security or login code'],
    [EDITED('src/store/redact.test.ts'), 'it changed the security or login code'],
    [EDITED('src/secrets.test.ts'), 'it changed the password and secret code'],
    [ADDED('src/rotation/new.test.ts'), 'it changed the password and secret code'],
    [ADDED('src/coordinator/new.test.ts'), 'it changed the deploy code'],
    [ADDED('src/office/snapshot-push.test.ts'), 'it changed the deploy code'],
    [EDITED('Dockerfile'), 'it changed the deploy code'],
    [EDITED('keg.json'), 'it changed the deploy code'],
    [EDITED('scripts/test-budget.json'), 'it changed the build, CI or test rules'],
    [EDITED('web/tsconfig.json'), 'it changed the build, CI or test rules'],
    [EDITED('tsconfig.json'), 'it changed the build, CI or test rules'],
    [EDITED('package.json'), 'it changed the dependencies'],
    [EDITED('package-lock.json'), 'it changed the dependencies'],
    [ADDED('src/factory/new.test.ts'), 'it changed the tap-free list itself'],
    [EDITED('src/factory/allowlist.ts'), 'it changed the tap-free list itself'],
    [EDITED('AGENTS.md'), 'it changed the agent instructions'],
    [ADDED('docs/CLAUDE.md'), 'it changed the agent instructions'],
    [ADDED('src/office/agents.override.md'), 'it changed the agent instructions'],
    [EDITED('README.md'), 'it changed the agent instructions'],
    [ADDED('docs/superpowers/plans/new.md'), 'it changed the agent instructions'],
    [EDITED('docs/OPERATIONS.md'), 'it changed the agent instructions'],
    [ADDED('docs/operations.md'), 'it changed the agent instructions'],
    [EDITED('config/projects.json'), 'it changed the agent instructions'],
    [ADDED('src/memory/new.test.ts'), 'it changed the agent instructions'],
    [ADDED('.claude/settings.json'), 'it changed a file git treats specially'],
    [ADDED('.github/workflows/ci.yml'), 'it changed a file git treats specially'],
    [ADDED('.gitattributes'), 'it changed a file git treats specially'],
    [ADDED('src/office/.hidden.test.ts'), 'it changed a file git treats specially'],
    [EDITED('src/main.ts'), 'it changed the entry points'],
    [EDITED('src/config.test.ts'), 'it changed the entry points'],
    [EDITED('src/office/activity.ts'), 'it changed a file outside the tap-free list'],
    [EDITED('src/health.test.ts'), 'it changed a file outside the tap-free list'],
    [EDITED('web/index.html'), 'it changed a file outside the tap-free list'],
    [EDITED('docs/sub/note.md'), 'it changed a file outside the tap-free list'],
    [ADDED('docs/new-note.md'), 'it changed a file outside the tap-free list'],
    [ADDED('test/fixtures/scene.json'), 'it changed a file outside the tap-free list'],
    [ADDED('src/office/new.ts'), 'it changed a file outside the tap-free list'],
  ];
  for (const [entry, expected] of cases) {
    // Next to an allowed change, so the stop is the path's doing, not the change as a whole.
    assert.deepEqual(reasons([ADDED('src/office/new.test.ts'), entry]), [expected], entry.path);
  }
});

test('BULLPEN-91: deletions, renames, odd modes, binaries, skipped tests, size and other projects all ask', () => {
  const allowed = 'src/office/activity.test.ts';
  const cases: [string, FactoryChange, string, string][] = [
    ['deletion', change([{ path: allowed, oldMode: '100644', newMode: '000000' }]), 'bullpen', 'it deleted or renamed a file'],
    // A rename is a deletion plus an addition under --no-renames; a deletion in an earlier commit counts too.
    ['rename', { ...change([ADDED('src/office/renamed.test.ts')]), walked: [{ path: allowed, oldMode: '100644', newMode: '000000' }, ADDED('src/office/renamed.test.ts')] }, 'bullpen', 'it deleted or renamed a file'],
    ['symlink', change([{ path: 'src/office/link.test.ts', oldMode: '000000', newMode: '120000' }]), 'bullpen', 'it changed a file that is not plain text'],
    ['executable', change([{ path: allowed, oldMode: '100644', newMode: '100755' }]), 'bullpen', 'it changed a file that is not plain text'],
    ['was a symlink', change([{ path: allowed, oldMode: '120000', newMode: '100644' }]), 'bullpen', 'it changed a file that is not plain text'],
    ['binary', { ...change([ADDED('src/office/image.test.ts')]), numstat: [{ path: 'src/office/image.test.ts', added: undefined, removed: undefined }] }, 'bullpen', 'it changed a file that is not plain text'],
    ['too many files', change(Array.from({ length: 11 }, (_, index) => ADDED(`src/office/new-${index}.test.ts`))), 'bullpen', 'it is too big (11 files, 11 lines; the limit is 10 files and 400 lines)'],
    ['too many lines', { ...change([EDITED(allowed)]), numstat: [{ path: allowed, added: 300, removed: 101 }] }, 'bullpen', 'it is too big (1 file, 401 lines; the limit is 10 files and 400 lines)'],
    ['workbench', change([ADDED('src/new.test.ts')]), 'workbench', 'workbench has no tap-free list'],
    ['kegclaude docs', change([EDITED('docs/code-size.md')]), 'kegclaude', 'kegclaude has no tap-free list'],
    ['nothing', change([]), 'bullpen', 'it changed nothing'],
  ];
  for (const [name, input, project, expected] of cases) {
    assert.deepEqual(reasonsOf(project, input), [expected], name);
  }
  // A file new in an earlier commit is new on main; an existing test edited away and back is not.
  const touchedBack = { ...change([ADDED('src/office/new.test.ts')]), walked: [ADDED('src/office/new.test.ts'), EDITED('src/secrets.test.ts')] };
  assert.deepEqual(reasonsOf('bullpen', touchedBack), ['it changed the password and secret code']);
  for (const line of ["+test.skip('x', () => {});", "+it.only('x')", "+test('x', { skip: true }, () => {})", "+test('x', { todo: 'later' })", "+describe ['skip']('x')", '+test . only(', "+const skip = true; test('x', { skip }, () => {})", '+// only this one for now']) {
    assert.deepEqual(reasons([EDITED(allowed)], 'bullpen', [line]), ['it skips or narrows tests'], line);
  }
  assert.deepEqual(reasons([EDITED('docs/code-size.md')], 'bullpen', ['+todo: write more']), [], 'a docs note may say todo:');
});

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

test('BULLPEN-91: the check reads modes, binaries, deletions and skipped tests from the commits themselves', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-factory-'));
  const raw = createGitRunner();
  const git = async (args: string[]): Promise<string> => {
    const result = await raw(args, root, IDENTITY);
    assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  const write = (path: string, text: string | Buffer): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = async (): Promise<string> => {
    await git(['add', '-A']);
    await git(['commit', '--quiet', '--allow-empty', '-m', 'c']);
    return (await git(['rev-parse', 'HEAD'])).trim();
  };
  try {
    await git(['init', '--quiet', '-b', 'main']);
    write('src/office/activity.test.ts', "test('a', () => {});\n");
    write('src/secrets.test.ts', "test('s', () => {});\n");
    write('docs/note.md', 'notes\n');
    const base = await commit();
    const check = async (): Promise<string[]> => {
      const verdict = await checkFactoryCommits((args) => git(args), 'bullpen', base, await commit());
      return verdict.ok ? [] : verdict.reasons;
    };
    write('src/office/todo-list.test.ts', "test('new', () => {});\n"); // a path with 'todo' is not a skipped test
    write('docs/note.md', 'todo: more\n');
    assert.deepEqual(await check(), [], 'a new test and an edited docs note pass');
    write('docs/other.md', 'new\n');
    assert.deepEqual(await check(), ['it changed a file outside the tap-free list'], 'a new docs note asks');
    await git(['reset', '--quiet', '--hard', base]);
    write('src/office/activity.test.ts', "test.skip('a', () => {});\n");
    assert.deepEqual(await check(), ['it skips or narrows tests']);
    await git(['reset', '--quiet', '--hard', base]);
    write('src/office/blob.test.ts', Buffer.from([0, 1, 2, 0, 255]));
    assert.deepEqual(await check(), ['it changed a file that is not plain text'], 'a binary file');
    await git(['reset', '--quiet', '--hard', base]);
    symlinkSync('../../src/secrets.test.ts', join(root, 'src/office/link.test.ts'));
    assert.deepEqual(await check(), ['it changed a file that is not plain text'], 'a symlink');
    await git(['reset', '--quiet', '--hard', base]);
    await git(['rm', '--quiet', 'src/secrets.test.ts']);
    assert.deepEqual(await check(), ['it changed the password and secret code', 'it deleted or renamed a file']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
