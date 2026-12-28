# Supervisor: responsibilities and pre-refactor baseline (BULLPEN-271, I-M4)

Kevin approved splitting the supervisor into modules a step at a time. This document is step zero: it records where
things stand before any runtime code moves. It maps what `src/coordinator/supervisor.ts` does today, who calls it, which
tests pin each part and which trust boundaries each part crosses. It also proposes phases. **No runtime code changed.**

Measured on 2026-12-22. "Unknown" means the number cannot be read from this repository; each one says where it lives.

## 1. Baseline

| Item | Value |
| --- | --- |
| Baseline commit | `c9d867909376c2db5cd6a385178587df54539e9c` (origin/main, 2026-12-22 23:22 UTC, BULLPEN-267) |
| `src/coordinator/supervisor.ts` | 4,204 lines; one class `Supervisor` with 224 methods, 23 of them public |
| `src/coordinator/supervisor.test.ts` | 4,652 lines, 232 top-level tests |
| Rest of `src/coordinator/` | 11,017 lines in 67 files (tests included), already split out (worktree, stream, finalize, guarded-push, live-check, awaiting-deploy, pr-watch, resource-guard, dep-cache, ...) |
| Imports | 83 modules: 34 in `src/coordinator/`, 5 `node:`, 44 elsewhere (`usage/`, `store/`, `clients/`, `release/`, `selfdeploy/`, `triage/`, `scheduler/`, `prototypes/`, `messaging/`, `audit/`, `memory/`, plus root modules) |
| `SupervisorDeps` | 47 injected fields (db, redactor, config, workbench, getSecret, git, spawnClaude, now, pacer, kegMinter, kegSelfDeploys, githubPulls, liveCheck, guardedPush, ...) |
| DOC-D697106CFBDC | **Unknown.** It is a Workbench document. Runs cannot read Workbench, and no copy is in the repo or in run memory. Check the phases in section 5 against it before phase 1 starts. |

## 2. The 100-commit sample

Reproduce it from the repo root. The output is one row per commit: short sha, date, touches supervisor.ts (0/1),
touches supervisor.test.ts (0/1), files changed, module count, modules, subject. A "module" is `src/<dir>`,
`src/(root)`, `web`, `docs`, `scripts`, `test`, `config` or `(repo root)`.

```sh
B=c9d867909376c2db5cd6a385178587df54539e9c
git log --no-merges -n 100 --format='@%H|%cI|%s' --name-only "$B" | awk -F'|' '
function mod(f,  p,k) { k=split(f,p,"/");
  if (p[1]=="src") return (k==2 ? "src/(root)" : "src/" p[2]);
  if (p[1]=="web" || p[1]=="docs" || p[1]=="scripts" || p[1]=="test" || p[1]=="config") return p[1];
  return "(repo root)" }
function emit(  k,c,l) { c=0; l=""; for (k in mods) { c++; l=l k "," } printf "%s\t%s\t%d\t%d\t%d\t%d\t%s\t%s\n", substr(h,1,9), d, sup, supt, n, c, l, s }
/^@/ { if (h!="") emit(); h=substr($1,2); d=$2; s=$3; n=0; split("",mods); sup=0; supt=0; next }
NF==0 { next }
{ n++; if ($0=="src/coordinator/supervisor.ts") sup=1; if ($0=="src/coordinator/supervisor.test.ts") supt=1; mods[mod($0)]=1 }
END { emit() }' > rows.tsv
```

The sample covers `70a16bfbf` (2026-12-22 04:46 UTC) to `c9d867909` (2026-12-22 23:22 UTC). That is one day of very
active work, so the numbers below are a snapshot. The longer-history rows give context.

### Supervisor touch share

| Measure | Sample (100 commits) |
| --- | --- |
| Commits touching `supervisor.ts` | **9 (9%)** |
| Commits touching `supervisor.test.ts` | 12 (12%) |
| Commits touching either file | 15 (15%) |
| Lines changed in `supervisor.ts` | +162 / -30, out of +5,205 / -1,095 across all files (about 3% of added lines) |
| Supervisor commits | `7a6f21749` 289, `4642448d2` `d48bdad1b` `f410cc6b7` `b033a0b52` `95a7ea4b8` 326, `b95a14f65` 326 revert, `b0821cf81` 307, `3f3fe9584` 263 |

Longer history: each window is 100 consecutive non-merge commits before the baseline. The count is commits touching
`supervisor.ts`.

| Window | Dates | supervisor.ts |
| --- | --- | --- |
| 0-99 (the sample) | 12-22 | 9 |
| 100-199 | 12-17 .. 12-21 | 24 |
| 200-299 | 12-10 .. 12-18 | 40 |
| 300-399 | 12-07 .. 12-10 | 24 |
| 400-499 | 12-03 .. 12-07 | 35 |
| 500-599 | 12-01 .. 12-03 | 26 |
| All history | 2026-11-29 .. 12-22 | 167 of 645 (26%) |

### Edits across modules

- 45 of 100 commits touch more than one module. 28 touch more than one `src/` module (docs, scripts and repo-root
  files left out).
- Every one of the 9 commits that touch `supervisor.ts` also touches at least one other module. The modules they
  touch with it: `src/coordinator` 9, `src/scheduler` 5, `src/store` 5, `scripts` 5, `src/triage` 4, `docs` 2,
  `src/web` 1, `src/(root)` 1, `test` 1.
- Modules touched most in the sample: `scripts` 36 (nearly all of it `scripts/test-budget.json`, which BULLPEN-269
  has since removed), `src/triage` 22, `src/scheduler` 18, `src/coordinator` 18, `src/(root)` 17, `src/release` 16.
- Modules per commit: 1 module 55, 2 modules 23, 3 modules 6, 4 modules 6, 5 modules 8, 7 or more 2.

### Conflicts, incidents, elapsed time and token use

| Item | Result |
| --- | --- |
| Merge or rebase conflicts | **Unknown.** Main is rebase-only, so git keeps no conflict record. Rebase results are in Bullpen's run transcripts and self-deploy events (`stale_base`), not in the repo. Nearest measure: 36 of the 100 commits edited the shared `scripts/test-budget.json`, which BULLPEN-269 then retired. |
| Reverts in the sample (incidents) | BULLPEN-326 sprint window: `95a7ea4b8` and `2203e8d4d` were reverted by `b95a14f65` and `045410dfd`, then rebuilt in 13 more commits (`ea55aa9bb` .. `1e05e87d0`). |
| Earlier supervisor reverts | The 2026-12-16..18 release split: BULLPEN-175 (`dd9bbee65`, `2afd28fff`, `ada5f4690`, `291cec9d6`), BULLPEN-176 (`590d72508`, `a7761e8c8`), BULLPEN-219 (`bb2bf5ed1`). Each one undid lines in `supervisor.ts` only so that other tickets could ship. |
| Production incidents (Keg health, rollbacks) | **Unknown.** They live in Keg and Workbench, which runs cannot read. |
| Elapsed time per ticket | Commit span only (first to last commit in the sample, author time): BULLPEN-326 15 commits over 464 min; 289, 307 and 263 one commit each; BULLPEN-259 7 commits over 27 min. **Run wall time is unknown**: it is in Bullpen's `runs` table. |
| Token use and cost | **Unknown.** It is in Bullpen's `runs.cost_usd` and usage rows (see `docs/OPERATIONS.md`, "Coordinator model"), not in git. |

## 3. Who calls the supervisor

Production importers: `src/app.ts` (builds it and wires every dependency), `src/scheduler/heartbeat.ts`,
`src/scheduler/auto-dispatch.ts`, `src/triage/start-now.ts`, `src/leon/tool-kit.ts` and `tools-runs.ts`,
`src/release/job.ts`, `src/healing/conditions.ts` and `build.ts`, `src/office/snapshot-build.ts`,
`src/messaging/notice-text.ts`, `src/web/api.ts` and `overview.ts`. Several of them type it narrowly with
`Pick<Supervisor, ...>`.

| Public method | Callers |
| --- | --- |
| `dispatch` | heartbeat, triage start-now, Leon `tools-runs` |
| `activeRuns` | app (12 uses), release job, auto-dispatch, heartbeat, Leon |
| `stop`, `message` | app (shutdown), Leon |
| `apiCreditReady` | auto-dispatch |
| `autonomousClaudeAuth`, `remoteMain`, `mainBundle`, `buildCandidate`, `joinCandidate` | release job |
| `runActivity`, `restartAttempt`, `endForHealing`, `leftoverWorkDirs`, `cleanupLeftoverWorkDirs` | healing |
| `reconcileOnStartup`, `startBackgroundChecks`, `stopBackgroundChecks`, `commandRoots`, `checkDocsGaps` | app |
| `recheckPullRequests`, `recheckSelfDeploys`, `whenIdle` | tests and background checks |

Exported constants and helpers other modules use: `RELEASE_WAITING`, `MAX_RUN_MS`, `KILL_GRACE_MS`,
`HUMAN_ONLY_UNREADABLE_REASON`, `heldBranchFor`, `kegCredentialTtlSeconds`, and the types `RunSummary`,
`DispatchRequest`, `SupervisorDeps`, `RunActivity`, `PushDeployDone`, `OverflowCapInfo`, `ChoiceQuestion`.

## 4. What the supervisor does, and its side effects

Line ranges are at the baseline. "Tests" are lines in `supervisor.test.ts`. Every one of those tests goes through the
public `Supervisor` interface (dispatch, stop, reconcile and so on) with fakes, so a test keeps passing when code moves
behind that interface. That is what makes them good pins.

| # | Area | Methods (lines) | Side effects | Tests (lines) |
| --- | --- | --- | --- | --- |
| A | Dispatch guard: directive, repo lock, holds, human-only labels, approved-text fingerprint, sprint window, protected projects | `dispatch`, `dispatchNow`, `guardedRunConflict`, `deployPause`, `humanOnlyRefusal`, `logHoldRefusal` (771-966, 1384) | `events` rows, Workbench label read | 1002-1012, 3286-3398, 4283-4317 |
| B | Keg credentials: mint, revoke, TTL, leftovers | `kegCredentialFor` .. `revokeLeftoverCredentials`, `kegCliToken`, `revokeRunCredential` (967-1076, 3133, 1675) | Keg minter HTTP, vault reads, `runs.keg_credential_id` | 2539-2898 |
| C | Pacing, billing and overflow: pacer, API credit, OpenRouter, cost | `pacedPriority` .. `notifyOverflowCap`, `apiCreditReady`, `autonomousClaudeAuth`, `attemptBudgetUsd` .. `isOverflowBudgetSpent`, `observeUsage`, `recordReportedCost`, `recordCostCompleteness`, `recordUsageDelta` (1077-1299, 3171-3219, 3361-3376, 3558, 3775) | pacer state, usage rows, notices, vault read of overflow keys | 2162-2531 |
| D | Release helpers for the release job | `remoteMain`, `mainBundle`, `candidateGit`, `buildCandidate`, `joinCandidate` (1192-1228) | trusted git with GitHub token, fresh repos | release job tests |
| E | Run lifecycle: start, claim, heartbeat, deadline, stop, finish, Workbench write | `startRun`, `execute`, `claim*`, `refuse*`, `coordinateUntilDeadline`, `deliverRun`, `beat`, `sendHeartbeat`, `terminate`, `finish`, `writeWorkbench`, `cleanup`, `reportRun`, `stop`, `message` (1300-1312, 1526-1929, 3569-3751) | Workbench claim, heartbeat and PATCH, `runs` rows, `events`, signals to the process group | 891-1530 |
| F | Coordinator attempts: model choice, Opus retry, visual rerun, prompt, stream, transcript, check baseline | `runCoordinator`, `runCoordinatorAttempts`, `timedSetup`, `readyDependencies`, `runModelPass`, `passFromResult`, `runAttempt`, `modelFor`, `stopForVisualEdit`, `promptFor`, `limitsNote`, `priorEffectsNoteFor` .. `deploysFact`, `recordLine`, `noteProgress`, `teeTranscript`, `closeTranscript` (2569-2770, 3261-3560) | spawns `claude`, writes the 0600 transcript, redacts, `events` | 1134-1197, 1504, 1564-1588, 4450-4498 |
| G | Workspace and isolation: run dir, worktree, tool cache, seeds, guarded user, reviewer auth, kill-all, leftovers, memory prune | `prepareRun`, `prepareGuardedRun`, `withSeeds`, `seedOne`, runners, `prepareToolWorktree`, `prepareRunDir`, `writeReviewerAuthFile`, `ensure*ReposDir`, `leftover*`, `cleanLeftover`, `removeWorktreeLogged`, `kill*`, `removeRunDir`, `unlinkIfPresent`, `pruneMemory*`, `reconcileOnStartup`, `reconcileRow` (1314-1330, 1452-1519, 2958-3260, 3751-3774, 3991-4151) | chown/chmod/mkdir/rm, git worktrees, coord-uid processes, token files | 546-562, 1523-1564, 1597-2114, 3255, 3967-4213, 4330-4435 |
| H | Push and PR delivery: guarded push, held commits, PR mode, PR watches, main-untouched check | `pushGuarded`, `holdCommit`, `deliverPullRequest`, `blockOnOpenPull`, `checkPull`, `checkWatchedPull`, `createPrWatches`, `finishPrWatch`, `endRefusedReviewWatch`, `afterPrMerged`, `afterPushDeploy`, `runPrModeCoordinator`, `mainHead`, `checkMainUntouched` (2292-2568, 2598-2650) | GitHub push and PR API, `pr_watches` rows | 3231, 3732-4057 |
| I | Docs-only guard and docs gaps | `checkDocsOnly`, `judgeDocsChanges`, `withDocsGap`, `checkDocsGaps`, `describeDocsGap`, `listRemoteRefs`, `changesOnMain`, `walkMainInFreshRepo`, `recordDocsBase` (2771-2957) | `docs_check` rows, git ls-remote, fresh clones, notices | 3429-3659 |
| J | Self-deploy watch for the bullpen project | `createAwaitingDeploys` .. `finishAwaiting`, `selfDeployRunEnd`, `captureSelfDeployRecord`, `adoptSelfDeploy` (3784-3990) | Keg self-deploy API reads, Workbench, notices | 2964-3212 |
| K | Result extras: choices, pictures, proposals, live check, micro-retro, check tickets, write-ups | `readChoice` .. `proposalFiled`, `liveCheckApplies` .. `applyLiveCheck`, `recordMicroRetro`, `fileCheckForRecurringBlocker`, `flagMissingCheck`, `recordPlainSummary`, `recordRunWriteup`, `workbenchHandoff` (1930-2291, 2744-2770) | Workbench artifacts and documents, Telegram album, live screenshots, write-ups store | 944-978, 1074, 4527-4631 |
| L | Healing hooks | `runActivity`, `restartAttempt`, `endAttempt`, `endForHealing` (1396-1451) | signals, claim release | 4235-4268 |

Shared state that every area reads: `active` (the map of live runs), `repoLocks`, `dispatching` (the serial queue),
`this.deps.db` (62 uses, 22 prepared statements, nearly all on `runs`) and the event helpers (132 calls). Any module
split out has to take these as injected values. It must not reach back into the class.

## 5. Proposed phases

Rules for every phase. They follow AGENTS.md and the refactor rules in the coordinator prompt.

- Pin first: the tests listed for the area must pass on the commit before the move. Do not move or rewrite them in
  the same commit.
- Move code behind the same public `Supervisor` methods. Move every caller and delete the old path in the same change.
  Add no behaviour.
- One area per ticket and per release, so a revert takes out exactly one phase.
- Trust boundary: `src/import-boundaries.test.ts` names `supervisor.ts` as an allowed importer of `src/secrets.ts`,
  `src/dispatch-authority.ts`, `src/ticket-starts.ts` and `src/triage/approval.ts`. Adding a new importer **needs
  Kevin**. An extracted module should take functions passed in from the supervisor (`secret`, `event`, `now`)
  instead of importing those modules.

| Phase | Area | Expected interface | Trust boundaries | Pinning tests | Rollback |
| --- | --- | --- | --- | --- | --- |
| 0 (this ticket) | Baseline only | none | none | none | none |
| 1 | B Keg credentials | `createRunCredentials({ minter, kegTokens, secret, db, event, now, ttl })` with `forDispatch(input, runId)`, `revoke(context)`, `revokeLeftovers()` | token separation, secret reads, never print a minted token | 2539-2898 (about 30 tests) | revert one commit; no schema change |
| 2 | C Pacing and billing | `createRunBilling({ pacer, config, db, secret, notify, now })` with `admit(input)`, `charge(run, ...)`, `apiCreditReady`, `autonomousClaudeAuth` (the supervisor keeps thin delegates for callers) | API keys, monthly caps | 2162-2531 | revert one commit |
| 3 | I Docs guard | `createDocsGuard({ git, db, notify, config })` with `check(run, decision)`, `gaps()`, `recordBase(run)` | protected docs project (kegclaude), instruction-path alerts | 3429-3659 | revert one commit |
| 4 | H PR delivery and watches | grow the existing `pr-watch.ts` and `guarded-push.ts` with `deliverPull(run, decision)` and `checkMainUntouched` | guarded push, denied paths, GitHub tokens | 3231, 3732-4057 | revert one commit |
| 5 | J Self-deploy watch | grow the existing `awaiting-deploy.ts` with `runEnd(run, decision)` and `adopt(row)` | C1: a bullpen "done" comes only from Keg | 2964-3212 | revert one commit; check in staging that a parked run survives a restart across the revert |
| 6 | K Result extras | `createResultExtras({ workbench, artifacts, askWithImages, liveCheck })` with `apply(run, decision)` | proposal identity (BULLPEN-85), live check gate (BULLPEN-90), untrusted text | 944-978, 1074, 4527-4631 | revert one commit |
| 7 | G Workspace and isolation | `createRunWorkspace({ fs, exec, git, guarded, config })` with `prepare(run)`, `cleanup(run, ...)`, `leftovers()` | coord uid separation, guarded user, token files, symlink refusal, kill-all | 546-562, 1523-2114, 3255, 3967-4213, 4330-4435 | revert one commit; last because it carries the most risk |
| stays | A, D, E, F, L | `Supervisor` keeps dispatch authority, the run lifecycle and the attempts | dispatch authority, owner and trust gates | as above | n/a |

Areas E and F stay in the class on purpose: the lifecycle and the attempts hold the shared run state that every other
area hangs from. Area A was planned to stay too. BULLPEN-278 later moved its checks before the claim, and dispatch
authority still comes from the supervisor, the importer the boundary allowlist names (section 7).

## 6. Work running at the same time

At the baseline, branches with commits that are not on main (`git rev-list --count origin/main..<branch>`):

| Branch | Ahead | Touches supervisor.ts | Note |
| --- | --- | --- | --- |
| `bullpen-307-visual-model` | 3 | yes, `runCoordinator` (area F) and `SupervisorDeps` | Main already has BULLPEN-307 in another form (`b0821cf81`, `stopForVisualEdit`). This branch looks superseded. Confirm before phase 1 and delete it if so. It does not overlap phases 1 to 7. |
| `bullpen-311-test-suites` | 3 | no | test runner flags on macOS |
| `bullpen-release-merge-commits` | 1 | no | release candidate |
| `claude/bullpen-262-audit-findings` | 9 | no | audit |
| Branches from 2026-12-10 to 12-12 (`bullpen-94-setup-timing`, `152-requeue-reason`, `154-before-diff-routes`, `163-ship-continuously`, `166-release-pacer-exempt`, `168-release-concurrency`) | 1-8 | yes | stale; their tickets shipped in other commits |

The main checkout `/data/repos/bullpen` sits at `e75403ff4` (2026-12-03). No work in it is ahead of main.

Coordination before each phase:

1. Read DOC-D697106CFBDC against section 5 and adjust the phase order.
2. Run `git fetch && git log origin/main..origin/<branch> -- src/coordinator/supervisor.ts` for every branch, and check
   the Ready and In Progress queues for tickets in the same area. Start a phase only while nothing else edits that
   area.
3. A phase ships alone, in its own release, so that a revert is one commit.

## 7. Moved so far

### Reporting, usage accounting and retrospectives (BULLPEN-272)

The supervisor still decides when each of these runs, and in what order. The modules get values and an `onError`
callback, never the supervisor or its run object.

| Commit subject | Now lives in | Supervisor calls |
| --- | --- | --- |
| `retro.ts records a finished run's retro and files its repeat` | `retro.ts` | `recordRunRetro` |
| `run-diagnostic.ts builds a failed run's diagnostic, run-report.ts closes or drops its report` | `run-diagnostic.ts`, `run-report.ts` | `reportRunFailure`, `endRunReport` |
| `run-usage.ts keeps each run's attempts, cost, tokens and usage window` | `run-usage.ts` | one `RunUsage` per run |

Overflow admission, monthly caps and the pacer (the rest of area C) stay in the supervisor.

To revert, find the commit with `git log --oneline --grep BULLPEN-272`, run `git revert <sha>` for it, then
`npm test`. No schema or stored data changed, so a revert needs no data step. The retro commit reverts alone. So does
the usage commit. Revert the usage commit before the diagnostic one, because the usage commit edits a line the
diagnostic commit added.

### Notices, result pictures and design choices (BULLPEN-273)

`presentation.ts` words and sends what a run shows Kevin. The supervisor keeps the run state (`run.choice`,
`run.pictures`), decides when each step happens and records the events. Paths, file types and sizes are still checked in
`choice-images.ts`.

| `presentation.ts` | What it does | Supervisor calls it |
| --- | --- | --- |
| `readChoice`, `readPictures` | read the pictures a result names from the run's worktree | when the result file is read |
| `showPictures` | uploads the pictures and adds them, or what went wrong, to the result | before the ticket is closed |
| `askChoice` | sends a blocked run's design question with its pictures | after the ticket is written |
| `notifyRefusedReview` | tells Kevin that Workbench will not let a ticket leave review | after the pull request watch has ended |
| `proposalNote`, `uploader` | the line about a filed proposal, and the upload it uses | inside `fileRequestedProposal` |

Filing a proposal stays in the supervisor, because it reads the GitHub token. The self-deploy, deploy-pause and
API-credit notices already had their own modules, so they did not move.

To revert, find the commit `presentation.ts sends notices, result pictures and design choices` with
`git log --oneline --grep BULLPEN-273`, run `git revert <sha>`, then `npm test`. It reverts alone: the commit that pins
today's behaviour comes before it and passes with or without it. No schema or stored data changed.

### Environment and worktree preparation (BULLPEN-275)

`run-workspace.ts` builds a run's directories, seed bundles, worktrees, dependencies and environment, and removes them.
It is the setup and removal half of area G. The supervisor keeps what decides and owns:

- Credentials. The supervisor reads every secret (coordinator auth, repo token, tool repo token) and passes the values
  in, in the same order as before. The module cannot read the vault and imports no protected module.
- Repository locks. The supervisor owns the one `KeyedLock` and passes it in, so a held-commit branch and a worktree
  change on the same repo still queue behind each other.
- Which users and runners exist, the kill-all calls before and after a run, leftover discovery, memory pruning and
  restart reconciliation.

| `run-workspace.ts` | What it does | Supervisor calls it |
| --- | --- | --- |
| `clearEarlierWorkDir` | saves unpushed work of an earlier run and removes its work dir, or fails setup | first thing in setup |
| `prepare`, `prepareGuarded` | seed bundles, run dir, repos dir, worktrees, coordinator env | after the credentials are read |
| `readyDependencies` | puts the cached `node_modules` in a coord run's worktree | after setup |
| `removeWorktreeLogged`, `removeRunDir`, `unlinkIfPresent`, `isRunWorkDir` | cleanup inside the repos and run dirs | at run end, restart, self-deploy hand-off, leftover cleanup |

To revert, find the commit `run-workspace.ts prepares and removes each run's environment and worktrees` with
`git log --oneline --grep BULLPEN-275`, run `git revert <sha>`, then `npm test`. It reverts alone: the commit that pins
today's behaviour comes before it and passes with or without it. No schema or stored data changed.

### Claims and leases (BULLPEN-276)

`claim-lease.ts` claims a run's ticket, recovers a claim whose answer was lost, renews the lease and remembers that it
was lost. Each run has one `ClaimLease`, which holds the only in-memory copy of the claim token (the `runs` row keeps a stored one). It gets `db` (to see whether
another run holds a token), a Workbench client cut down to claim, read and heartbeat, and callbacks. The supervisor keeps:

- The heartbeat interval and the run deadline, because timers in a new file would need a new lint baseline entry.
- Cancellation (`terminate` and the process kill). The lease asks whether the run is ending and reports a lost lease.
- The `UPDATE runs SET claim_token` write, the failed-claim outcome and comment, every release, and restart
  reconciliation.

| `claim-lease.ts` | What it does | Supervisor calls it |
| --- | --- | --- |
| `acquire` | claims the ticket, or takes back its own claim after a lost answer | when the run starts |
| `renewFirst` | renews the first short lease, with retries | right after the token is stored |
| `renew` | renews once, unless a renewal is in flight or the run is ending | on each heartbeat interval |
| `settledLost` | waits for the renewal in flight and says whether the lease was lost | before delivery and before the final write |
| `renewStoredClaim` | renews a claim kept in a `runs` row | while a run waits on a self-deploy |

To revert, find the commit `claim-lease.ts claims each ticket, recovers a lost claim answer and keeps the lease` with
`git log --oneline --grep BULLPEN-276`, run `git revert <sha>`, then `npm test`. It reverts alone: the commit that pins
today's behaviour comes before it and passes with or without it. No schema or stored data changed.

### Delivery and verification (BULLPEN-277)

The supervisor still runs delivery: `deliverRun` keeps the order (proposal, self-deploy hand-off, guarded push, pull
request or live check, lease check, final write), and it keeps every release, cleanup, run close, the kill-all before a
push, restart adoption and the two background watches' wiring. The four new modules get a narrow view of the run and
functions passed in. They import no protected module and never read the vault: the supervisor hands each a token reader
or a yes/no check.

| Module | What it does | Supervisor calls it |
| --- | --- | --- |
| `live-delivery.ts` | the independent live check, the Workbench release hand-off, the release wait for merged work | `applies`, `changedPaths`, `workbenchHandoff`, `checkRun`, `settleMergedWork`, `checkLater` |
| `guarded-delivery.ts` | the denied-paths push, holding a refused commit, opening its pull request (the push itself stays in `guarded-push.ts`) | `pushGuarded`, after the kill-all |
| `pr-delivery.ts` | hands a pull request to the watch, decides and writes a watched one, checks main was not pushed | `handOff`, `checkWatched`, `finishWatch`, `checkMainUntouched` |
| `self-deploy-handoff.ts` | whether a self-deploy run waits for Keg, its recorded self-deploy, claim renewal, park and final ticket writes (the watch stays in `awaiting-deploy.ts`) | `runEnd`, `captureRecord`, `recordFor`, `renewClaim`, `park`, `writeFinish` |

Reconciled with BULLPEN-201 on main: what it added to the supervisor is the release job's candidate helpers
(`buildCandidate`, `joinCandidate` and their git setup). They are area D, not delivery, and stay where they are.

BULLPEN-555 (a lease lost after the coordinator ends can still reach the guarded push) is unchanged.

To revert, find the four commits with `git log --oneline --grep 'BULLPEN-277: [a-z-]*\.ts'`, run `git revert <sha>` for
each, newest first, then `npm test`. All four reverted in that order give the code the pinning commit tested. The
`self-deploy-handoff.ts` and `guarded-delivery.ts` commits also revert alone. The `pr-delivery.ts` and
`live-delivery.ts` commits conflict in `supervisor.ts` unless the newer ones are reverted first. No schema or stored data
changed, so a revert needs no data step.

### Dispatch eligibility and authorization (BULLPEN-278)

`dispatch-eligibility.ts` answers whether a dispatch may start: the gates before a Keg credential is minted, and the
final authorization after it. It imports no protected module. The supervisor passes in `isProtectedProject`,
`refuseHumanOnlyTicket`, `refuseWorkbenchHold` and `refuseSupervisedStart`, each a required field, so a missing one fails
the build. The supervisor keeps:

- The serial queue, the ticket id check and the GitHub re-check that runs outside the queue.
- The pacer, overflow billing and overflow keys. The module asks for billing and confirms it last; it never sees a key.
- Minting and revoking the credential, the `active` map, the leftover work dir set, `startRun` and the `self_start` event.
- The checks after the claim (project, labels, hold, approved text, self-start rule, supervised labels). They did not move.

| `DispatchEligibility` | What it does | Supervisor calls it |
| --- | --- | --- |
| `admit` | every gate before the mint, in the order it had, ending with the one Workbench label read | inside the serial queue |
| `authorize` | the final checks; synchronous, so nothing can change between the last gate and `startRun` | after the mint |
| `githubAuthRefusal` | whether a GitHub token pause covers the project | before the re-check |
| `deployPause` | whether an open Keg change request pauses the project | when a run ends blocked on one |

A refusal from `authorize` comes back as a function. The supervisor revokes the credential and then calls it. A gate that
logged before the revoke has already logged; the two guarded-run refusals and the billing refusal log when called, after
it. `RELEASE_WAITING` and `HUMAN_ONLY_UNREADABLE_REASON` moved with the gates and the supervisor no longer exports them;
nothing imported them.

BULLPEN-203's preflight runs in `scheduler/auto-dispatch.ts` before `dispatch` and did not move. A search of git history
found no BULLPEN-261 commit.

To revert, find the two commits with `git log --oneline --grep 'BULLPEN-278: dispatch-eligibility'`, run
`git revert <sha>` for each, newest first, then `npm test`. Both reverted give the code the pinning commit tested. The
`final authorization` commit also reverts alone. The `before a credential is minted` commit conflicts unless the newer one
is reverted first. The pinning commit passes with or without them. No schema or stored data changed.

### Saved run state and replay (BULLPEN-525)

Stage 1 of BULLPEN-M2. Live restart behaviour is unchanged: `reconcileOnStartup` still interrupts every running row.

| Module | What it does | Who calls it |
| --- | --- | --- |
| `line-fold.ts` | parses one coordinator line into the run's trackers and hands its effects to a `LineSink`; ends an attempt and reads its exit | `Supervisor`, `run-replay.ts` |
| `attempt-verdict.ts` | decides what an ended attempt means and whether the run moves to Opus | `Supervisor`, `run-rebuild.ts` |
| `store/run-state.ts` | saves each run's deadline, queued messages, restart reason, termination and, per attempt, its model, budget, pass, counter, restart mark and redacted result | `Supervisor` writes; `run-rebuild.ts` reads |
| `run-facts.ts` | saves the delivery baselines (`docsRefsBefore`, `docsGap`, `liveBase`, `prBefore`), `depsReady`, `assumptionNote`, `approvedFingerprint`, `selfStart`, the overflow tier and budget (never its key), the coordinator's decision and whether the proposal, choice and pictures were taken | `Supervisor` writes; `run-rebuild.ts` reads |
| `owed-check.ts` | tells which push check an interrupted run still owes, from its saved baselines | `Supervisor` recovery |
| `run-replay.ts` | rebuilds an attempt's trackers from `agent_run_records` and applies each record's effects once, in one transaction with `agent_runs.read_through` | `run-rebuild.ts` |
| `run-rebuild.ts` | replays a run's attempts in order and reaches the coordinator's decision again | only tests so far |

`readRunFact` returns `known: false` for a value that was never saved or cannot be read. A reader must not treat that as
"no change" or "check passed". `rebuildRun` returns `unresolved` when it lacks a value it needs, including `prBefore` for a
PR run and `docsRefsBefore` and `docsGap` for a docs run. `coordinator_decided` is the decision before delivery: the docs,
pushed-main, proposal and live checks are still owed. `liveBase` can be unknown on a run that goes on, so it is returned as is.
It also returns `unresolved` when a saved decision cannot be read, and instead of `pending` when `approvedFingerprint` or
`selfStart` is unknown or the deadline is missing or unreadable. A `pending` result carries the deadline, every queued
message and, when the last attempt was the restarted one, the restart reason. Every result carries `savedStop`, the stop saved for the run, so a stop that does not change the
outcome, or that an `unresolved` run could not replay, is still visible.

A saved decision that is a stop, timeout, requeue, lost claim or healing block is returned as saved. For any other saved
decision the attempts must lead to the same kind and reason. A shutdown saves no decision and no result.

`replayAttempt` reads an attempt from its first record. A record at or before `read_through` emits no event, notice,
reading, checkpoint or signal. Usage rows and run cost are written again: rows are stored by key, and cost is right only
when every attempt of the run is replayed in order on one fresh target. There is no incremental read, and replaying twice
on one target counts twice. A record or one of its events that cannot be applied is warned about once and passed over; a
busy, locked, full or failing database still stops the replay.

A visual edit is signalled before its record commits, so a death can repeat the signal but not skip it. The later
`SIGKILL` timer is lost with the process.

Not yet covered, so reattaching a run must handle these first:

- Nothing links a run's attempt to an agent run (the caller of `rebuildRun` supplies it), and nothing calls it in production.
- A live run's lines come from the child's stdout and have no saved copy or read position. Its transcript is capped and
  is not a replay source.
- After the coordinator's decision: delivery, Workbench writes, pushes, `run_end`.
- A rebuild writes no attempt-level events (`error`, `model_retry`, `attempt_after_result`), so one that was not written
  before a death stays unwritten.
- A passed-over line could have been the result or limit line, which would change the outcome.
- A death between an attempt's exit and the save of its result resolves only if the result file is still on disk.
- A save that fails only warns. If an overwrite of a taken mark fails, the old `false` stays, so filing must still check
  what was filed.
- A queued message whose save failed is missing from the rebuilt list; only the warning event says so.
- Picture and choice image bytes are not saved, only the paths in the result.
- Config-change waiters are read from the database at rebuild time.
- `received_at` is when Bullpen got a record, so suite durations are wrong for records sent after an outage.
- `SuiteRuns.shared` uses the number of active runs, which no record holds.
- Replayed npm checks do not count as known safe to stop, because the checkout's `package.json` may have changed. Plain
  reads still do.
- An agent run that is marked lost and has no exit record replays to no outcome, so nothing ends the run.
- The restart reason has no time, so it does not say whether the restarted attempt had begun.
- A queued message's `answer` event and its `run_messages` row are separate writes.
- A replay does not write the transcript.

The schema changes only add tables and columns, so reverting needs no data step: find the commits with
`git log --oneline --grep BULLPEN-525`, run `git revert <sha>` for each, newest first, then `npm test`.
