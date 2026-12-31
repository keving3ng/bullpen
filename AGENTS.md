# Bullpen: notes for agents

## No comments

Code, tests, scripts, YAML, CSS, HTML and the Dockerfile carry no comments and no docstrings (BULLPEN-225, the rule of
AGENTCONFIG-47). Rewrite the code until it needs no explanation; a reason or a shortcut goes on the ticket. Only shebang
lines, generated files, vendored files and Markdown are exempt. `npm run lint` fails on any comment
(`bullpen/no-comment`), and inline `eslint-disable` directives have no effect.

## Testing

Tests are `src/**/*.test.ts` and `web/**/*.test.ts` (node:test). `npm test` runs `scripts/check-tests.mjs` first, then
builds and runs the suite. While working, run `npm run test:affected`; run `npm test` once before pushing.

Before a push, run `npm run test:all` on the Mac: it runs `npm test` and `npm run test:linux` side by side and fails if
either does. It takes both `/tmp/claude-heavy-*.lock` locks itself, so do not wrap it in `lockf`.

`scripts/lint-baseline.json` lists the old violations lint still allows, by rule, file and enclosing function. It may
only shrink: `npm run lint` fails when it allows more than the same file on `origin/main` (BULLPEN-774). Without git
history lint prints "allowance not compared: no history"; `npm run test:all` sets
`BULLPEN_REQUIRE_BASELINE_COMPARE=1`, which turns that into a failure. A new rule may arrive with its own entries.

On macOS a few tests (the dependency snapshot, the screenshot reader, the repo doc reader) are skipped because they need
`/proc` or GNU tools that production Linux has. Each skip prints its reason. Mark such a test with
`linuxOnly('<reason>')` from `src/linux-only.ts`; any other skip fails the run, and on Linux every skip does. Run
`npm run test:linux` (the Dockerfile test stages, Linux) for the full result: it runs the suite as a normal user, as the
release does, then the files in `scripts/root-tests.json` again as root, as production runs (BULLPEN-829). A test that
needs root must handle running without it, and `check-tests` fails when a test that asks which user it runs as is not in
that file. Follow these rules when you add or change tests (BULLPEN-68):

- **Test behaviour through public interfaces**, not internals. Assert what a caller or Kevin sees (results, events,
  Workbench calls, messages), not which private helper ran.
- **One test per behaviour or branch.** Before adding a test, search for one that already asserts the same outcome
  on the same path; extend it instead of restating the case.
- **Prefer table-driven cases** (`for (const [input, expected] of cases)`, with the case as the assert message) over
  copy-pasted tests that differ only in input.
- **No tests for trivial code**: getters, constants, one-line wrappers, type shapes, or Node/SQLite/zod behaviour.
- **Every regression test names the bug it guards**: put the ticket id (e.g. `BULLPEN-63:`) in the test name or in
  the assertion message.
- **A new test must fail without the change it covers.** Check it once (revert the change or break the line) before
  you commit.
- **Delete tests with the code they test.** A test for an export used only by tests is dead: remove both.
- **Never cut security tests**: guarded push, denied paths, redaction and secret leaks, protected-project guards,
  token separation, owner and trust gates, untrusted-content fencing. Merge them only if every assertion survives.
- **Watch the suite size in review.** There is no file or line budget (BULLPEN-269). `scripts/check-tests.mjs` still
  fails on duplicate test names in a file. Merge or cut overlapping tests when you add more, as
  `docs/test-budget-pilot.md` describes.

## Code Review Rules

Review the diff against the Testing rules above and the conventions in `eslint.config.mjs`; `npm run lint` and
`npm run knip` must pass. A nested `AGENTS.md` adds rules for its own folder. Mark a finding a **blocker** when the
diff does any of these:

- **Security or contract test removed or weakened**: a test from the "Never cut security tests" list above is deleted,
  skipped, or loses an assertion, or a Workbench or Keg contract test stops checking a field it checked.
- **Test cannot fail**: a new or changed test passes with its change reverted (no assertion on the new behaviour, an
  assertion on a mock it set itself, or a bug fix with no regression test naming its ticket).
- **Secret reachable**: a token, OAuth credential or auth file value can reach a log, a notice, an error message, a
  Workbench or Keg payload, or a coordinator's or reviewer's env or shell, without going through the redactor or the
  token separation in `docs/OPERATIONS.md` ("Secrets", "Coordinator isolation").
- **Git guard bypassed**: token-bearing git runs in a directory a coordinator can write, drops the hardened env, or
  pushes or merges to main outside `src/coordinator/guarded-push.ts` and the release job.
- **Release path changed without a ticket**: an edit to `src/release/`, `src/selfdeploy/`, the `self-deploy` script,
  the Dockerfile test stage, or the high-risk list whose commits name no ticket that asks for it.
- **Gate loosened**: an owner, trust, approval, hold, pause or protected-project check is removed or made to pass by
  default, or untrusted content (tickets, messages, web pages) reaches a prompt without its fence.
- **Swallowed error**: a catch that drops the error or its cause, or a floating promise.

Not blockers (mark minor): naming, test overlap that `scripts/check-tests.mjs` accepts, and docs
that lag the code, unless the stale text is in `docs/OPERATIONS.md` and tells an operator to do the wrong thing.
Every finding gives the file and line and a command that reproduces it. A finding without one is unverified, and it
still blocks when it is critical, or important and about security, data loss or a safety check, as the reviewer's blocking
rule in `src/selfdeploy/reviewer.ts` says.
