# Factory 2: small safe changes start without a tap (BULLPEN-91)

Status: directive #32 (2026-12-09) reads: "Kevin approved the tap-free start list for small Bullpen changes: only
tickets he created, limited to adding tests, editing office-scene and blog-draft tests, and editing plain notes in the
docs folder. No deleting, renaming or skipping tests; at most 10 files and 400 lines. Build it as designed." Where it is
narrower than the first draft, the list below follows the directive: docs notes may be edited, not added, and new
tests do not include new fixtures.

**This ticket is not finished.** Only build steps 1 and 2 are built; no ticket starts without a tap yet, nothing is
batched, and the check is not yet wired into a push. Steps 3 to 6 stay open, and Kevin confirms the live list before
`/factory on` can do anything. Build steps 1 and 2 are built: the
allowlist and its check (`src/factory/allowlist.ts`) and the `/factory` switch (`src/factory/switch.ts`), off. Until
checked mode is built, `/factory on` changes nothing and says so, so turning it on stays a fresh decision by Kevin
(step 6, after he has confirmed the live allowlist). Steps 3 to 5 (the checked-mode start, Bullpen's own push and
release, the batch) come next, after Keg needs 1 and 2. Until then every protected ticket still asks.

Kevin approved the idea on 2026-12-07 (DOC-5727E631A731): "Small, safe changes start without you, and the rest come in
one batch. Anything touching security, passwords, deploys, approvals or agent instructions still asks."

## What changes, and what does not

| | Today (BULLPEN-74) | With Factory 2 on |
|---|---|---|
| Start of a protected ticket (bullpen, workbench, kegclaude) | one keg-stamper tap per ticket, one ticket asked at a time per project | a Bullpen ticket Kevin created starts without a tap, in **checked mode** (below); Workbench and kegclaude still ask |
| What a checked-mode run may push | n/a | only files on the project's allowlist, within the size cap. Bullpen checks the commits and pushes them itself |
| A checked-mode run that changed anything else | n/a | nothing is pushed. The commit is kept on a local branch, and the ticket joins the next batch for Kevin |
| Tickets that still need a tap | one message per ticket | **one batched message** with an Approve button per ticket |
| Release approvals (Keg) | protected Bullpen releases and every Keg control-plane release need Kevin | **unchanged** |
| Trusted, authenticated creator; human-only labels; holds; dispatch cap; usage limits | apply | **unchanged, still apply** |

The decision is made from the commits the run actually produced, never from the ticket's labels, title or the agent's
claim. When Bullpen starts a ticket it does not yet know what the run will change, so the start itself carries no
approval. Instead, the run gets no push or deploy authority at all, and Bullpen pushes and releases only allowlisted
changes itself.

## The allowlist, in plain words (for Kevin to approve)

**Bullpen** may do only this without a tap:

1. **Add new tests.** A new `*.test.ts` file in `src/` or `web/` (no new fixtures: directive #32 names only tests).
2. **Edit the tests of the office scene and the blog drafts**, nothing else: `src/office/activity.test.ts`,
   `src/office/snapshot-build.test.ts`, `src/office/snapshot-schema.test.ts`, `src/blog/check.test.ts`,
   `src/blog/draft.test.ts`, `web/office/state.test.ts`, `web/office/summary.test.ts`.
3. **Edit plain notes in `docs/`** (existing ones only; a new note asks, per directive #32): Markdown directly in `docs/` (today `docs/code-size.md` and
   `docs/reading-list-trial.md`), but **not** `docs/OPERATIONS.md` (the runbook for vault, secrets and deploys).

And under these rules, whatever the file:

- no file is deleted or renamed;
- no added test line skips or narrows tests: any added line outside docs notes with the word `skip`, `only` or `todo`
  asks, and `npm test` fails when any test is skipped or todo;
- every file is a plain text file before and after (git mode `100644`): no symlinks, submodules, executables or binaries;
- at most 10 files and 400 changed lines (added plus removed, from git's own count). A bigger change asks.

**Everything else asks.** That includes every line of Bullpen's own code, existing tests of anything else (which are
mostly security tests), the web page, `README.md` (triage reads it) and the design notes and plans under
`docs/superpowers/` (later agents follow them). In Bullpen almost every source file decides something about approvals,
secrets, dispatch or deploys, so "small fixes" to its code still ask in this first version. Kevin can widen the list later,
one named folder at a time, with the same review.

**Workbench: nothing without a tap, for now.** It is Bullpen's authorization source, this run could not read its tree,
and nobody has checked whether its CI runs tests with secrets. A later ticket can propose a Workbench list after that check.

**kegclaude: nothing without a tap.** Its Markdown is live agent instructions, so docs there still ask.

**Never on any allowlist**, even if a later widening names the folder (the never list always wins):

| Group | Bullpen paths (each with its tests) |
|---|---|
| Approvals and starts | `src/ticket-starts.ts`, `src/store/ticket-starts.ts`, `src/job-approval.ts`, `src/triage/**`, `src/prototypes/approval.ts`, `src/owner-commands.ts`, `src/owner-router.ts`, `src/hold-command.ts`, `src/holds.ts`, `src/store/holds.ts`, `src/scheduler/heartbeat*` |
| Dispatch authority | `src/dispatch-authority*`, `src/directives.ts`, `src/scheduler/auto-dispatch*`, `src/leon/**`, `src/usage/**` |
| Security and auth | `src/creator-auth.ts`, `src/isolation.ts`, `src/untrusted.ts`, `src/web/**`, `src/telegram.ts`, `src/messaging/**`, `src/store/redact.ts`, `src/clients/workbench*`, `web/escape.ts`, `web/no-inner-html.test.ts`, `web/panels/chat*` |
| Secrets and vault | `src/secrets.ts`, `src/secret-shape.ts`, `src/workbench-token.ts`, `src/keg-token-presence.ts`, `src/rotation/**`, `src/prototypes/**` |
| Deploy and release | `src/selfdeploy/**`, `src/coordinator/**`, `src/clients/keg*`, `src/clients/github*`, `src/scheduler/push-health*`, `src/blog/publish*`, `src/office/snapshot-push*`, `keg.json`, `Dockerfile`, `.dockerignore` |
| CI, build and test rules | `scripts/**`, `.github/**`, `tsconfig*.json`, `web/tsconfig*.json`, `scripts/test-budget.json` |
| Dependencies | `package.json`, `package-lock.json`, any lockfile |
| The allowlist itself | the Factory allowlist file, its check and the `/factory` switch |
| Agent instructions | any file named like `CLAUDE*`, `AGENTS*`, `GEMINI*`, `CONVENTIONS*` (any case, any folder, the docs-guard pattern), `.claude/**`, `README.md`, `docs/superpowers/**`, `docs/OPERATIONS.md`, `src/memory/**`, `src/audit/**`, `config/**` |
| Anything git treats specially | dot files and dot folders (`.gitattributes`, `.gitignore`, `.gitmodules`), symlinks, submodules, executable and binary files |
| Entry points | `src/main.ts`, `src/app.ts`, `src/config.ts` |

## How it works

### 1. The switch

- `/factory on`, `/factory off` and `/factory` (status), typed by Kevin in Bullpen's Telegram chat, handled by the
  owner-command router (exact text, Kevin's chat only; Leon's text and buttons never reach it).
- Stored in Bullpen's database. Default **off**. When the switch cannot be read, it counts as off.
- Read again at every step that acts: the start, Bullpen's push, and the release request. After `/factory off` a
  checked-mode run still going is stopped unpushed and joins the batch.

### 2. The start

For a Ready Bullpen ticket with every existing gate passed (trusted and authenticated creator, not human-only, not held,
under the dispatch cap, usage pacer allows it), **created by Kevin himself** (`human` or `claude-mac`; not
`bullpen-audit`, which reads outside text, and not the extra creators from `BULLPEN_SELF_TRUSTED_CREATORS`):

- Factory on: start now in checked mode. No keg-stamper request is made.
- Otherwise: ask Kevin, as today, but through the batch (section 4).

A ticket Kevin approved by tap runs in normal mode, as today. Workbench and kegclaude always ask.

### 3. Checked mode

The run holds no authority. Bullpen decides from its commits:

1. The coordinator runs as the dedicated guarded Unix user (BULLPEN-62) with **no GitHub push credential, no Keg
   credential and no reviewer credential**. It can only commit. It is told not to run `npm run self-deploy`.
2. After a done run, Bullpen stops every process of the guarded user, bundles the run's HEAD, fetches main itself into a
   fresh repository it owns, and lists every path touched by every commit (`git log --raw -z --no-renames -m`) and by
   the net diff, with old and new modes and the line counts.
3. The run passes only when every path is on the allowlist, none is on the never list, and the rules above (no
   deletion or rename, plain files only, no skipped tests, size cap) hold. The switch must still be on.
4. Pass: Bullpen pushes exactly the checked commit to main. The release then goes to Keg (section 3a).
5. Fail: nothing is pushed. The checked bundle is kept where no coordinator can write it, as evidence, and the ticket
   joins the next batch with the reason in plain words ("it changed the deploy code"). Kevin's Approve starts the
   ticket **again from main** in normal mode. The refused commit is never reused, so Kevin never approves a diff he
   has not seen.

### 3a. The release of a checked commit

Today the coordinator runs `npm run self-deploy`, which runs the repo's tests and the reviewer while it holds the Keg
self-deploy credential. In checked mode no code from the run may ever run next to a credential, so:

- Bullpen itself (its deployed code, not the repo's) asks Keg to deploy the checked commit, bound to its sha.
- The reviewer runs from Bullpen's deployed code on the diff text only, as Bullpen's own process, never from the run's
  checkout.
- The tests run in Keg's build (the Dockerfile `test` stage), which holds no Bullpen credential.
- Keg classifies and approves the release exactly as today: a protected release still waits for Kevin, freeze and
  rollback still apply.

### 4. The batch

- Each heartbeat, Bullpen collects every protected Ready ticket that needs a tap (and every checked run that was
  stopped), and asks Keg once for all of them.
- Keg sends Kevin one keg-stamper message: one line per ticket, its id and title in plain words (newlines and control
  characters removed: titles are untrusted), and an Approve button per ticket, labelled with its id (plus Deny). Each
  button approves one ticket's exact text (the BULLPEN-74 fingerprint).
- At most one batch message waiting at a time. Tickets that come Ready while one is waiting go into the next one.
- Approvals still come only from keg-stamper, which Bullpen cannot forge. Leon's buttons never count.

### 5. What stays exactly as it is

- Keg's release approvals, freeze and rollback; Keg's checks when it mints a coordinator's credential.
- Creator trust and authentication, human-only labels, holds, the dispatch cap, the usage pacer.
- Leon still cannot edit protected tickets, and triage still writes no text into them.

## Needs from Keg (separate tickets, Keg's side)

1. **Batch start requests.** Today Keg keeps one open request per project and refuses a second (`start_pending`). The
   batch needs one request that covers several tickets, with an answer per ticket, shown as one keg-stamper message.
2. **Self-deploy of a checked commit from Bullpen itself**, without a coordinator credential, bound to the sha Bullpen
   pushed, classified like any other self-deploy.
3. **The allowlist is a protected path.** Keg's list of protected Bullpen paths should include the Factory allowlist
   and its check, so a change to them is never a routine release.

## Independent security review (2026-12-09)

A separate reviewer read the first draft against the code. What it found, and what this draft does about it:

| Finding | Change |
|---|---|
| The follow-up self-deploy would run the run's own tests while holding the Keg and reviewer credentials | Section 3a: no repo code next to a credential; Bullpen asks Keg; tests run in Keg's build |
| Checked-mode coordinators would still get a Keg credential | Section 3: no Keg, GitHub or reviewer credential; the Keg minting rule is unchanged |
| The release step's source could be swapped after the check | Bullpen's deployed code does the release; guarded-user processes are stopped first |
| Security tests could be weakened or deleted without a tap | Only new tests, plus a named list of edits; no deletion, rename or skip |
| The never list missed `src/web/**`, `src/leon/**`, `src/messaging/**`, `src/config.ts` and more | Never list widened; Bullpen code is off the allowlist entirely |
| The dashboard group could leak Kevin's chat or fake the page | Group struck |
| `README.md` and `docs/superpowers/**` are agent input | Both on the never list; instruction files matched by the docs-guard pattern |
| Approving a stopped run could ship the refused commit | Approve reruns from main; the refused commit is evidence only |
| The trusted-creator set includes the audit and environment extras; Leon could start Workbench | Only `human` and `claude-mac`; Workbench always asks |
| Switch checked only at start; deletions of special files; untrusted titles in the batch | Rechecked at push and release; old mode must be plain too; titles cleaned |

One note stays open: test files compile into the shipped `dist/` today (`tsconfig.json` includes `src`). They are never
imported at runtime, but the build could leave them out.

## Risks that remain

- **Test code runs.** A new test file is code. It runs in the coordinator (no credentials in checked mode) and in Keg's
  build test stage. Kevin's tap today does not review code either, so this is no worse, provided Keg's build holds no
  secrets (Keg's side to confirm).
- **The test budget.** A new test must also fit `scripts/test-budget.json`, which is on the never list. A tap-free
  test change that needs more room fails its build and asks Kevin; keeping some headroom is a normal, tapped change.
- **Bullpen is compromised.** Then the switch and the check are too. Keg's release approvals for protected Bullpen
  releases are the backstop, and they do not change.

## Build plan (after Kevin's approval)

1. Allowlist and never list as data in one file, matched with the denied-path globs (`denied-paths.ts`). Tests for
   each never-list group (a change there is stopped before push) and for the deletion, mode, skip and size rules.
2. `/factory on|off` owner command and its stored state, default off.
3. Checked-mode start in auto-dispatch and Leon's dispatch tool.
4. Checked-mode push (guarded push with the allowlist, credential-free coordinator; it pushes one squashed commit of
   the checked net diff, since the skip check reads the net diff and must not let an intermediate commit reach main) and the release of a checked
   commit by Bullpen itself (after Keg need 2).
5. Batched asks (after Keg need 1).
6. Kevin approves the live allowlist, then sends `/factory on`.

## Acceptance (from the ticket)

- Kevin has seen and approved the exact allowlist (this document).
- A safe test change in a protected project starts without a tap.
- A change that touches a file outside the allowlist is stopped before push, whatever its ticket says, with tests for
  each never-allowed group.
- Other starts arrive as one batch.
- `/factory off` works.
- Release approvals are unchanged.
