import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedOtherRefs, docsGapNote, namedPaths, nonDocChanges, parseRawDiff, docsOtherRefsReason, docsUncheckedReason, docsViolationReason, isDocPath, MAX_NAMED_PATHS, parseLsRemote } from './docs-guard.js';

test('isDocPath: documentation extensions anywhere, images only under docs/', () => {
  for (const path of ['README.md', 'notes/work-queue.md', 'research/HDMI.MD', 'a/b/c.mdx', 'guide.rst', 'x.adoc', 'notes.txt', 'docs/diagram.png', 'docs/notes-on-claude.md']) {
    assert.equal(isDocPath(path), true, path);
  }
  for (const path of ['src/tv.py', 'package.json', 'Makefile', '.md', 'scripts/render_docs.py', 'notes/data.json', 'mydocs/a.png', 'README.md.sh', 'img.png', 'docs/conf.py', 'docs/a/b.json', 'docs/a/b.SVG', 'docs/x.svg', '']) {
    assert.equal(isDocPath(path), false, path);
  }
});

test('isDocPath: agent instructions, dot directories and build-input .txt files are never documentation', () => {
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'notes/claude.md', 'docs/AGENTS.md', 'CLAUDE.local.md', 'agents.override.md', 'GEMINI.md', 'docs/copilot-instructions.md', 'claude.txt', 'CURSOR.md', 'WARP.md', 'CONVENTIONS.md', 'CLAUDE.rst', 'AGENTS.adoc', 'docs/gemini.mdx', '.claude/skills/x/SKILL.md', 'a/.claude/b.md', '.github/ISSUE_TEMPLATE/bug.md', '.vscode/notes.txt', 'requirements.txt', 'requirements-dev.txt', 'backend/constraints.txt', 'dev-requirements.txt', 'requirements/base.txt', 'Requirements/notes.md', 'CMakeLists.txt']) {
    assert.equal(isDocPath(path), false, path);
  }
  assert.equal(isDocPath('.notes.md'), true, 'a dot file is judged by its extension; only dot directories are excluded');
  assert.equal(isDocPath('notes/agenda.md'), true);
  assert.equal(isDocPath('notes/requirements.md'), true, 'only .txt requirement files are build inputs');
});

test('parseLsRemote and changedOtherRefs: created, moved and deleted refs other than main, sorted', () => {
  const before = parseLsRemote('aaa\trefs/heads/main\nbbb\trefs/heads/old\nccc\trefs/tags/v1\n\n');
  assert.equal(before.get('refs/heads/main'), 'aaa');
  const after = parseLsRemote('ddd\trefs/heads/main\nccc\trefs/tags/v1\neee\trefs/heads/new\n');
  assert.deepEqual(changedOtherRefs(before, after, 'refs/heads/main'), ['refs/heads/new', 'refs/heads/old']);
  assert.deepEqual(changedOtherRefs(before, before, 'refs/heads/main'), []);
});

test('reasons name at most MAX_NAMED_PATHS items and count the rest', () => {
  const paths = Array.from({ length: MAX_NAMED_PATHS + 3 }, (_, index) => `src/f${index}.py`);
  const reason = docsViolationReason(paths);
  assert.match(reason, /^docs project: main changed paths that are not documentation during the run \(src\/f0\.py, /);
  assert.match(reason, / and 3 more\)/);
  assert.doesNotMatch(reason, new RegExp(`src/f${MAX_NAMED_PATHS}\\.py`));
  assert.equal(docsViolationReason(['a.py']).includes('more'), false);
  assert.match(docsOtherRefsReason(['refs/heads/x']), /refs other than main changed during the run \(refs\/heads\/x\)/);
  assert.match(docsUncheckedReason('git fetch failed'), /could not check that only documentation changed on main: git fetch failed/);
});

test('parseRawDiff and nonDocChanges: non-doc paths, and doc paths that are not plain files', () => {
  const sha = '0'.repeat(40);
  const raw = [
    `:100644 100644 ${sha} ${sha} M\0README.md\0`,
    `:000000 100644 ${sha} ${sha} A\0notes/new file é.md\0`,
    `:100644 000000 ${sha} ${sha} D\0old.md\0`,
    `:000000 120000 ${sha} ${sha} A\0link.md\0`,
    `:100644 100755 ${sha} ${sha} M\0run.md\0`,
    `:000000 160000 ${sha} ${sha} A\0vendor.md\0`,
    `:100644 100644 ${sha} ${sha} M\0src/a.py\0`,
  ].join('');
  const changes = parseRawDiff(raw);
  assert.equal(changes.length, 7);
  assert.deepEqual(changes[1], { path: 'notes/new file é.md', oldMode: '000000', newMode: '100644' });
  assert.deepEqual(nonDocChanges(changes), ['link.md (mode 120000)', 'run.md (mode 100755)', 'vendor.md (mode 160000)', 'src/a.py']);
  assert.deepEqual(parseRawDiff(''), []);
  // BULLPEN-175: a code-run grant covers its named files and directories (an executable too), never a symlink, instruction file or hidden path.
  const granted = parseRawDiff(raw + [`:000000 100755 ${sha} ${sha} A\0src/b.sh\0`, `:000000 120000 ${sha} ${sha} A\0src/c\0`, `:000000 100644 ${sha} ${sha} A\0src/CLAUDE.md\0`, `:000000 100644 ${sha} ${sha} A\0src/.claude/settings.json\0`, `:000000 100644 ${sha} ${sha} A\0srcx/d.py\0`].join(''));
  assert.deepEqual(nonDocChanges(granted, ['src/', 'run.md']), ['link.md (mode 120000)', 'vendor.md (mode 160000)', 'src/c', 'src/CLAUDE.md', 'src/.claude/settings.json', 'srcx/d.py']);
});

test('BULLPEN-175: namedPaths takes repo-relative paths from backticks or plain path tokens, never URLs, prose or escapes', () => {
  const cases: Array<[string, string[]]> = [
    ['Replace `hooks/guard.sh` with hooks/guard.py, tested in tests/.', ['hooks/guard.sh', 'hooks/guard.py', 'tests/']],
    ['Edit `.claude/hooks/check.py`, .github/workflows/ci.yml, `hooks/.husky/pre-commit` and `guard.py`', ['guard.py']],
    ['See https://x.test/a.py, and/or /etc/passwd, ../up/x.py, `../x`, `a/./b`, e.g. kgeng.dev', []],
  ];
  for (const [text, expected] of cases) assert.deepEqual(namedPaths(text), expected, text);
});

test('parseRawDiff reads git log --raw -z --format= output, skipping the separators between commits', () => {
  const one = `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0README.md\0`;
  const two = `:000000 120000 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0docs/link.md\0`;
  assert.deepEqual(parseRawDiff(`\n${one}\0\n${two}`), [
    { path: 'README.md', oldMode: '100644', newMode: '100644' },
    { path: 'docs/link.md', oldMode: '000000', newMode: '120000' },
  ]);
});

test('docsGapNote names paths and refs, or the error', () => {
  assert.match(docsGapNote(['src/a.py'], ['refs/heads/x']), /main changed src\/a\.py and refs changed \(refs\/heads\/x\); Kevin should review it$/);
  assert.match(docsGapNote([], [], 'git log failed'), /could not check what changed on the repo: git log failed/);
});

test('changedOtherRefs ignores HEAD (it follows main) and GitHub pull request refs', () => {
  const before = parseLsRemote('aaa\tHEAD\naaa\trefs/heads/main\nppp\trefs/pull/3/head\n');
  const after = parseLsRemote('bbb\tHEAD\nbbb\trefs/heads/main\nqqq\trefs/pull/3/head\nnew\trefs/pull/4/merge\nzzz\trefs/heads/x\n');
  assert.deepEqual(changedOtherRefs(before, after, 'refs/heads/main'), ['refs/heads/x']);
});
