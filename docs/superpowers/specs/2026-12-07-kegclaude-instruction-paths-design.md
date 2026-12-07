# Bullpen and kegclaude: managing live agent instructions (BULLPEN-64)

Status: proposal for Kevin's review. Nothing is built, and no build ticket is filed until Kevin approves.

## Summary (the short version for Workbench)

- **Correction to the ticket:** kegclaude is already in `config/projects.json` (6c406ae, BULLPEN-58) as a `docs`
  project (Workbench `agentconfig`, deploy `none`) and as a **protected** project. The question is still open, because
  coordinators **push straight to main** today and Kevin reviews **afterwards**. If he pulls `~/code` before reviewing,
  every agent session loads the unreviewed text.
- **Protected paths (below):** the files any agent session loads (`workspace-router.md`, `conventions.md`,
  `tools.md`, `.claude/**`, and the instruction files the root `CLAUDE.md`/`AGENTS.md` link to). Because
  `workspace-router.md` routes agents to other files, **every Markdown file in kegclaude can be an instruction**.
- **Options compared:** A keep today's push-then-review; B deny the instruction paths outright; C every kegclaude
  change lands on a branch as a pull request that only Kevin can merge; D take kegclaude out.
- **Recommendation: C, plus a small hard deny from B** for files that grant authority (`.claude/**`, root
  instruction files), even on a branch. Until C is built: **D in practice**. Kevin does not approve kegclaude starts in
  keg-stamper, or removes the entry.

## What protects kegclaude today

| Layer | What it does | Gap |
|---|---|---|
| Protected project (`PROTECTED_PROJECTS`) | trusted creator only; Leon cannot edit its tickets; Tess writes no acceptance criteria; **a start needs Kevin's keg-stamper tap** | Kevin approves the *ticket*, not the *text* that results |
| Docs-only check (`src/coordinator/docs-guard.ts`) | after the run, blocks if main changed a non-doc path: dot dirs (`.claude/`), `CLAUDE*`/`AGENTS*`/`CONVENTIONS*` names, non-plain modes | `workspace-router.md`, `tools.md` and any other `.md` pass. The check is **after the push** |
| Protected docs review (`protectedDocsReviewReason`) | any kegclaude run that changed main ends **blocked for Kevin**, naming the paths and the sha range | the change is **already on main**. Bullpen never reverts it. Kevin must not pull until he has reviewed it |
| Prompt "Protected project" section | "change only what the ticket asks, never grant permissions or weaken a safety rule" | prompt text, not authority |
| Docs gap check (`checkDocsGaps`) | reports pushes from outside a run, for example from a leftover coordinator | after the fact, as above |

The coordinator also holds the shared `github-token`, which can push kegclaude's main. Today the only thing between a
bad edit and Kevin's agents is Kevin's habit of reviewing before `git pull`.

## Protected paths in kegclaude

Taken from the ticket and BULLPEN-58. **This run did not read kegclaude's tree** (it works only in Bullpen's repo), so
Kevin should check the list against the repo before anything is built.

| Path | Why it is an instruction |
|---|---|
| `workspace-router.md` | the root `~/code/CLAUDE.md` and `AGENTS.md` link to it. It routes every session to the other files |
| `conventions.md` | loaded by every session, via the router |
| `tools.md` | loaded by every session, via the router. It describes which tools and commands agents may use |
| `.claude/**` | Claude Code settings, hooks, commands, agents and skills: permissions and executable hooks, not text |
| `CLAUDE.md`, `AGENTS.md`, `**/CLAUDE*.md`, `**/AGENTS*.md` (if present in the repo) | read directly by agents |
| any other `.md` the router or the files above link to | one link from the router makes it an instruction, and Bullpen does not track the links |

Two tiers come out of this:

- **Authority-granting** (`.claude/**`, root `CLAUDE.md`/`AGENTS.md`): settings, permissions, hooks and the entry
  point. A coordinator should never change these, even for review. Kevin edits them himself.
- **Instruction text** (`workspace-router.md`, `conventions.md`, `tools.md`, and in practice every other `.md`):
  coordinators may draft changes, and only Kevin's merge may put them on main.

## Options

### A. Keep today's rule (push to main, then block for review)

- **Build:** none.
- **Safety:** after the fact. The text is live on main from the push until Kevin reverts it. A `git pull` in `~/code`
  (or any tool that pulls) loads it into every session, including Bullpen's own coordinators if their image picks it up.
- **Kevin's cost:** he reads a blocked ticket, then a diff on GitHub, and reverts by hand when he does not want it.
- **Verdict:** this protects Kevin only while he remembers not to pull. It does not keep authority in code.

### B. Deny the protected paths outright (per-project denied list)

- **Build:** small. `denied_paths` (BULLPEN-62) already does this for code projects. It runs the coordinator as
  the guarded user with no GitHub credential, checks every changed path before Bullpen pushes, and holds a match as
  `bullpen-held/<ticket>`. The config refuses `denied_paths` on a `docs` project today, so that check would be lifted
  for kegclaude.
- **Safety:** strong for the listed paths, and checked before anything reaches GitHub.
- **Weakness:** the list is never complete. Any `.md` the router links to is an instruction, and a new file plus one
  link in an unlisted file would get around it. Denying every `.md` leaves kegclaude with nothing a coordinator can
  usefully do.
- **Verdict:** right for the authority-granting tier. Too blunt, or too leaky, as the only rule.

### C. Every kegclaude change becomes a pull request that only Kevin merges (recommended)

- **Build:** mostly reuse. Ingredients that exist today:
  - `delivery: {"mode": "pr"}` (BULLPEN-61). Bullpen pushes `bullpen/<ticket id>`, opens the PR and never pushes main.
    GitHub decides the merge through the repo's ruleset.
  - `github_token_secret` (BULLPEN-61). The project gets its own token. PR mode already requires one, because Kevin's
    `github-token` bypasses the ruleset.
  - The guarded run (BULLPEN-62): the coordinator gets no credential at all, and Bullpen pushes the checked commit itself.
  - `denied_paths`: the authority-granting tier from B, refused before the branch is pushed.
- **What changes:**
  1. Config: allow `delivery: pr` and `denied_paths` on a docs project (both are refused today), and **require**
     both for any protected docs project, so kegclaude cannot be configured back to push mode by mistake (startup
     error).
  2. Reuse PR mode's existing review flow. An open PR moves the ticket to `review` with the PR link, and pr-watch
     marks it done when merged or blocked when closed unmerged. Auto-merge can stay on, because the ruleset's Code
     Owner review means GitHub merges only after Kevin approves. For a protected docs project, Bullpen should also
     refuse to treat the PR as delivered unless the ruleset requires that review (read with the project token), so a
     missing ruleset fails closed instead of auto-merging.
  3. The docs-only check runs on the branch commit before the push, not on main after it. The "other refs changed"
     rule ignores the run's own `bullpen/<ticket id>` branch.
  4. On GitHub (Kevin, once): a ruleset on kegclaude's `main` requiring a pull request with Code Owner review, with
     `CODEOWNERS` naming only Kevin, no bypass for the project token, and the project token limited to kegclaude
     with contents and pull request write access.
- **Safety:** main changes only by Kevin's merge, and GitHub enforces that, not Bullpen. Unreviewed text never reaches
  a `git pull`. The authority-granting tier never even reaches a branch. Unlisted or newly linked files are covered,
  because *every* change waits for review.
- **Kevin's cost:** one PR review per kegclaude ticket, on GitHub (from his phone). That is no more work than A, but it
  comes before the change is live instead of after.
- **Residual risk:** Kevin's review is the gate, so a subtle wording change can still pass. The PR body should
  repeat the prompt rule ("no new permissions, no weakened safety rule") as a checklist. Leon must not be able to
  approve or merge, and the project token must not hold approval rights.

### D. kegclaude stays out

- **Build:** remove the entry from `config/projects.json`. `PROTECTED_WORKBENCH_PROJECTS` still matches
  `agentconfig`, so no ticket could be dispatched by mistake.
- **Safety:** total. **Cost:** kegclaude tickets are Kevin's own work again.
- **Verdict:** the right interim state, and the fallback if C is not wanted.

| | A today | B deny list | C PR for Kevin | D out |
|---|---|---|---|---|
| Unreviewed text can reach main | **yes** | yes, for unlisted files | no | no |
| Authority-granting files protected | after the push | before the push | before the push (with B's list) | yes |
| Enforced by | Kevin's habit | Bullpen code | GitHub ruleset + Bullpen code | nothing to enforce |
| Build size | none | small | medium (mostly reuse) | trivial |
| Useful work Bullpen can do | all | little | all, after review | none |

## Recommendation

1. **Now (no build):** treat kegclaude as out. Kevin denies kegclaude starts in keg-stamper, or a one-line
   change removes it from `projects.json` (D).
2. **Build C with B's hard deny** for `.claude/**`, `CLAUDE.md`, `AGENTS.md`, `**/CLAUDE*.md` and `**/AGENTS*.md`
   (adjusted to kegclaude's real tree). Rough tickets: (a) config rules for protected docs projects, meaning PR delivery
   and `denied_paths` required; (b) PR mode for kegclaude that fails closed without the Code Owner ruleset; (c) the docs check on the branch commit before the push, ignoring the run's own branch; (d) OPERATIONS.md, plus
   Kevin's GitHub steps (ruleset, CODEOWNERS, a kegclaude-only token).
3. **Kevin's one-time steps for C:** create the kegclaude-only token as secret `github-token-kegclaude`, add the
   ruleset and CODEOWNERS on kegclaude, and confirm the protected path list against the repo.

## Questions for Kevin

- Is the path list right? Does anything outside `workspace-router.md`'s links get loaded, for example skills under
  `.claude/` or a `commands/` directory?
- Should the authority-granting tier be "never" (B) or "PR, but flagged louder"? The proposal says never.
- Does anything other than your manual `git pull` update `~/code` from kegclaude's main (a cron job, or a Keg or
  Jonas sync)? If so, C matters more, and A is unsafe today.
