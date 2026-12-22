# Test budget pilot (BULLPEN-269)

The hard test budgets in `scripts/test-budget.json` are being retired in two steps. This note records the first step, the
measurements behind it and how reviewers enforce the policy in the meantime.

## Before

Measured on `main` at `ef7035b`, with `node scripts/check-tests.mjs`:

- 170 test files, 33,866 lines, 1,845 named tests.
- Budget: 170 files, 33,866 lines. Any new test file or line over that needed a budget raise.

## Transition cap (this change)

Per the ticket, the caps are the measured baseline plus 10%, rounded up:

- Files: 170 × 1.1 = 187 → **187**.
- Lines: 33,866 × 1.1 = 37,252.6 → **37,253**.

This gives headroom for real new tests during the pilot. It is not a quota: nothing requires a test to be added, and
the duplicate-name check still runs on every file.

## Review evidence still owed before the gates are removed

- Examples of a redundant case rejected or merged, and of a valuable case kept. Not collected yet.
- Runtime of the suite and flake reruns. Not measured in this change.
- Security assertions preserved: the change removes no tests.

## Removal

The total file and line gates come out only after the review evidence above is in. At that point only the duplicate-name
check stays. Until then, reviewers enforce the policy by asking: does each new test guard a distinct observable behaviour,
and does a test that duplicates an existing one get merged instead?
