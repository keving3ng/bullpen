# Bullpen: self-improvement deploys (option B) and wider project coverage

Status: draft for Kevin's approval, 2026-12-03.
Builds on: `2026-11-29-bullpen-design.md`, Keg design A (INFRA-57: `deployers`, minted credentials).

## Why

Bullpen's self-improvement audit finds real defects in Bullpen. BULLPEN-25 to BULLPEN-28 all came from reading Leon's own transcripts. Today Leon can only file those findings as tickets. Bullpen is not a managed project, and Keg refuses to mint credentials for it, so a human-driven Claude Code session has to do every fix. Kevin wants the loop closed: Bullpen fixes itself and ships most fixes without waiting on him. Separately, he wants Leon to cover as many projects as possible.

## Goals

- Coordinators can work Bullpen tickets end to end: branch, tests, review, deploy.
- Low-risk self-changes deploy without Kevin. Changes to safety-critical code wait for one tap from Kevin.
- No self-change can weaken the gate that decides which of the two paths it takes.
- Every project with a repo and a test command is in Leon's reach. Each one deploys through its existing route, or not at all.
- Throughput: an ordinary self-fix ships in about the same time as a fix to any other project (tests, a review pass, deploy, about 5 minutes of observation).

## Non-goals and anti-goals

- No self-deploy for `keg-config` or `workbench`. Those stay never-mint, because they control everything else.
- Not a failure mode we accept: Bullpen approving its own protected change, editing the protected list, or turning off rollback.
- Not a failure mode we accept: a ping to Kevin for every change. Routine self-deploys go in the morning brief, not in a live message.

## Approaches considered

1. **A: every self-deploy waits for Kevin's tap.** Safest and simplest, but it blocks overnight self-fixes until morning.
2. **B, enforced inside Bullpen.** The protected-path check runs in Bullpen's own dispatcher. Rejected: Bullpen could edit the check itself.
3. **B, enforced by Keg (chosen).** Keg, which Bullpen cannot modify, decides from the actual git diff whether a Bullpen deploy needs Kevin. The protected list lives in jonas-config. Approval comes from Kevin through a channel Bullpen cannot forge.

## Design

### 1. The gate lives in Keg, not Bullpen

- `bullpen` gets `deployers: ["bullpen"]` with a new catalog field, `self_deploy: {mode: "gated"}`. Keg still never mints for `keg-config` or `workbench`.
- A Bullpen deploy carries a **commit SHA**, not a local build context. Keg fetches that commit from GitHub and builds it in a clean context. The check and the build therefore see the same code, and no local edit can slip past.
- Keg diffs the candidate commit against the commit of the current live release. That commit is recorded in Keg's release history, which Bullpen can't write. Keg then classifies the diff:
  - **protected**: any changed path matches `services/keg-config/bullpen-protected.txt` in jonas-config;
  - **large**: more than 400 changed lines, or more than 15 files;
  - **dependency**: any change to `package.json`, the lockfile, the `Dockerfile` or `keg.json`;
  - otherwise **routine**.
- Routine changes deploy straight away. Protected, large and dependency changes create a pending approval and stop there.
- The protected list starts with:
  - secrets and redaction: `src/secrets.ts`, `src/store/redact.ts`;
  - isolation and the coordinator environment: `src/isolation.ts`, `src/coordinator/env.ts`, `src/coordinator/git.ts`;
  - the dispatcher guard and directives;
  - Telegram authorisation (Kevin-only chat lock and callback auth);
  - the Keg client and minting code;
  - Leon's authority rules and tool permission list;
  - `config/projects.json`;
  - `.github/`;
  - the migrations directory.

  The builder confirms exact paths from the repo at implementation time. The list file itself lives in jonas-config, which Bullpen cannot deploy.

### 2. Approval Bullpen cannot forge

- A separate Telegram bot, **keg-approver**, has its own token at `kv/infra/keg-approver/*`. Neither Bullpen's AppRole nor any coordinator can read it. It is locked to Kevin's chat id and run by keg-config.
- For a pending approval it sends one message:
  - the ticket and title;
  - the diff stat;
  - which rule triggered (protected, large or dependency) and which paths;
  - the reviewer verdict (see 3);
  - buttons: **Approve**, **Reject**, **Show diff** (a link to the GitHub compare view).
- Leon can mention that something is pending, but Leon's own buttons never count as approval.
- Approval binds to the exact commit SHA. A new push needs a new approval.
- Kevin can send `/freeze` or `/unfreeze` to keg-approver. Freeze turns off all Bullpen self-deploys, routine ones included, until he unfreezes.

### 3. Fast checks that run in parallel, not in series

Before Keg is asked to deploy, the coordinator's normal pipeline runs:
- the full test suite and `tsc`;
- **an independent reviewer pass**: a fresh `claude -p` with a reviewer prompt, given only the diff and the ticket. Critical or Important findings block the deploy.

Keg also reruns the tests in its build. The reviewer runs alongside the tests, so total time grows by about 1 to 2 minutes, not a full extra stage. Gauntlet can replace the reviewer once it exists.

### 4. Health watch and automatic rollback, owned by Keg

- After a self-deploy, Keg watches Bullpen for 5 minutes:
  - `/healthz` and `/readyz` must stay at 200;
  - the restart count must stay at 0;
  - a **liveness probe** must succeed. Keg calls `/readyz?deep=1`, which must show a scheduler tick and a completed Telegram poll inside the window.
- On failure, Keg rolls back to the previous release on its own, records the result on the ticket, and sends Kevin one keg-approver message. Bullpen can't turn this off, because the watch runs in keg-config.
- Two rollbacks in a row freeze self-deploy automatically until Kevin unfreezes it.

### 5. Limits that stop runaway loops

These are enforced by Keg, per rolling 24 hours:
- at most 6 routine self-deploys;
- one self-deploy in flight at a time;
- no self-deploy while the previous one is still in its 5-minute watch.

Bullpen-side limits, as a convenience (Keg's limits are the backstop):
- self-improvement tickets are dispatched only if Kevin or the self-improvement audit created them;
- a ticket created by a coordinator from outside content, such as repo text, issues or web pages, always runs in protected mode, so it needs the tap even when the diff is routine. Keg enforces this: the minted-credential request carries Workbench provenance (`created_by`), which Keg checks against Workbench itself.

### 6. Visibility without interruptions

- A routine self-deploy sends no live message. The morning brief lists each one: ticket, diff stat, release, health-watch result, and a one-tap revert button (through keg-approver).
- Workbench records the commit SHA, diff classification, reviewer verdict, Keg release and watch result on the ticket.

## Wider project coverage

### Schema change

`config/projects.json` currently requires `keg_service`, `deploy_command` and `health_url`, so only Keg apps fit. It becomes:

- `deploy.kind`, one of:
  - `keg`: minted credential and `keg deploy`, as today;
  - `push`: merging to main is the deploy (CI or Cloudflare Pages);
  - `none`: a library or device project with no deploy.
- `keg_service`: required only when the kind is `keg`.
- `health_url`: optional. It is checked after a `push` deploy once CI finishes.
- `test_command`: still required. The builder adds one to repos that have none (for example `npm run build`).
- Push-deploy projects get the same post-merge health check. A failure files a rollback ticket and alerts Kevin, but nothing reverts automatically, because there is no Keg rollback for those projects.

### Projects

| Project | Workbench | Deploy | Notes |
|---|---|---|---|
| overpour, vivisualizer, vball-tracker | pour, vivi, vball | keg | already managed |
| bullpen | bullpen | keg (gated self-deploy) | this design |
| kgeng.dev | site | push (Cloudflare Pages on main) | health: https://kgeng.dev |
| matchamap | map | push (CI deploys on main) | |
| jem | jem | push (Cloudflare) | repo is in the vivisualdiary org, so the GitHub token needs access |
| keg-discord | discord | push (CI publishes on main) | it's a library: tests are required before merge |
| partiful-api | partiful | none (library) | no test script yet |
| kegrun, keg-watch, tv-but-better | kegrun, watch, tv | none | test commands to be added |
| kwant, vivoot | kwant, vivoot | after migration | they're in the Keg catalog but still run outside Keg. Each needs a Keg cutover ticket first (CLAUDE.md migration rule), then `deploy.kind: keg` |
| workbench, jonas-config | bench, infra | excluded | control plane |
| gauntlet | gauntlet | excluded for now | waiting on its own design |
| workbench-intake, claudespace, kegclaude, stuj, iCloud mover | | excluded | idea repo, prototypes, deprecated, or no repo |

### What Kevin does once

- Widen the fine-grained GitHub token at `kv/projects/bullpen/github-token` to cover the new repos, including `vivisualdiary/jem`.
- Run one script, written by an agent and reviewed before he runs it. It adds `deployers: ["bullpen"]` plus Bullpen's `self_deploy` mode to the catalog, creates the keg-approver bot token in the vault, and loads the policy for it.

## Left to the builder

- Exact protected paths, checked against the repo.
- The deep-readiness signals.
- How Keg fetches commits: through the GitHub API with its own read-only token.
- How keg-approver runs: inside keg-config, or as a small sidecar.
- Turning this into a plan: Keg changes go in jonas-config; the Bullpen changes are the dispatcher, the schema, the reviewer pass and the brief.
