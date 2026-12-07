# Code size (BULLPEN-67)

Kevin asked on 2026-12-06 to "reduce code by half without breaking functionality". This file records what was measured,
what was removed and why the 50% target is not reachable without removing features or the tests that cover them.

## How it is measured

`scc --no-cocomo` (v3.5.0) over the files git tracks in the whole repo. Not counted: `package-lock.json` (scc skips
lockfiles), `dist/` (build output) and `node_modules/` (vendored dependencies), both gitignored. Nothing else in the
repo is generated or vendored.

| | Code lines | TypeScript | Markdown |
|---|---|---|---|
| Before (c326acc, 2026-12-07) | 48,950 | 44,704 | 3,454 |
| After BULLPEN-67 (whole repo, this file included) | 48,927 | 44,643 | 3,492 |

The ticket description gives a baseline of 9,001 and a target of 4,500. Neither matches this repo: commits from 2026-12-06 measure
40,137 to 42,427 code lines, and the production code alone (everything outside `*.test.ts` and `testing/`) is about
22,000 code lines, so 4,500 is below what the running features need.

## Why this is the floor

- **No dead files or dependencies.** knip 5 with the real entry points (`src/main.ts`, `src/selfdeploy/cli.ts`,
  `web/app.ts`, the operator CLIs `src/blog/publish-check-cli.ts` and `src/usage/probe-check.ts`, `scripts/*.mjs`)
  reports no unused file or dependency. Its "unused export" list is constants and types that are used inside their own
  file. Only two symbols had no caller at all, and both are removed (below).
- **Little duplication.** jscpd 4 (8+ line clones) finds 0.25% duplicated lines in production code and 0.13% in tests.
  The copies that were byte-identical are merged (below).
- **Tests stay.** About half the TypeScript is tests. Every test covers behaviour that still exists, and the
  BULLPEN-68 audit already cut the ones that added nothing; AGENTS.md forbids cutting the rest.
- **Not done: rewrites.** This is the floor for dead and duplicated code only. Larger cuts would mean rewriting
  modules such as `src/coordinator/supervisor.ts` (2,000 code lines) to be shorter while behaving the same. No such
  rewrite was attempted here: the guarded push, denied paths, redaction, protected projects, token separation and the
  self-deploy reviewer live in those modules, and halving them is many reviewed slices of work. Whether that is
  wanted, and at what target, is Kevin's call.

## What was removed, with evidence

| Removed | Evidence it was unused |
|---|---|
| `collectSnapshot` in `src/scheduler/heartbeat.ts` | `grep -rnw collectSnapshot src web scripts` found only the definition: no caller, no test. |
| `noTypingIndicator` in `src/messaging/typing-indicator.ts` | `grep -rnw noTypingIndicator src web scripts` found only the definition: no caller, no test. |
| 17 file-local `messageOf`/`errorMessage` copies | Same body everywhere; now `errorMessage` in `src/errors.ts`. The fencing `messageOf` in `src/leon/tool-kit.ts` is different and kept. |
| 10 file-local `isRecord` copies | Same body everywhere (rejects arrays); now `isRecord` in `src/errors.ts`. `src/secrets.ts` keeps its own, which accepts arrays. |
| `textResult`/`errorResult` copies in `src/audit/agent.ts` and `src/blog/draft.ts` | Same body in both; now in `src/tool-results.ts`. `src/leon/tool-kit.ts` is left unchanged. |
| 3 hand-rolled `sleep` helpers (`src/telegram.ts`, `src/coordinator/finalize.ts`, `src/selfdeploy/run.ts`) | Replaced with `setTimeout` from `node:timers/promises`, which does the same thing. |

All 1,528 tests pass; `tsc` builds the server, the web UI and the web tests with no errors (the repo has no separate
lint step).
