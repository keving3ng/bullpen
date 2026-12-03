# Self-deploy and wider coverage: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bullpen ships its own routine fixes through a Keg gate that it cannot change, protected changes wait for one tap from Kevin, and every project with a repo and a test command is in Leon's reach.

**Architecture:** Keg (`jonas-config/services/keg-config`, Python, stdlib only) gains a self-deploy job:
- it fetches a commit from GitHub, classifies its diff against the live release's commit using a protected list kept in jonas-config, and checks freeze state and rate limits;
- routine changes deploy straight away; anything else waits for Kevin's tap on a separate Telegram bot, keg-approver, which also lives in keg-config;
- after every self-deploy it watches health and rolls back on its own.

Bullpen (`bullpen`, TypeScript, Node 24) gains:
- a `deploy.kind` project schema and the new projects;
- a `self-deploy` script that runs the reviewer pass and calls Keg;
- a provenance rule for self-improvement tickets;
- a deep readiness probe and brief lines.

**Tech stack:** Python 3 stdlib with unittest (Keg); TypeScript strict, node:test and node:sqlite (Bullpen); GitHub REST API (compare, tarball); Telegram Bot API.

**Spec:** `docs/superpowers/specs/2026-12-03-self-deploy-and-expansion-design.md` (bullpen repo). Triage (the spec's "Automatic backlog triage") is out of scope: it ships separately as Tess.

**Where work happens:**
- Keg tasks (K*): a jonas-config worktree on a branch cut from `origin/main`. Never Kevin's main checkout, which has uncommitted edits.
  - Tests: `cd services/keg-config && python3 -m unittest discover -s tests` (192 pass today).
- Bullpen tasks (B*): the bullpen repo. Tests: `npm test` (tsc plus node --test).

## Global constraints

- Keg never mints for `keg-config` or `workbench`. `PROTECTED_MINT_SERVICES` is unchanged.
- Classification thresholds:
  - large: more than 400 changed lines or more than 15 files;
  - dependency: any change to `package.json`, `package-lock.json`, `Dockerfile` or `keg.json`;
  - protected: any path matching the jonas-config list `services/keg-config/bullpen-protected.txt`.
- Limits per rolling 24 h: at most 6 routine self-deploys; one in flight; none while the previous one is in its 5-minute watch.
- Two rollbacks in a row freeze self-deploy until Kevin unfreezes it.
- Health watch: 5 minutes after each self-deploy. Every probe needs `/healthz` 200, `/readyz` 200, `/readyz?deep=1` 200 and restart count 0.
- An approval binds to the exact 40-hex commit SHA. A new commit needs a new approval.
- keg-approver accepts messages and taps only from Kevin's chat id. Its token lives at `kv/infra/keg-approver/*`, which Bullpen's AppRole and coordinators cannot read.
- Routine self-deploys send no live message. They appear in the morning brief, and keg-approver's daily summary carries a revert button for each.
- Agents never write catalog or vault data and never upgrade Keg's control plane. Kevin does all of those in one reviewed script (Task K9).
- Never print or store secret values. Authority lives in code, not prompts.
- Bullpen code style: no `any`, no `!`, explicit return types on exports, named constants, at most 2 nesting levels, one concept per file, single quotes.

## Review focus

1. **Force-push or unrelated history.** The candidate commit doesn't descend from the live commit. Keg must treat it as protected (needs the tap), never as routine. Test: `test_non_descendant_commit_is_protected` (K2).
2. **No previous self-deploy release** (the first time). With no live commit to diff against, Keg must treat it as protected. Test: `test_first_self_deploy_without_base_is_protected` (K4).
3. **A stale approval tap** after a newer commit was submitted. The tap must be refused and must not deploy the older commit. Test: `test_approval_for_superseded_commit_is_refused` (K5).
4. **A Keg restart during the 5-minute watch.** On startup Keg resumes the watch (or rolls back) from the stored watch state; it never silently drops it. Test: `test_watch_resumes_after_restart` (K6).
5. **A renamed or moved protected file.** A rename counts both the old and the new path, so moving `src/secrets.ts` is protected. Test: `test_rename_checks_both_paths` (K1).

---

## Part K: Keg (jonas-config): owned by the keg-infra session

> **Scope change (2026-12-03):** the keg-infra session owns everything in jonas-config, including all of Part K. Bullpen sessions never edit jonas-config.
>
> The binding interface is keg-infra's contract, `keg-self-deploy-contract.md` in the shared side-session notes folder, as agreed over SendMessage. Its endpoints replace the ones sketched below:
> - mint gains a required `workbench_task_id` for service `bullpen`;
> - gated credentials get 403 `self_deploy_commit_required` on build, plan, deploy and rollback;
> - `POST /api/services/bullpen/self-deploys {commit_sha, workbench_task_id, idempotency_key, title, reviewer_verdict, reviewer_summary}` returns 202 `{self_deploy_id, state}`;
> - GET supports one id or `?limit=N&since=<ms>`, and returns `release_id`, `previous_release_id`, `classification`, `watch`, `created_at` and `finished_at`;
> - synchronous 409s: `self_deploy_frozen`, `self_deploy_in_flight`, `self_deploy_rate_limited`;
> - the SHA must be on main;
> - trusted creators: `human`, `claude-mac`, `bullpen-audit`.
>
> Tasks K1 to K9 below are kept as design input for keg-infra. The tickets I filed for them (INFRA-69 to 77) were handed over.

### Task K1: Protected list and diff classifier

**Files:**
- Create: `services/keg-config/bullpen-protected.txt`
- Create: `services/keg-config/keg_config/self_deploy_policy.py`
- Test: `services/keg-config/tests/test_self_deploy_policy.py`

**Interfaces:**
- Produces:
  - `ChangedFile(path: str, previous_path: str | None, additions: int, deletions: int)` (a dataclass);
  - `load_protected(text: str) -> list[str]`: glob patterns, one per line; `#` comments and blank lines are ignored;
  - `classify(changes: list[ChangedFile], protected: list[str]) -> Classification`;
  - `Classification(kind: Literal['routine','protected','large','dependency'], rules: list[str], paths: list[str], lines: int, files: int)`.
  - `kind` is the strictest rule that fired, in the order protected > dependency > large > routine. `rules` lists every rule that fired.
- Matching: `fnmatch.fnmatchcase` on POSIX paths, where `**` matches any depth (implement as `/`-aware). A rename is checked against both `path` and `previous_path`.

The protected list starts with these paths. Confirm each one against the bullpen repo at implementation time, add any file that implements the same concern, and record what you added in the commit message:
```
src/secrets.ts
src/store/redact.ts
src/isolation.ts
src/coordinator/env.ts
src/coordinator/git.ts
src/directives.ts
src/dispatch-authority.ts
src/telegram.ts
src/messaging/ask-buttons.ts
src/owner-commands.ts
src/owner-router.ts
src/clients/keg.ts
src/keg-token-presence.ts
src/leon/persona.ts
src/leon/tool-kit.ts
src/leon/agent.ts
config/projects.json
.github/**
src/store/db.ts
scripts/self-deploy.ts
```

- [ ] Step 1: write the tests:
  - `test_routine_small_change`: 2 files, 30 lines → routine;
  - `test_protected_path`: `src/secrets.ts` → protected, `paths == ['src/secrets.ts']`;
  - `test_dependency_files`: each of `package.json`, `package-lock.json`, `Dockerfile` and `keg.json` → dependency;
  - `test_large_by_lines`: 401 lines → large; 400 → routine;
  - `test_large_by_files`: 16 files → large; 15 → routine;
  - `test_strictest_wins_and_all_rules_listed`: protected and large → `kind == 'protected'`, `rules == ['protected', 'large']`;
  - `test_rename_checks_both_paths`: `src/old.ts` renamed from `src/secrets.ts` → protected;
  - `test_globstar`: `.github/workflows/ci.yml` → protected;
  - `test_load_protected_ignores_comments`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement the module and write the list file.
- [ ] Step 4: run the full Keg suite; it must pass.
- [ ] Step 5: commit `keg-config: classify Bullpen self-deploy diffs against a protected list`.

### Task K2: GitHub source (compare and tarball)

**Files:**
- Create: `services/keg-config/keg_config/github_source.py`
- Test: `services/keg-config/tests/test_github_source.py`

**Interfaces:**
- Consumes: `ChangedFile` (K1).
- Produces:
  - `SHA_PATTERN = re.compile(r'^[0-9a-f]{40}$')`;
  - `compare(repo: str, base: str, head: str, token: str, opener=urllib.request.urlopen) -> CompareResult`;
  - `CompareResult(status: str, files: list[ChangedFile])`. `status` is GitHub's `ahead`, `behind`, `diverged` or `identical`;
  - `fetch_tarball(repo: str, sha: str, token: str, opener=...) -> bytes`. It returns a build-context tar: GitHub's leading `<repo>-<sha>/` directory is stripped, and the result is then accepted by the existing `build_context.validate`;
  - `class GitHubError(Exception)`.
- Rules:
  - `repo` must match `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`, and both SHAs must match `SHA_PATTERN`; otherwise raise `ValueError`.
  - Use `Authorization: Bearer <token>` and a 30 s timeout. Never put the token in an error message.
  - Paginate compare when it reports more than 300 files. Anything above GitHub's limit counts as large (set `files` to the 300 returned and add a synthetic `ChangedFile('<truncated>', None, 401, 0)`).
- Status other than `ahead` (the commit doesn't descend from base) is mapped by K4 to protected.

- [ ] Step 1: write the tests against a fake opener:
  - `test_compare_maps_files_and_renames`;
  - `test_rejects_bad_sha_and_repo`;
  - `test_token_never_in_error` (an HTTP 401 raises `GitHubError` whose `str()` doesn't contain the token);
  - `test_tarball_strips_top_dir_and_validates`;
  - `test_non_descendant_commit_is_protected` (status `diverged` is returned as is; K4's test asserts the mapping).
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: GitHub compare and tarball source for commit builds`.

### Task K3: Catalog field `self_deploy` and the self-minter exception

**Files:**
- Modify: `services/keg-config/keg_config/core.py`: `validate_deployers` (around line 207) and `validate_config`.
- Test: `services/keg-config/tests/test_minted_credentials.py` (extend it).

**Interfaces:**
- Produces: catalog shape `self_deploy: {"mode": "gated", "repo": "keving3ng/bullpen", "trusted_creators": [str, ...]}`. The getter `self_deploy_settings(config) -> dict | None` lives in `self_deploy_policy.py`.
- Rule: a service may list itself in `deployers` (bullpen minting for bullpen) **only** when `self_deploy.mode == 'gated'`. A credential minted that way may call only the self-deploy endpoints (K4), never the ordinary `deploy` or `build`. Every other existing deployers rule is unchanged, and protected services stay unmintable.

- [ ] Step 1: write the tests:
  - `test_self_listing_requires_gated_self_deploy` (rejected without it, accepted with it);
  - `test_self_minted_credential_cannot_call_plain_deploy` (403);
  - `test_self_deploy_rejected_for_protected_services`;
  - `test_trusted_creators_must_be_short_strings` (each 1–64 characters, at most 10).
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: catalog self_deploy (gated) and self-minting for it`.

### Task K4: Self-deploy job: submit, classify, decide

**Files:**
- Create: `services/keg-config/keg_config/self_deploy.py`
- Modify: `services/keg-config/keg_config/core.py`:
  - add a `self_deploys` table to the schema block (around line 283): `id, service, commit_sha, ticket, created_by, reviewer, classification, state, approval_id, release_id, created, updated`;
  - add job kind `self_deploy`.
- Modify: `services/keg-config/keg_config/server.py` to add the routes.
- Test: `services/keg-config/tests/test_self_deploy.py`

**Interfaces:**
- Consumes: K1 `classify`; K2 `compare` and `fetch_tarball`; K3 settings; K5 `create_approval`; K6 `start_watch`; the existing `Core.build`, `Core.plan` and `Core.deploy`.
- Produces:
  - `POST /api/self-deploys` with body `{service, commit, ticket, reviewer: {verdict: 'pass'|'block', findings: int}}`. It returns `{id, state, classification}`. `state` is one of: `refused`, `awaiting_approval`, `deploying`, `watching`, `live`, `rolled_back`, `rejected`, `frozen`.
  - `GET /api/self-deploys?service=&since=` returns rows without secrets; Bullpen's brief uses it.
  - Auth: a credential minted for that service, or Kevin's admin principal.
- Decision order (code, fixed):
  1. a `reviewer.verdict` of `block` → `refused`;
  2. frozen → `frozen`;
  3. limits (K7) exceeded → `refused` with the limit named;
  4. no live release commit → protected;
  5. compare status not `ahead` → protected;
  6. `classify`;
  7. ticket provenance (K8) untrusted → protected;
  8. routine → build from `fetch_tarball`, then plan, then deploy, then `start_watch`;
  9. otherwise → `create_approval`, and the job stops at `awaiting_approval`.
- The live commit is the `source.revision` of the build job behind the service's latest release. Commit builds record `source.revision = commit`.

- [ ] Step 1: write the tests, using fakes for GitHub, Docker and the approver:
  - `test_routine_commit_deploys_and_starts_watch`;
  - `test_protected_commit_waits_for_approval`;
  - `test_reviewer_block_is_refused`;
  - `test_first_self_deploy_without_base_is_protected`;
  - `test_diverged_commit_is_protected`;
  - `test_frozen_refuses_everything`;
  - `test_minted_credential_for_other_service_is_403`;
  - `test_live_commit_comes_from_release_build_source`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: gated Bullpen self-deploy job`.

### Task K5: Approvals bound to a commit

**Files:**
- Create: `services/keg-config/keg_config/approvals.py`
- Modify: the `core.py` schema to add an `approvals` table: `id, self_deploy_id, service, commit_sha, state ('pending'|'approved'|'rejected'|'superseded'), message_id, created, decided`.
- Test: `services/keg-config/tests/test_approvals.py`

**Interfaces:**
- Produces:
  - `create_approval(core, self_deploy_row, classification, reviewer) -> str`. It supersedes any earlier `pending` approval for the same service, then asks the approver bot (K7) to send the message.
  - `decide(core, approval_id, decision: Literal['approve','reject'], actor: str) -> str`. Approve runs the routine path from K4 step 8 for **that** commit. Reject marks the self-deploy `rejected`.
- Rules:
  - `decide` refuses a non-pending approval.
  - `decide` refuses an approval whose commit is no longer the newest submitted for the service; mark it `superseded`.
  - `actor` must be `keg-approver:<kevin chat id>` or the admin principal.

- [ ] Step 1: write the tests:
  - `test_approve_deploys_exact_commit`;
  - `test_reject_marks_rejected`;
  - `test_approval_for_superseded_commit_is_refused`;
  - `test_double_tap_is_idempotent_refusal`;
  - `test_bot_actor_must_be_kevin`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: commit-bound approvals for protected self-deploys`.

### Task K6: Health watch and automatic rollback

**Files:**
- Create: `services/keg-config/keg_config/health_watch.py`
- Modify: the `core.py` schema to add a `watches` table: `self_deploy_id, service, release_id, previous_release_id, started, deadline, state`. On startup, resume every unfinished watch.
- Test: `services/keg-config/tests/test_health_watch.py`

**Interfaces:**
- Produces:
  - `WATCH_SECONDS = 300`, `PROBE_INTERVAL_SECONDS = 15`;
  - `start_watch(core, self_deploy_id, release_id, previous_release_id) -> None`, which runs in a thread;
  - `probe(core, service) -> ProbeResult(ok: bool, reason: str)`.
- `probe` checks:
  - `/healthz`, `/readyz` and `/readyz?deep=1` each answer 200 on the service's container address and port;
  - `docker inspect` RestartCount is 0.
- On the first failed probe: roll back with the existing rollback path (job kind `rollback` to `previous_release_id`), mark the self-deploy `rolled_back`, and send one approver message.
- At the deadline with every probe passing: mark it `live`.
- Two consecutive `rolled_back` self-deploys for the service set the freeze flag (K7).
- [ ] Step 1: write the tests:
  - `test_all_probes_pass_marks_live`;
  - `test_failed_readyz_rolls_back_to_previous`;
  - `test_restart_count_rolls_back`;
  - `test_two_rollbacks_in_a_row_freeze`;
  - `test_watch_resumes_after_restart`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: 5-minute health watch with automatic rollback`.

### Task K7: Limits, freeze, and the keg-approver bot

**Files:**
- Create: `services/keg-config/keg_config/self_deploy_limits.py`
- Create: `services/keg-config/keg_config/approver_bot.py`
- Modify: the `core.py` schema to add a `self_deploy_state` table: `service PRIMARY KEY, frozen INTEGER, frozen_reason, consecutive_rollbacks`.
- Modify: `server.py` startup to start the bot thread when its vault secrets exist; without them the bot stays off and approvals stay pending.
- Tests:
  - `services/keg-config/tests/test_self_deploy_limits.py`
  - `services/keg-config/tests/test_approver_bot.py`

**Interfaces:**
- Produces:
  - `MAX_ROUTINE_PER_DAY = 6`;
  - `limit_problem(rows, now) -> str | None` (one in flight; none during a watch; at most 6 routine per rolling 24 h);
  - `set_frozen(core, service, frozen: bool, reason: str)`;
  - `ApproverBot(token, owner_chat_id, core, opener)` with:
    - `send_approval(approval, row, classification, reviewer)`;
    - `send_notice(text)`;
    - `send_daily_summary(rows)`;
    - `poll_once()`.
- The approval message contains: ticket, ticket title, diff stat (`files`/`lines`), the rules that fired, up to 10 paths, and the reviewer verdict.
  - Buttons: `Approve` (`appr:<id>:a`), `Reject` (`appr:<id>:r`), and `Show diff` (a URL button to `https://github.com/<repo>/compare/<base>...<head>`).
- The daily summary goes out at 08:00 America/Toronto and lists routine self-deploys from the last 24 h, each with a `Revert` button (`rev:<self_deploy_id>`, which rolls back to that deploy's previous release).
- Commands: `/freeze` and `/unfreeze`. Everything else gets a short help reply.
- Owner gate: `from.id == owner_chat_id` and a private chat, for messages and callbacks alike. Anything else is logged and ignored.
- [ ] Step 1: write the tests:
  - `test_six_routine_then_refused`;
  - `test_one_in_flight`;
  - `test_none_during_watch`;
  - `test_freeze_unfreeze_commands_owner_only`;
  - `test_approval_message_fields_and_buttons`;
  - `test_callback_from_other_chat_ignored`;
  - `test_revert_button_rolls_back`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: self-deploy limits, freeze and keg-approver bot`.

### Task K8: Ticket provenance check

**Files:**
- Create: `services/keg-config/keg_config/provenance.py`
- Test: `services/keg-config/tests/test_provenance.py`

**Interfaces:**
- Produces: `ticket_creator(workbench_url, token, ticket_id, opener) -> str | None` and `is_trusted(creator, trusted_creators) -> bool`.
- The ticket ID must match `^[A-Z]+-\d+$`.
- Keg reads `created_by` with its own Workbench read token, `kv/infra/keg-config/workbench-read-token`. It never trusts a value the request supplies.
- A creator that is unknown, unreachable, or not in `trusted_creators` returns untrusted, and K4 then treats the deploy as protected.
- [ ] Step 1: write the tests:
  - `test_trusted_creator`;
  - `test_untrusted_creator_is_protected`;
  - `test_workbench_down_is_untrusted`;
  - `test_bad_ticket_id_rejected`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: run the full suite; it must pass.
- [ ] Step 5: commit `keg-config: Workbench provenance for self-deploy tickets`.

### Task K9: Kevin's one-time script, docs, and a Keg PR

**Files:**
- Create: `scripts/bullpen-self-deploy-setup.sh` (jonas-config). It must pass shellcheck.
- Modify: `docs/KEG-WORKBENCH-CONTRACT.md` (add self-deploy endpoints and states) and `services/keg-config/README.md`.

The script does the following, in order. Each step prints what it changes, and it stops on the first error:
1. Prints the GitHub step for Kevin: widen the fine-grained token `kv/projects/bullpen/github-token` to the new repos (`keving3ng/kgeng.dev`, `keving3ng/matchamap`, `vivisualdiary/jem`, `keving3ng/keg-discord`, `keving3ng/partiful-api`, `keving3ng/keg-watch`, `keving3ng/tv-but-better`), and waits for Enter.
2. Vault, using `bao` on Jonas as Kevin. Read each value with `read -rs` and never echo it:
   - `kv/infra/keg-approver/telegram-token`;
   - `kv/infra/keg-approver/owner-chat-id`;
   - `kv/infra/keg-config/github-read-token` (read-only contents on `keving3ng/bullpen`);
   - `kv/infra/keg-config/workbench-read-token`;
   - writes policy `keg-config-self-deploy` (read on those four paths) and attaches it to Keg's AppRole.
3. Upgrades the Keg control plane with `scripts/keg install`, using the existing rebuild-and-rollback-tag path.
4. Writes the catalog through the `keg api` (GET, merge, POST, like the earlier `infra57-set-deployers.sh`): for `bullpen`, `deployers: ["bullpen"]` and `self_deploy: {mode: "gated", repo: "keving3ng/bullpen", trusted_creators: [<Kevin's Workbench identity>, "claude-mac", "bullpen-audit"]}`. It then prints the diff of keys.
5. Saves the `keg export` to `services/keg-config/catalog.json` (Kevin commits it).

- [ ] Step 1: write the script, run shellcheck, and dry-run each `keg api` step against a fake `KEG` that echoes (no real calls).
- [ ] Step 2: update the docs.
- [ ] Step 3: commit, push the branch, and open a jonas-config PR for Kevin's review. Kevin runs the script only after it merges.

---

## Part B: Bullpen

### Task B1: `deploy.kind` project schema

**Files:**
- Modify: `src/config.ts`: `ProjectConfig` (line 16) and its zod schema.
- Modify: every consumer of `kegService`, `deployCommand` and `healthUrl`: `src/coordinator/supervisor.ts`, `src/scheduler/heartbeat.ts`, `src/app.ts`, `src/keg-token-presence.ts` callers, and `src/leon/tools.ts` `service_status`.
- Test: `src/config.test.ts`, plus updated existing tests.

**Interfaces:**
- Produces:
```ts
export type ProjectDeploy =
  | { kind: 'keg'; kegService: string; deployCommand: string[] }
  | { kind: 'push' }
  | { kind: 'none' };
export interface ProjectConfig { name: string; workbenchProject: string; repo: string; testCommand: string[]; deploy: ProjectDeploy; healthUrl?: string }
```
- JSON format:
  - `"deploy": {"kind": "keg", "keg_service": "...", "command": [...]}`, `{"kind": "push"}` or `{"kind": "none"}`;
  - `health_url` is optional; `test_command` is required.
  - The old flat form (`keg_service`, `deploy_command`) is rejected with a message naming the new form.
- Consumers:
  - minting, Keg health and Keg presence apply only to `kind: 'keg'`;
  - the heartbeat health-checks `keg` services (BULLPEN-25 path) and `push` services that have a `health_url`;
  - `none` is never health-checked.
- [ ] Step 1: write the tests:
  - `parses keg, push and none`;
  - `keg requires keg_service and command`;
  - `rejects the legacy flat form`;
  - `health_url is optional`;
  - `heartbeat checks push projects with health_url only`;
  - `supervisor mints only for keg projects`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement, and migrate `config/projects.json`'s three existing entries to the new form.
- [ ] Step 4: `npm test`; it must pass.
- [ ] Step 5: commit `Projects: deploy.kind keg|push|none`.

### Task B2: New projects and their test commands

**Files:**
- Modify: `config/projects.json`.
- Other repos (one commit each, pushed to their main; no deploy is needed for a script-only change):
  - add a `test` script where it's missing: `partiful-api` (`npm run build`);
  - `keg-watch` and `tv-but-better`: inspect each repo's language and choose its build or type-check command, and record the choice in that repo's commit;
  - `kegrun` has no git remote: drop it.
  - `jem` (vivisualdiary org) is skipped: Bullpen's GitHub token can't reach it (404). Add it only after Kevin grants that access.
  - The token already covers every other repo here, so widening it is no longer one of Kevin's steps.

**Entries** (Workbench project ids from the spec table):

| name | workbench | repo | test_command | deploy | health_url |
|---|---|---|---|---|---|
| bullpen | bullpen | https://github.com/keving3ng/bullpen.git | ["npm","test"] | keg, service `bullpen`, command `["npm","run","self-deploy"]` | https://bullpen.keglab.dev/healthz |
| kgeng.dev | site | https://github.com/keving3ng/kgeng.dev.git | ["npm","test"] | push | https://kgeng.dev |
| matchamap | map | https://github.com/keving3ng/matchamap.git | ["npm","test"] | push | (none) |
| keg-discord | discord | https://github.com/keving3ng/keg-discord.git | ["npm","test"] | push | (none) |
| partiful-api | partiful | https://github.com/keving3ng/partiful-api.git | ["npm","test"] | none | (none) |
| keg-watch | watch | https://github.com/keving3ng/keg-watch.git | (chosen in this task) | none | (none) |
| tv-but-better | tv | https://github.com/keving3ng/tv-but-better.git | (chosen in this task) | none | (none) |

- `bullpen` is added only with `deploy.kind: 'keg'`. Its coordinator deploys through `npm run self-deploy` (B3), never `keg deploy`.
- `kwant` and `vivoot` aren't added. Each gets a Keg cutover ticket first, per the migration rule in the spec.
- [ ] Step 1: add a test `projects.json lists the spec's projects with valid deploy kinds` that loads the real file through `loadConfig`.
- [ ] Step 2: add the per-repo test scripts and push them.
- [ ] Step 3: edit `projects.json`.
- [ ] Step 4: `npm test`; it must pass.
- [ ] Step 5: commit `Projects: bullpen (gated self-deploy) and push/none projects`.

### Task B3: Self-deploy script with a parallel reviewer pass

**Files:**
- Create: `scripts/self-deploy.ts` (compiled to `dist/scripts/self-deploy.js`) and the `package.json` script `"self-deploy": "node dist/scripts/self-deploy.js"`.
- Create: `src/selfdeploy/reviewer.ts` and `src/selfdeploy/submit.ts`.
- Tests: `src/selfdeploy/reviewer.test.ts`, `src/selfdeploy/submit.test.ts`.

**Interfaces:**
- Produces:
  - `runReviewer(diff: string, ticket: {id: string; title: string; acceptance: string}, run: ClaudeRunner) -> Promise<ReviewVerdict>`, with `ReviewVerdict { verdict: 'pass' | 'block'; findings: { severity: 'critical'|'important'|'minor'; text: string }[] }`. It blocks if any finding is critical or important.
  - `submitSelfDeploy(input: {kegUrl: string; token: string; commit: string; ticket: string; reviewer: ReviewVerdict}, fetchFn) -> Promise<{id: string; state: string}>`.
- The script:
  1. reads `git rev-parse HEAD`, and requires a clean tree and HEAD pushed to `origin/main` (Keg accepts only SHAs on main);
  2. runs `npm test` and `runReviewer` (a fresh `claude -p --output-format json` with the reviewer prompt, given only `git diff <live-commit>..HEAD` and the ticket text) at the same time with `Promise.all`;
  3. exits non-zero if tests fail or the reviewer blocks;
  4. otherwise POSTs to `/api/services/bullpen/self-deploys` (keg-infra contract) with the minted credential from the coordinator environment (`KEG_TOKEN`). The body is `{commit_sha, workbench_task_id, idempotency_key: "<ticket>-<sha>", title, reviewer_verdict, reviewer_summary}`. It prints `{self_deploy_id, state}`. A 409 (`self_deploy_frozen`, `in_flight` or `rate_limited`) exits non-zero with that code as the blocker reason.
- Supervisor: when minting for service `bullpen`, send `workbench_task_id` (the run's ticket), as the contract requires.
- The script is a quality gate. The security gate is Keg.
- Dockerfile: Keg builds Bullpen from a commit tarball (K2), which has no `dist/`. The Dockerfile therefore must:
  - run `npm ci` and `npm test` (tsc and node --test) in a build stage, so Keg reruns the tests in every build, as the spec requires;
  - copy only the built output and production dependencies into the final image.
- Add a test `dockerfile builds from source and runs tests` that reads the Dockerfile and asserts both commands.
- Changing the Dockerfile is a dependency-class change, so the first self-deploy after it needs Kevin's tap. That is expected.
- [ ] Step 1: write the tests:
  - `blocks on critical or important`;
  - `passes on minor only`;
  - `malformed reviewer output blocks`;
  - `submit sends commit, ticket and verdict and never logs the token`;
  - `script refuses a dirty tree or unpushed HEAD` (with a fake git runner).
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: `npm test`; it must pass.
- [ ] Step 5: commit `Self-deploy script: tests and reviewer in parallel, then Keg`.

### Task B4: Self-improvement dispatch rule and deep readiness

**Files:**
- Modify: `src/dispatch-authority.ts` and the Workbench client (the ticket's `created_by`).
- Modify: `src/health.ts` and `src/app.ts`.
- Tests: `src/dispatch-authority.test.ts` (or the nearest existing test file) and `src/health.test.ts`.

**Interfaces:**
- Produces:
  - `SELF_PROJECT = 'bullpen'`;
  - a dispatch refusal `self-improvement tickets need a ticket created by Kevin or the self-audit`, unless `created_by` is in `BULLPEN_SELF_TRUSTED_CREATORS` (a comma-separated env var, default `bullpen-audit`, plus Kevin's identities set in config).
  - `/readyz?deep=1` (keg-infra contract) returns `{ready, started_at, last_scheduler_tick_at, last_poll_ok_at}` in epoch ms. It answers 200 only when the scheduler ticked within 180 s and Telegram polled within 120 s; otherwise 503. Plain `/readyz` is unchanged.
  - Today the router matches the URL exactly, so the query string 404s; match on the pathname instead.
  - Ship this and B3's Dockerfile in a normal deploy before Kevin's script enables gated self-deploy.
- [ ] Step 1: write the tests:
  - `bullpen ticket from an untrusted creator is refused`;
  - `bullpen ticket from bullpen-audit dispatches`;
  - `other projects are unaffected`;
  - `deep readyz needs both recent signals`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: `npm test`; it must pass.
- [ ] Step 5: commit `Self-improvement provenance rule and deep readiness`.

### Task B5: Push-deploy health check, and self-deploys in the brief

**Files:**
- Create: `src/scheduler/push-health.ts`.
- Modify: `src/coordinator/supervisor.ts` (run end for a `push` project), `src/messaging/brief.ts`, and a Keg client method `listSelfDeploys(sinceIso)`, which calls `GET /api/self-deploys` with the minter token.
- Tests: `src/scheduler/push-health.test.ts` and `src/messaging/brief.test.ts`.

**Interfaces:**
- Produces: `checkPushDeploy(project, commit, deps) -> Promise<'healthy'|'unhealthy'|'skipped'>`.
  - After a `done` run on a `push` project that has a `health_url`, it polls every 60 s for up to 15 min.
  - Unhealthy files a P1 Workbench ticket titled `Rollback needed: <project> <short sha>` and sends one `exception` notice. It never reverts.
- Brief line: `Self-deploys (24 h): <n> routine, <n> approved, <n> rolled back`, followed by one line each: `<ticket> <files>f/<lines>l <release short> <watch result>`. Revert buttons stay in keg-approver.
- [ ] Step 1: write the tests:
  - `unhealthy push deploy files one rollback ticket and one notice`;
  - `skipped without health_url`;
  - `brief lists self-deploys with counts`.
- [ ] Step 2: run them and confirm they fail.
- [ ] Step 3: implement.
- [ ] Step 4: `npm test`; it must pass.
- [ ] Step 5: commit `Push-deploy health check and self-deploys in the brief`.

---

## Order and release

1. K1 to K8 in order, on one jonas-config branch.
2. K9 opens the PR.
3. B1 to B5 in order. B1 to B4 can ship before Keg is upgraded: bullpen stays non-dispatchable until the catalog lists it.
4. Each B task is released through Keg as its own release with evidence, like any runtime change.
5. Kevin merges the jonas-config PR and runs `scripts/bullpen-self-deploy-setup.sh` once.
6. Then Leon dispatches a trivial bullpen ticket to prove the routine path end to end, and a protected one to prove the tap.
