# Bullpen: notes for agents

## Testing

Tests are `src/**/*.test.ts` and `web/**/*.test.ts` (node:test). `npm test` runs `scripts/check-tests.mjs` first, then
builds and runs the suite.

On macOS some suites (the dependency snapshot, the screenshot reader) need GNU flags that production Linux has, so
`npm test` cannot be green there. Run `npm run test:linux` (the Dockerfile test stage, Linux) for the true result. Follow these rules when you add or change tests (BULLPEN-68):

- **Test behaviour through public interfaces**, not internals. Assert what a caller or Kevin sees (results, events,
  Workbench calls, messages), not which private helper ran.
- **One test per behaviour or branch.** Before adding a test, search for one that already asserts the same outcome
  on the same path; extend it instead of restating the case.
- **Prefer table-driven cases** (`for (const [input, expected] of cases)`, with the case as the assert message) over
  copy-pasted tests that differ only in input.
- **No tests for trivial code**: getters, constants, one-line wrappers, type shapes, or Node/SQLite/zod behaviour.
- **Every regression test names the bug it guards**: put the ticket id (e.g. `BULLPEN-63:`) in the test name or in
  a comment on the assertion.
- **A new test must fail without the change it covers.** Check it once (revert the change or break the line) before
  you commit.
- **Delete tests with the code they test.** A test for an export used only by tests is dead: remove both.
- **Never cut security tests**: guarded push, denied paths, redaction and secret leaks, protected-project guards,
  token separation, owner and trust gates, untrusted-content fencing. Merge them only if every assertion survives.
- **Watch the suite size.** `scripts/check-tests.mjs` fails on duplicate test names in a file and when the suite
  passes the file or line budget in `scripts/test-budget.json`. If you need more room, raise the budget in the same
  commit and say why in the commit message; first look for tests to merge or cut.
