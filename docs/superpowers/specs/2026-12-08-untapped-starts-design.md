# Starting small safe changes without a tap (BULLPEN-91): design

Status: draft, FAILED security review on 2026-12-08. Nothing is built; do not build from the text below as written.
It does not go live until Kevin approves an allowlist.

## What changes
Protected projects (bullpen, workbench, kegclaude) may start a ticket without Kevin's tap. Ticket starts only:
release approvals do not change.

## Rule: decide from the diff, in code
Whether a change is safe is not knowable before the run, so an untapped start runs confined and Bullpen decides
afterwards from the files that changed:

1. The run uses the guarded coordinator user (no GitHub push credential, no Keg token, no deploy). It cannot ship.
2. When it ends, Bullpen (not the agent) lists changed paths against the base commit, including renames, deletions,
   mode changes, symlinks and submodules.
3. Every path on the allowlist and the diff at most 200 changed lines in 10 files: Bullpen pushes.
   Anything else: nothing is pushed, the commit is kept, and Kevin is asked. His tap pushes that exact commit.
4. Symlinks, submodules, mode changes, deleted files and new top-level paths are never allowed.

This reuses the denied-paths guarded push (BULLPEN-62), inverted to an allowlist. That path is not used for
Keg-deployed projects today because they deploy during the run; an untapped run never deploys.

## Still required
Authenticated trusted creator, holds, usage limits, the 3-per-day autonomous cap. Workbench stays excluded from
heartbeat auto-start. Kevin's `/taps on` restores tap-for-every-start; the setting is stored in Bullpen's database,
is changed only by his typed command, and defaults to taps on.

## Batch
Tickets that need a tap are asked in one message, one Approve per ticket (existing keg-stamper starts).

## Proposed allowlist
- Bullpen: `docs/code-size.md`, `docs/reading-list-trial.md`, `docs/superpowers/specs/assets/**/*.html`.
- Workbench: `docs/proposals/**/*.md`, `docs/NAS-HANDOFF.md`.
- kegclaude: nothing (its Markdown is live agent instructions).

Never: approvals, dispatch authority, auth, secrets, vault, deploy and release code, CI, dependencies, this
allowlist, agent instructions (CLAUDE.md, AGENTS.md, persona, prompts, config/agent-instructions.md).

## Why tests and code fixes are left out
Kevin was told "copy, tests, docs and small fixes". A path list cannot make the middle two safe today:
- A test file is code. The next release runs it inside a run that holds the Keg token, so an untapped test change
  could act with that authority. A "test-only" edit can also delete a security test.
- Source files that hold copy also hold behaviour, and a Bullpen change that is small and unprotected releases
  without a tap, so an untapped start would be an untapped change to production end to end.
Adding tests needs release-time tests to run with no secrets first. That is separate work.

## Open question for Kevin
Is the docs-only list worth building, or should this wait until tests can run without secrets?

## Security review (2026-12-08): fail as written
Wrong above: an untapped run would still get a Keg token and reviewer credential; guarded push does not apply to Keg
or docs projects and is chosen per project, not per run; kegclaude runs push main themselves.

Needed before any build:
1. A per-run untapped mode that fails closed: no Keg or GitHub credential, fresh clone, no writable memory, own TMPDIR.
2. Bullpen builds one commit itself from the checked tree, secret-scans it and pushes only that.
3. A deny list in code that beats the allowlist (instruction files, dot folders, any `*memory*` name).
4. Regular UTF-8 text files only, a byte cap as well as line and file caps, no deletions or mode changes.
5. A held commit is pushed from Bullpen's own bundle by SHA; the ask is built from Bullpen's facts.
6. kegclaude keeps the tap entirely.

The allowlist shrinks to new files under Workbench `docs/proposals/` plus Bullpen's `docs/code-size.md` and
`docs/reading-list-trial.md` (HTML assets and NAS-HANDOFF dropped). Accepted risk if built: the run still has network
access and the Claude token.

Recommendation: do not build it now. The gain is a few notes files for a large sandbox change.
