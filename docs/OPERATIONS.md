# Bullpen operations

## Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `WORKBENCH_URL` | yes | Workbench base URL |
| `KEG_URL` | yes | Keg base URL, resolved with normal DNS . Also passed to coordinators |
| `BULLPEN_KEG_CLI_REPO` | no | https URL of the jonas-config repo, default `https://github.com/keving3ng/jonas-config.git`. Bullpen keeps it at `repos/jonas-config` and updates it (from a bundle of main Bullpen fetched itself, BULLPEN-62) before each coordinator run; that clone is only a fetch cache (never reset or run from), and each run gets its own detached worktree of `origin/main` at `<run work dir>/jonas-config`. Non-https values are a config error |
| `BAO_ADDR` | yes | OpenBao address, resolved with normal DNS. Leftover IP-override variables from older releases are ignored |
| `BAO_ROLE_ID` | yes | Role id for the secret store |
| `BAO_SECRET_ID_FILE` | yes | Path of the mounted secret-store credential file |
| `TELEGRAM_OWNER_ID` | yes | Kevin's numeric Telegram user id; all other senders are dropped |
| `BULLPEN_GIT_NAME` | yes | Name coordinator commits are authored and committed under (commits are made on Kevin's behalf) |
| `BULLPEN_GIT_EMAIL` | yes | Email coordinator commits are authored and committed under |
| `BULLPEN_DATA_DIR` | no | Data directory, default `/data` |
| `BULLPEN_COORD_UID` / `BULLPEN_COORD_GID` | no (image sets both to `1001`) | Unprivileged uid/gid coordinators and supervisor git run as. Both or neither; integers > 0. Unset = no isolation (local dev): warned on stderr and logged once as `isolation_disabled` |
| `BULLPEN_COORD_SLOT_UID_BASE` | no (image sets `1101`) | BULLPEN-717: first of 16 uids, one per ordinary run (see "One user per run"). Needs `BULLPEN_COORD_UID/GID`; the range may cover no other configured uid. Unset or empty = every ordinary run is the coord user, as before |
| `BULLPEN_GUARDED_COORD_UID` / `BULLPEN_GUARDED_COORD_GID` | no (image sets both to `1002`, user `coordg`) | BULLPEN-62: the dedicated uid/gid `denied_paths` coordinators run as. Both or neither; integers > 0; needs `BULLPEN_COORD_UID/GID` and must share neither its uid nor its gid (startup config error otherwise). Unset: every `denied_paths` dispatch is refused (`guarded_user_missing`, fail closed) |
| `BULLPEN_ALLOW_UNISOLATED` | no | `1` lets Bullpen start as root without a coord user. Without it, root + no `BULLPEN_COORD_UID/GID` refuses to start (exit 1). Never set in production |
| `BULLPEN_TZ` | no | IANA time zone for schedules and pacer bands (never the container TZ), default `America/Toronto`; invalid zone refuses to start |
| `BULLPEN_HEARTBEAT_MINUTES` | no | Minutes between heartbeat turns, one of `5,10,15,20,30,60`, default `30` (distinct from the Workbench lease `HEARTBEAT_MS`) |
| `BULLPEN_ROTATION_WRITES` | no | On by default: the `secret-rotation` job may write the rotation canary (the only secret the vault lets Bullpen write). `0` turns writes off: reminders only, nothing is written. See "Secret age and rotation" |
| `BULLPEN_CANARY_MAX_AGE_DAYS` | no | The rotation canary's max and act-at age in days, default `7`. A positive number (e.g. `14`, `0.5`); anything else is a config error |
| `BULLPEN_BLOG_SCHEDULE` | no | Schedule of the opt-in `blog-draft` job (schedule grammar, `BULLPEN_TZ`), e.g. `days sun 10:00`. Unset or empty: no blog job at all (an existing row is deleted at start). An invalid schedule refuses to start. See "Leon's blog" |
| `BULLPEN_BLOG_PUBLISH_URL` | no | https origin of kgeng.dev (no path), e.g. `https://kgeng.dev`. Unset or empty: `/publish <id>` only records Kevin's approval and nothing is sent Anything but an https origin refuses to start |
| `BULLPEN_BOARDROOM_URL` | no | http(s) base URL of Boardroom. Unset or empty: when the `KEG_URL` host starts with `keg-config.`, the same address with `boardroom.` in its place; otherwise off and every role keeps its built-in model. When on, Bullpen reads `GET /model-settings` there at start and every minute, with no token, and uses those models per role. The last good copy is kept across restarts. Boardroom down never delays a run |
| `BULLPEN_TRUSTED_PROXY` | for the web page | Comma-separated addresses of the reverse proxy in front of the web UI. Unset: the web page is refused to everyone |
| `BULLPEN_WEB_CLIENT_NETS` | no | Comma-separated `address/prefix` networks the web UI may be read from. A built-in default applies. Anything invalid refuses to start |
| `BULLPEN_PROJECTS_FILE` | no | Path of the real projects list; default `$BULLPEN_DATA_DIR/projects.json`. Missing or empty refuses to start |
| `BULLPEN_PUBLIC_URL` | yes | https origin Kevin reaches Bullpen at (no default in the repo). The web UI's address: the only `Host` the web answers and the stream's only `Origin`; `/web` replies with it. Anything but an https origin (no path) refuses to start. See "Web access" |
| `BULLPEN_BLOG_PRIVATE_TERMS` | no | Comma-separated extra terms blog drafts must not contain (case-insensitive; entries trimmed, empty entries ignored) |
| `BULLPEN_PUBLIC_PROJECTS` | no | `all` (every project in `config/projects.json`, including ones added later) or comma-separated Bullpen project names the public office snapshot may name (entries trimmed, empty entries ignored). Default empty: no project is listed and every coordinator shows project `null`. See "Public office snapshot" |
| `BULLPEN_SELF_TRUSTED_CREATORS` | no | Comma-separated extra Workbench `created_by` values trusted for Bullpen self-improvement tickets (and so never "from outside" when dispatching any ticket), beyond the built-in `human`, `claude-mac`, `bullpen-audit` (entries trimmed, empty entries ignored). See "Directives and approvals" |
| `BULLPEN_EXCLUDED_PROJECTS` | no | Comma-separated Workbench project ids, names, repository names or `owner/repo` Bullpen never adds by itself, beyond the built-in `intake`, `workbench-intake`, `jem`, `jem-site`, `stuj` and jonas-config. See "Projects added from Workbench" |
| `BULLPEN_COORD_MEMORY_MB` | no | BULLPEN-70: lowers the cap, in MiB (at least 512, the derived cap's floor; one coordinator alone takes about 250 MB), on the resident memory of all coordinator process trees together. The cap is otherwise the container's memory limit (cgroup `memory.max`, else the host's memory) minus 512 MiB of headroom for Bullpen, never below 512 MiB; a larger value is clamped to that, so it can never switch the cap off. See "Command limits" |
| `BULLPEN_COMMAND_MAX_MINUTES` | no | BULLPEN-70: longest one coordinator command may run, whole minutes `1..120`, default `45` (a self-deploy fits: its tests, the reviewer (at most 15 min) and Keg (at most 15 min)). See "Command limits" |
| `BULLPEN_HEALING` | no | BULLPEN-73: `off` (or `0`) turns the self-check off entirely; `on` (or `1`), empty or unset leaves it on; any other value is a config error. See "Self-healing" |
| `BULLPEN_HEALING_DISABLE` | no | BULLPEN-73: comma-separated conditions the self-check never checks: `memory`, `stalled_run`, `leftovers`, `disk`, `unreachable`, `loop_stalled`, `repeat_failure`. An unknown name is a config error |
| `BULLPEN_HEALING_EXIT_ON_STALL` | no | BULLPEN-73: `1` lets the self-check shut Bullpen down cleanly and exit (code 75) when restarting a stalled Telegram or scheduler loop did not help, so the container restarts. Default off: set it only once the container's restart policy is confirmed to restart on exit |
| `BULLPEN_SCREENSHOTS` | no | `on` lets the live check photograph live pages and send Kevin before and after screenshots. Anything else, or unset (the default): no browser is ever started. The browser runs as its own user and its requests reach only the page's own site; code that escapes it is not network-isolated: see "Independent live check" |
| `BULLPEN_LIVE_CHECK` | no | `on` enables the independent check of a finished change (BULLPEN-90). Anything else, or unset (the default): finished tickets complete without it. See "Independent live check" for what to fix first |
| `BULLPEN_ACT_THEN_TELL` | no | On by default since BULLPEN-163: act-then-tell (BULLPEN-127), see "Act, then tell". `off` (exactly) turns it off: Leon's prompt, tools and questions are unchanged |
| `BULLPEN_INFRA_BRANCHES` | no | exactly `on` adds the `infra` project (jonas-config, side branches only): see "Infra tickets on side branches". Anything else, or unset (the default): unchanged |
| `BULLPEN_TRUSTED_STARTS` | no | `on` turns on Bullpen's half of tap-free starts for trusted-creator tickets (BULLPEN-126): see "Trusted-creator starts". Anything else, or unset (the default): unchanged. Stays off by default (BULLPEN-163): it removes Kevin's start tap |
| `BULLPEN_SCREENSHOT_DIFF_ROUTES` | no | `on` (BULLPEN-148), with screenshots on: the live check also photographs the pages a change's files map to (kgeng.dev `src/pages/*`, vivisualizer `web/src/pages/*`; detail and CMS pages excluded), after the pages the ticket names, at most two in all, under the same guards. Before the run (BULLPEN-154), the pages of any page files the ticket text names (e.g. `web/src/pages/settings.tsx`) are photographed too, within the same cap of two, so those get a before and after pair. A diff page the ticket did not name has no before screenshot and is skipped with a log line. On by default since BULLPEN-163; `off` (exactly): only pages the ticket names |
| `BULLPEN_LIVE_CHECK_PROJECTS` | no | `on` (BULLPEN-147), with `BULLPEN_LIVE_CHECK=on`: the live check applies only to enrolled projects and counts only the proof sources each names in `live_check_proofs` (`release`, `health`, `screenshots`, `health_reasons`, `ui_smoke`; the project's `live_check_proofs` in projects.json wins, else the built-in enrolment, which is vivisualizer with all five). On by default since BULLPEN-163; `off` (exactly): every Keg or push project is checked with `release`, `health` and `screenshots`, as before, plus `health_reasons` and `ui_smoke` only where its enrolment names them (see "Independent live check", step 2). No effect while `BULLPEN_LIVE_CHECK` is off |
| `BULLPEN_API_CREDIT_MONTHLY_USD` | no | BULLPEN-159: monthly cap in dollars on runs billed to the plan's Anthropic API credit (tier 2), default `100`; `0` turns that tier off; a negative or non-numeric value is a config error. See "Usage failover chain" |
| `BULLPEN_API_CREDIT_RESET_DAY` | no | BULLPEN-171: the local day of the month (`1`-`28`, default `1`) the plan's API credit renews. The API-credit cap and its "credit used up" mark count from that day to the day before it next month, in `BULLPEN_TZ` (default: the calendar month). Kevin's credit arrives on the 18th, so production sets `18`. OpenRouter always uses the calendar month. Anything else is a config error |
| `BULLPEN_API_CREDIT_RESERVE_USD` | no | BULLPEN-697: dollars of the API-credit amount that ticket runs never use, kept for essential work (the release reviewer and the essential calls below), default `40`; `0` keeps nothing back. Anthropic only |
| `BULLPEN_API_CREDIT_GRANT_START`, `BULLPEN_API_CREDIT_GRANT_END` | no | BULLPEN-697: the exact ISO instants (with `Z` or an offset) a credit grant runs from and expires. Set both or neither, start first. The spend window is then `[start, end)` with `BULLPEN_API_CREDIT_MONTHLY_USD` as the grant amount; after the end each window is one calendar month from the end instant, same amount. `BULLPEN_API_CREDIT_RESET_DAY` applies only before the start or when unset |
| `BULLPEN_API_CREDIT_KEY_ID` | no | BULLPEN-172: the API-credit key's id in the Console (`apikey_...`, not a secret). With the `anthropic-admin-key` vault secret it switches on the daily check of the ledger against Anthropic's own token counts for that key (see "API-credit spend accuracy"). Unset: no check |
| `BULLPEN_OPENROUTER_MONTHLY_USD` | no | BULLPEN-159: monthly cap in dollars on runs billed to OpenRouter (tier 3), default `25`; `0` turns that tier off. See "Usage failover chain" |
| `BULLPEN_REROUTE` | no | Hand-offs of tickets a run cannot do (BULLPEN-288): `shadow` (default) only records suggestions, `on` also hands off once the accuracy check passes, `off` does neither and takes back unclaimed offers. See "Hand-offs to other agents" |
| `BULLPEN_REROUTE_AGENTS` | no | JSON list of the agents that may take hand-offs. Default `[]`: none. See "Hand-offs to other agents" |
| `BULLPEN_CAPTURE`, `BULLPEN_CREDENTIAL_PROBE`, `BULLPEN_SETUP_TIMING`, `BULLPEN_TICKET_PRIORITY`, `BULLPEN_USAGE_OVERRIDE`, `BULLPEN_RUNTIME_SETTINGS` | no | On by default since BULLPEN-163 (BULLPEN-95, 153, 94, 150, 149, 145); `off` (exactly) turns each off. See each one's section |
| `BULLPEN_DECISION_QUEUE` | no | BULLPEN-174: on by default; `off` (exactly) sends every question and notice as it comes. See "Decision queue" |
| `BULLPEN_CONTAINER_PROJECTS` | no | BULLPEN-527: comma list of projects whose attempts run in agent containers. Default none. See "Agent containers" |
| `BULLPEN_BECKWITH_PROJECTS` | no | BULLPEN-656: projects whose runs may go to the second machine, as a comma list or `all`. Default none. See "The second launcher, beckwith" |
| `BULLPEN_AGENT_BIND` | with containers | The host the agent listener binds, for example `bullpen` (the container's own name), `auto`: the one address of this host's interfaces inside `BULLPEN_AGENT_SOURCES` (loopback only when nothing else matches), or an address range such as `172.27.0.0/16`: the one address of this host inside that range, for when the sources name a proxy alone; none or several stops the start with a message. `0.0.0.0` and `::` are refused |
| `BULLPEN_AGENT_SOURCES` | with containers | Comma list of IP addresses or CIDR ranges that may connect to the agent listener: the TLS proxy only |
| `BULLPEN_AGENT_PORT` | no | Agent listener port, default `8443` |
| `BULLPEN_AGENT_ENDED_RUNS` | no | Comma list of agent run ids whose containers you have confirmed are gone. See "Agent containers" |
| `PORT` | no | Health server port, default `8410` |

There are no defaults pointing at live hosts. A config error or unavailable secret
logs one line to stderr (no secret values) and exits 1.

## Secrets

Credentials come from the secret store. Bullpen uses a Telegram bot token, a Claude OAuth token, GitHub tokens
(a default and optional per-project ones), Keg tokens, optional failover keys (the plan's API credit and OpenRouter), an optional blog publish
secret, a Workbench token and a rotation canary, plus two optional Workbench tokens: `workbench-question-token`
(see "Question check") and `bullpen-release-workbench-token` (see "Release sign-in"). Other names and locations are
deployment configuration and are not listed here. No secret value ever reaches a coordinator beyond what its run needs.


## Managed projects

The real project list is not in this repository. Bullpen reads it from `BULLPEN_PROJECTS_FILE`, or `projects.json` in the data
directory (`/data/projects.json`) when that is unset, and refuses to start if the file is missing or empty (it never falls
back to the example). `config/projects.example.json` shows the shape with made-up entries. The file lists the projects coordinators work on. Each entry has `name`, an optional `kind`,
`workbench_project`, `repo`, `test_command`, an optional `health_url`, an optional `ticket_prefix`, an optional
`delivery`, an optional `github_token_secret`, an optional `denied_paths`, an optional `author`, and `deploy`.
`author` (BULLPEN-375) is `{"name": "...", "email": "..."}`: the identity of every commit Bullpen and the project's
coordinators make in that project's worktree. Unset, they use `BULLPEN_GIT_NAME`/`BULLPEN_GIT_EMAIL`. A name with `<`,
`>` or a control character, an email that is not `local@domain`, or any other key refuses to start. Bullpen's own
release candidates and the jonas-config tool worktree always use the global identity.
`ticket_prefix` is the prefix of the project's Workbench ticket ids (`BULLPEN` in `BULLPEN-51`). It defaults to the upper-cased
`workbench_project`. Leon's `dispatch` refuses a ticket id whose prefix is not the target project's (BULLPEN-51). `deploy` is one of:
- `{"kind": "keg", "keg_service": "...", "command": [...]}`: the coordinator runs `command` with a
  Keg credential minted per run. Without a `health_url` the heartbeat does not check it. The service's Keg catalog entry must list `deployers: ["bullpen"]`.
  No per-project secret is needed.
- `{"kind": "push"}`: merging to main is the deploy (CI or Cloudflare Pages). Nothing is minted.
  When `health_url` is set, the heartbeat checks it.
- `{"kind": "none"}`: a library or other project with no deploy. It is never health-checked. Any `health_url` on it is ignored.

The old flat form (top-level `keg_service` and `deploy_command`) is refused at startup.

`delivery` (BULLPEN-61) is `{"mode": "push"}` (the default when left out: coordinators push main) or `{"mode": "pr"}`.
Any other mode is refused at startup, as is PR mode on a `docs` project, on a `keg` deploy of `bullpen`,
`workbench` or `keg-config`, or without `github_token_secret`. In PR mode the coordinator
pushes only `bullpen/<ticket id>` and opens a pull request to main with `gh pr create`; it never pushes main. A revert
(BULLPEN-619) goes the same way, on the branch `revert/<ticket id>`: the coordinator is told to use it, and when Bullpen
pushes for a `denied_paths` project it uses it if every commit's subject starts `Revert "`. Bullpen itself reverts
nothing on main. Since
BULLPEN-618 neither Bullpen nor a coordinator runs `gh pr merge` or turns on auto-merge: every PR-mode repository is
one Gauntlet gates, and only Gauntlet merges. This also changes what BULLPEN-61 built for jonas-config, which turned on
auto-merge behind its ruleset: a jonas-config PR now stays open until someone merges it. It is not a PR-mode project
today, and GitHub offers no ruleset on that private repository. At the run's end Bullpen reads the PR with the project's GitHub token: it must be this repo's
`bullpen/<ticket id>` (or `revert/<ticket id>`) into main. An open PR blocks the ticket on it (BULLPEN-163; before, it went to
`review`, which Workbench now keeps for Kevin's decisions, BENCH-145): `blocked` with blocker cause `dependency`, reason
`PR <url> is open and not merged yet`, owner `agent`, plus the PR URL as a comment (run row status `review`, a
`pr_watches` row); every heartbeat interval (10 min) Bullpen reads it again. Merged is done (a retroactive completion:
the ticket waiting on its PR holds no claim; evidence is the merge commit and the PR URL); closed unmerged or a failed
check run or commit status is blocked, as a failed run is. A ticket that no longer waits on its PR (any other status,
or blocked for another reason) is not overwritten. A ticket left in `review` by an older Bullpen is still finished
from there; its block sends Workbench's withdrawal `reason`. GitHub not answering is logged once per outage and the PR stays watched; until one check
succeeds, every check still requires the branch and base. A failed Workbench write keeps the watch and is
retried at the next check. When Workbench has refused the write (a 4xx answer other than 408 or 429) for a day, the next
refusal ends the watch: the ticket is blocked for Kevin with the refusal text, and he gets one notice naming the ticket,
also when Workbench refuses that block too (run row `finalize_failed`). An outage never counts as a refusal, and a PR that
waits again starts the day over (BULLPEN-748). A watched PR whose project is no longer a PR-mode project is ended blocked. When a `push`
project's PR merges, its `health_url` gets the same deploy watch as a push-mode done.

Before a run's first attempt Bullpen reads main for commits that name the ticket and lists up to 10 in the brief, each
as in effect, partly removed or removed, so the run checks them and does only what is left (BULLPEN-609). Bullpen
records a delivery receipt only for a commit it can find on main (BULLPEN-614). When the project has a test command and
Bullpen saw no full test run, or the last one it saw did not pass, no delivery is recorded and an `untested_delivery` warn
event is logged (BULLPEN-710). A test run sent to the background counts when it ends, by the exit status Claude Code reports
for it; one that was stopped, never ended, or ran while a file in the checkout was edited does not count (BULLPEN-870). When
the command hides the exit status (`npm test | tail`), Bullpen takes the result only from the run's own log, read after it
ended. The full suite is recognised with a prefix such as `cd`, `CI=1`, `timeout` or `npm ci &&`, and with a commit after it;
any other command around it, or an argument that picks tests, makes the run not a full one. The same rule holds for a pull request that merges after its run
ended: the watch records the merge commit when it sees the merge, also when the deploy is still to run. The ticket holds no
claim then, so that record carries no claim token, and a refusal by Workbench is a `workbench_audit` warn event
(BULLPEN-614). A recorded delivery does not mean the delivered commit was tested: a run's output does not show which tree a pass
covered, and edits or commits after it are not checked.
A run whose work is waiting on data from a run that is going (a measurement, shadow trial or experiment) reports
`blocked` with `waiting` (`check_after`, `metric`, optional `closes_when`), and Bullpen parks the ticket as
`waiting_for_results` with that check date instead of blocking it (BULLPEN-228). A result that needs Kevin, waits for a
release or carries a failed deploy is blocked as before, and so is one Workbench refuses to park.

Gauntlet on a watched PR (BULLPEN-616, BULLPEN-617). Gauntlet's check run cannot be read with a fine-grained token, so
the watch reads its comment on the ticket. A comment counts only when Workbench authenticated its author as
`gauntlet`, it names this repository, PR number and current head commit, and it lists findings. Round 1 findings move
the ticket to Ready for one fix run, once per ticket even if that run opens another PR (BENCH-419), also across restarts; the ordinary starter starts it under the usual
holds, approvals and limits, and its prompt tells it to continue the PR branch, with the findings fenced as untrusted.
Round 2 findings block the ticket. A PR still open and unmerged 24 hours after its watch began blocks the ticket with
owner `user`, and the watch ends; Bullpen merges nothing. A PR that cannot be checked for 24 hours (GitHub or the ticket's comments unreadable) is blocked the
same way. A project with denied paths gets no fix run, and findings on its PR block the ticket.

When a `keg` project's PR merges (BULLPEN-620), the ticket is not done yet: it is blocked with the action of a
deploy-only rerun (see "Deploy-only reruns for merged work") and `deployRetryCommit` set to the merge commit, so the
same sweep moves it to Ready about 15 minutes later and one run deploys `origin/main`, then goes through the live
check where the project is enrolled. Each merge commit is scheduled once, also across restarts. A held, ask-first or
protected ticket is not scheduled: it stays blocked saying the merge is not deployed. A pull request already merged
when the run hands it off is treated the same way. A commit already scheduled, or a ticket granted a deploy in
the last 24 hours, is not scheduled again: it is blocked asking for a check or a manual deploy. A merged
`revert/<ticket id>` pull request is treated like any other merge, so a revert within a day of that ticket's deploy
needs a manual deploy. The scheduled deploy grants one run: dispatch consumes it, after
checking the ticket's labels and holds again. A grant that is over 24 hours old, held or barred is dropped with a
`warn` event (`stage: deploy_only`) and the run is a normal PR run with no Keg credential. A deploy-only run that ends
without deploying (usage limit, requeue, shutdown) is not granted again; deploy that commit by hand. Only a merge
schedules a deploy on such a project: a coordinator's `deploy_pending` report is ignored, and a
`configuration_change_required` from the deploy-only run blocks the ticket for a manual deploy. A failed deploy-only run leaves
the ticket blocked and is not rerun. Only the deploy-only run of a PR-mode `keg` project gets a Keg credential. A merge
that no watched Bullpen pull request made (another author, Dependabot) is not deployed.

"Never pushes main" is checked in code, not only by the ruleset: Bullpen lists main's head (`git ls-remote`, as itself,
with the project's token) before the worktree is prepared and again after the run, on every exit but a lost claim or
shutdown. If main moved, it walks main's first parents back (at most 50) through the GitHub API; every commit must be
the merge commit of a merged pull request into main. Otherwise, or when this cannot be checked, the run is blocked
naming the commits (`warn` event, `stage: pr_main_pushed`). Kevin pushing main during the run blocks it too, by design.
The first head saved for a run (`prBefore`) is the one it is judged by. A run that a restart interrupted gets the same check
when it is recovered, after its container has ended or could not be confirmed ended: a finding blocks the ticket instead of
handing it back, also for a run that was being stopped, and a saved head that is missing or unreadable blocks it as unchecked
(BULLPEN-718).
Every failed check run or commit status blocks the PR, including a check the ruleset does not require.
A fine-grained token cannot read check runs on a private repo (HTTP 403). Bullpen then reads the commit's Actions
runs and their jobs instead (the token needs Actions read), so check runs posted by other GitHub Apps are not seen
there: such a failure does not block the PR unless it is also a commit status.

No two projects may name the same `github_token_secret`.

`github_token_secret` (BULLPEN-61, optional) names a vault secret `github-token-<name>` holding the project's own GitHub
token. When set, the project's coordinators get only that token (`GITHUB_TOKEN`, also used by `gh`), and Bullpen's
git and GitHub calls for the project use it too; other projects keep `github-token` and never receive it.

`denied_paths` (BULLPEN-62, optional) is a list of glob patterns naming paths no agent may change. Patterns match the
whole repository-relative path, case-sensitively, anchored at the root: `**` as a whole segment matches zero or more
directories (a trailing `dir/**` matches any name below, newlines included, and the bare path `dir` itself), `*` and `?` stay within one segment (dot files included), and `CLAUDE.md` alone is only the root file
(`**/CLAUDE.md` is any). A bad pattern, `denied_paths` on a `keg` deploy (it deploys its push during the run) or on a
`docs` project (already limited to documentation) is refused at startup. Unset or empty, nothing changes. When set:
- the coordinator gets no GitHub credential (no `GITHUB_TOKEN`, no credential helper) and a lifecycle that only commits;
  its prompt lists the patterns;
- it runs as the dedicated guarded user (`BULLPEN_GUARDED_COORD_UID/GID`); without it, or without `BULLPEN_COORD_UID/GID`,
  the dispatch is refused (`guarded_user_missing`) before anything is claimed. The guarded user has its own clone and work
  dirs (`${data}/guarded-repos`, 0700), run dir (`run/<run-id>`, owned by it), memory areas (`memory/guarded-projects/<project>`
  and `memory/guarded-shared`, never `memory/shared`) and kill-all; it shares no writable git state with normal coordinators
  or the jonas-config tool cache (a guarded run gets no jonas-config worktree: it has no Keg deploy);
- its clone never sees a token: Bullpen fetches main with the project's token into a fresh bare repository it owns
  (`${data}/guarded-push`), bundles it, copies the bundle into the run dir, and the guarded user sets up its clone and
  worktree from that bundle alone (`origin` names the repo URL, unauthenticated);
- on top of that (defence in depth) a denied_paths run is exclusive: it is refused (`guarded_run_exclusive`) while any
  other run is active, every other dispatch is refused while it is active, and every process of both coordinator users
  is killed before it prepares (a failed kill-all blocks the run) and again at its end;
- after a done run, Bullpen (not the coordinator) writes the worktree's HEAD to a git bundle as the guarded user, then,
  as itself in a fresh bare repository under `${data}/guarded-push` (0700, Bullpen's own), fetches main by URL and the bundle, and lists every path changed by
  any commit between main and that HEAD (`git log --raw --no-renames -m`, so a rename names its old and new path and
  a deletion its old one) plus the net diff;
- any match is not pushed: the commit is kept as branch `bullpen-held/<ticket id>` in the project's guarded clone
  (`${data}/guarded-repos/<project>`), a `warn` event (`stage: denied_paths`) is logged and the ticket is blocked for Kevin
  (`user_input`) naming the matching paths (at most 10, then a count);
- otherwise Bullpen pushes that same checked commit from the fresh repository: to main (push mode; a main that moved
  during the run rejects it and the ticket is blocked, commit kept), or force-pushed to `bullpen/<ticket id>` (PR mode),
  after which Bullpen opens the pull request to main with the project's token; the PR
  is then watched as above;
- blocked or failed runs are never pushed.
Token-bearing git never runs in a directory any coordinator can write (BULLPEN-62). Before every run Bullpen fetches
main of the project (and, for normal runs, of jonas-config) with the token into a fresh bare repository it owns under
`${data}/guarded-push`, bundles it, and copies the bundle into the run dir; the clone (`repos/<project>`,
`guarded-repos/<project>`) and the tool cache (`repos/jonas-config`) are then updated from that bundle by their own
user with no credential (`git init` when missing, `origin` set to the repo URL, main fetched into `origin/main`, and origin's usual fetch refspec, so a plain `git fetch` in a run moves `origin/main`). So
nothing planted in a clone's config (credential helpers, hooks, fsmonitor, proxies or TLS settings, URL rewrites,
includes) ever runs with, sees or redirects a token Bullpen holds. Bullpen's own token-bearing git (those fetches, the
guarded push, `ls-remote`, the docs check) also uses a hardened env as defence in depth: an empty `credential.helper`
first, then only Bullpen's GitHub helper, `core.hooksPath=/dev/null`, `core.fsmonitor=false` and an explicit
`safe.directory`. A normal coordinator's own git (its `fetch`/`push` with its project token, in its clone) gets the same hardened
env through `GIT_CONFIG_*`, with `safe.directory` set to its worktree, so helpers, hooks or fsmonitor another
coordinator planted in the clone never run with or see that token (side effect: repository git hooks never run for
coordinators).
This is defence in depth: GitHub's workflow scope and CODEOWNERS still apply. jonas-config's list
(first approved in INFRA-82) is `INFRA_DENIED_PATHS` in `src/infra-branches.ts`.

`kind` is `code` (the default) or `docs` (BULLPEN-58). A `docs` project is a documentation-only repo:
- its `deploy` must be `{"kind": "none"}`, and `test_command` may be left out (no gate unless the repo has one);
- its coordinator gets the docs lifecycle: documentation only, no invented facts, relative links checked, never a deploy;
- authority is in code. Bullpen runs git as itself (never the coordinator user) for this check:
  - it lists the repo's refs with `git ls-remote <repo URL>` outside any clone at run start (before the worktree is
    prepared) and again after the run;
  - it fetches `main` by URL into a fresh temporary bare repository, never the coordinator-writable shared clone;
  - it walks every commit between the two `main` shas with `git log --raw -m` (merges against each parent), with
    replace objects off, so a non-documentation commit that was pushed and then reverted is still seen.

  On every exit of the run except a lost claim or a shutdown (result, failed attempts, a setup failure, stop or usage
  limit; a lost claim is left to the heartbeat's gap check, and a run interrupted by a shutdown or crash is checked when it is
  recovered, against the refs saved at its start, BULLPEN-718), the result becomes a block, with a `warn`
  event (`stage: docs_violation`), when:
  - a changed path is not documentation. Documentation means `.md`, `.mdx`, `.markdown`, `.txt`, `.rst` or `.adoc`
    anywhere, and images under top-level `docs/` (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`; not SVG, which can embed
    script). It never includes:
    - agent instruction files (names starting `claude`, `agents`, `agent`, `gemini`, `copilot`, `cursor`, `warp`,
      `windsurf`, `cline` or `conventions`, in any case and
      with any extension);
    - anything in a dot directory (`.github/`, `.claude/`) or in a `requirements/` or `constraints/` directory;
    - `.txt` files naming requirements or constraints, and `CMakeLists.txt`;
  - a documentation path is not a plain file (a symlink, submodule or executable mode);
  - any other branch or tag changed during the run (`HEAD`, which follows main, and GitHub's read-only `refs/pull/*`
    are ignored).

  Before the check, Bullpen kills leftover coordinator processes, but only when no other run is active, because
  coordinators share one uid. A process that survives could still push later. So each check stores its after-run
  listing (table `docs_check_base`). Every full heartbeat compares it with the remote for each docs project with no
  active run (`Supervisor.checkDocsGaps`), and so does the project's next docs run at its start (the gap). Each gap
  is reported once: Bullpen itself writes one entry to Kevin's log (kind `rule_fired`, its own ref per check, a compare
  link) and opens no ticket, because an outside change is something to look at, not a fault to fix (BULLPEN-623). Leon is
  woken with a `docs_gap` change (repo text, fenced) only when the change could not be read or that entry failed.
  The base moves when the gap is found, so if that heartbeat's wake fails, the gap stays only as a `warn` event
  (`stage: docs_gap`). The check reads `refs/heads/main` only: both docs repos default to `main`. Gap changes may come from a push outside Bullpen (Kevin's) as well as a leftover coordinator, so they are
  not blamed on the run: non-documentation paths and other refs in the gap get a `warn` event (`stage: docs_gap`)
  and a note in the run's summary or block reason. For a protected docs project, any gap change blocks the run for
  review. An instruction file in the repo that imports a doc file is not tracked.
  Bullpen never reverts anything. If the refs or the diff cannot be read, for example because main was rewritten,
  the run is blocked;
- its tickets are low urgency: dispatch offers and paces them as P3 whatever their own priority, and Tess triages
  docs projects' tickets after every other project's.

The owner's real list sets each project's kind. In outline:
- `keg`: the services Keg runs, Bullpen itself among them (gated self-deploy: see Self-deploy). Auto-dispatch skips a
  Keg project until its Keg catalog entry lists `deployers: ["bullpen"]`. A deploy command such as
  `../<infra repo>/scripts/keg` resolves to the run's own worktree of that repo.
- `push`: sites and libraries published by pushing main.
- `none`: projects Bullpen never deploys, `workbench` (Workbench id `bench`) among them.
- `docs`: `kegclaude` (Workbench id `agentconfig`) and other Markdown-only repos.

BULLPEN-199: Kevin can switch an unprotected docs project to the normal code lifecycle without editing the projects
file. His answer "Let runs there change code" on a blocked ticket of that project is recorded in Bullpen's database
(`project_lifecycles`, src/project-lifecycle.ts) and applied at once and at every start; the ticket goes to Ready.
A protected project (`kegclaude`, see BULLPEN-175) never changes. A switched project with no `test_command` tells
its runs to use the repo's own tests, add tests for what they change, and never reach a real device or live service.
`tv-but-better` was switched this way (Kevin's answer on TV-16, 2026-12-15); it had been docs-only since BULLPEN-58
only because it had no real test gate (its old gate was a Python compile check), not for a device-safety reason.

### Infra tickets on side branches (off by default)

Kevin allowed this on 27 Dec 2026: Bullpen may build jonas-config tickets and push them to side branches. Nothing on this
path merges, pushes main, deploys or runs on Jonas. Code: `src/infra-branches.ts`, `src/coordinator/side-branch.ts`,
`src/coordinator/workflow-triggers.ts`, `src/coordinator/guarded-push.ts`.

**This code is the only guard.** GitHub's free plan cannot hold a token to side branches, so the write token can push
main, and a push to main of `services/caddy/`, `services/manifest.yml`, `services/keg-config/catalog.json` or
`services/verdaccio/` deploys on Jonas.

To turn it on:

1. Make a fine-grained GitHub token for `keving3ng/jonas-config` only, with Contents read and write (Metadata read comes
   with it). Do not grant Workflows, so GitHub itself refuses a pushed workflow change.
2. Store it in OpenBao at `kv/projects/bullpen/github-token-infra-branches`, key `value`.
3. Set `BULLPEN_INFRA_BRANCHES=on` in bullpen's `environment` in `services/keg-config/catalog.json`.

`github-keg-cli-token` (read only) must exist. To turn it off, remove the variable. On or off, Bullpen refuses to start
when `projects.json` holds an entry for infra or jonas-config.

On:

- The `infra` project is a `denied_paths` project (guarded user, no GitHub credential, exclusive: it starts only when no
  other run is active) with no deploy. It is left out of `BULLPEN_PUBLIC_PROJECTS=all` and of the branch sweep.
- An unattended start needs no tap when Workbench authenticated both the creator and the last text editor as `human` or
  `claude-mac`, the ticket is not from outside and no label keeps it for Kevin. Every other infra ticket waits for Kevin's
  approval as before. Holds, pauses, caps and the other brakes apply.
- Without the write token nothing starts (`infra_branch_token_missing`).
- Bullpen reads main with `github-keg-cli-token`. After a done run it pushes `bullpen/<ticket id>` with the write token,
  which is read for that push alone. It opens no pull request and blocks the ticket for Kevin with the compare link.
  Merging is his.
- It replaces that branch only when it is absent or still at the commit Bullpen last recorded pushing
  (`--force-with-lease`). A branch holding anyone else's commit is left alone; delete or rename it to let Bullpen push
  again. The same applies if Bullpen stopped between a push and its record.
- It pushes nothing, and keeps the commit locally, when the commits change a path in the list in `src/infra-branches.ts`
  (`services/openbao/`, `services/github-runners/`, `services/agent-launcher/`, `services/caddy/`, `services/verdaccio/`,
  `services/manifest.yml`, `services/keg-config/catalog.json`, `setup/`, `scripts/`, and keg-config's code, scripts,
  Dockerfile, compose file and protected list, among others)
  or a path with anything but printable ASCII, a dot file or dot directory other than `.gitignore`, `.dockerignore` and
  `.env.example`, or an agent instruction file (names starting `claude`, `agents`, `gemini`, `copilot`, `cursor` and the
  others the docs check knows) at any depth, all matched whatever the letter case, add, change or remove a symlink or submodule, change nothing, or when a workflow in main
  or in the commit could run on a side branch push or pull request. Only `workflow_dispatch`, `schedule` and a `push`
  whose `branches` is exactly `main` count as safe.

Protected projects (BULLPEN-58; `PROTECTED_PROJECTS` in src/dispatch-authority.ts): `bullpen`, `workbench`,
`kegclaude` and `infra`, matched by Bullpen name or by Workbench id (`bullpen`, `bench`, `agentconfig`, `infra`), so
the rule holds even for a renamed or unmanaged entry. Their changes reach Bullpen's own authority: Bullpen deploys
itself, Workbench authorizes Bullpen (creator trust, claims, the Ready queue), kegclaude's Markdown is loaded by
Kevin's agents as instructions, and infra (jonas-config, BULLPEN-375) is the shared server and Keg configuration.
Name the infra entry `infra`, not `jonas-config`: `jonas-config` is the coordinators' tool worktree directory
(src/coordinator/paths.ts) and a project of that name would share its path. For all four:
- dispatch needs a trusted, believable creator (the self-ticket trust rule under "Directives and approvals");
- Leon cannot edit their tickets (closing them is allowed except for security tickets, see "Kevin's answers to ticket
  questions");
- a ticket starts only once Kevin approved it in keg-stamper, or when he asks for it in his own Telegram turn (see
  "Starting protected tickets"); in `bullpen` only, an ordinary ticket from a trusted creator also starts by rule (see
  "Ordinary Bullpen and Workbench tickets");
- Tess's triage may still move their tickets, but never writes acceptance criteria or dependencies into them, because model text
  would reach a coordinator under the creator's trust. Acceptance items an agent cannot verify are listed in her triage
  comment instead of the description (BULLPEN-581), also on a ticket she otherwise leaves as it is. It may still set `work_type` and `complexity` (BULLPEN-244):
  both are bounded values (a fixed list, an integer 1-10), set only when the ticket has none (a work type also over
  Workbench's default `planned`, BULLPEN-282), and nothing on the trusted path reads them. The coordinator prompt never carries either, the model is Opus on a protected project
  whatever the ticket says (decided before complexity is read), and there complexity reaches only the `model_choice` event as a number and the triage wait (a
  ticket with acceptance and a score skips it, but a score from Tess means she already triaged it, and the ticket still
  waits for Kevin's approval to start); work type only drops research and proposals from the shipped list. A change that lets either steer a protected project's dispatch, model or prompt
  must drop the model's value on protected projects first;
- the coordinator prompt adds a "Protected project" section. Workbench: code changes only, never deploy or restart the live
  Workbench, never touch its data, secrets or auth configuration. infra: code and config changes only, never deploy,
  restart or run anything against Jonas or a live host, never touch secrets or the vault, never weaken an approval,
  protected list, allowlist or access rule. kegclaude: change only what the ticket asks, and
  never add text that grants agents permissions or weakens a safety rule. Code cannot check that, so a kegclaude
  run whose main changed at all ends blocked for Kevin's review, whatever the run's own outcome (`blocker_cause:
  user_input`, a `warn` event with `stage: docs_review`). The block names the paths and the sha range, keeps the run's
  own reason, and is never done. A lost claim or a shutdown is not turned into a block (it only gets the event).
Workbench (BULLPEN-65) is managed with three extra limits, because it is Bullpen's authorization source:
- dispatch: the self-ticket trust rule applies to every `bench` ticket (trusted creator, and after Workbench's auth
  cutover one Workbench authenticated), keyed on the Workbench id so a renamed entry is still covered;
- The heartbeat may start ordinary Workbench tickets created by an authenticated `human`, `claude-mac` or
  `codex-mac` once Manta approves the current ticket text (BULLPEN-287). Human-held labels stay out of
  automatic dispatch. An unrelated manual approval can wait while an eligible start is requested.
- Deployment stays with a separate operator. Bullpen cannot mint Workbench deployment credentials.
  A runtime push leaves the ticket blocked with the main commit and an external operator as owner, outside the 24-hour retry sweep. The operator checks scope,
  confirms that the tests and an independent review passed, then builds, plans and releases that revision through
  Manta under Kevin's standing approval of 22 Dec 2026 (BULLPEN-563). Ask Kevin first when the change touches logins,
  secrets, access or approval rules, or deletes data. Re-plan and repeat the review if the scope or image changes.
  Leave a denied or expired plan blocked without retries.
  Record release ID, image, commit, /readyz and behavior evidence before closing, and record the commits it covers with
  `POST /api/live-releases` (a human session, `claude-mac` or `bullpen-release` only; the release job also sends `landed`, the commits on main that name each unfinished ticket and whether that work is still in the released code, which only sets the ticket's progress stage), or tickets waiting on them stay
  blocked. A ticket whose block carries no live condition is not moved by that record: close it by hand. Test and documentation
  changes outside the shipped app can finish after a verified push. The bundled agent loop ships with the app.
Its gate is `npm test` (stdlib unittest plus node). Coordinators never touch Workbench's data or its auth
configuration (`WORKBENCH_AUTH_MODE`, the admin password hash). kegclaude is a docs project, so the docs-only check above also applies, and it never touches the
agent instruction files.

Python projects with dependencies run their tests with `uv`, whose version the image pins. A project whose test
command uses `uv run --locked` fails the gate on a stale `uv.lock`; one without a lock resolves its dependencies at
test time.

Push-deploy health check (BULLPEN-35): after a `done` run on a `push` project with a `health_url`, Bullpen
probes that URL every 60 s for up to 15 minutes in the background. Three failed probes in a row (a non-200
or a network error) make the deploy unhealthy: Bullpen files one P1 Ready ticket
`Rollback needed: <project> <short sha>` (label `push-health`, idempotent per project and commit) and sends one
`exception` notice. The watch never ends on a failed probe: it keeps checking until one passes or three in a row
fail. When it ends on a pass but at least a third of its probes failed, the result is `unstable`: one `exception`
notice gives the count, and no ticket is filed (BULLPEN-853). It never reverts anything. The result is logged as a `health` event
(`source: push_deploy`). A watch in progress is lost if Bullpen restarts.

The morning brief reads Bullpen's self-deploys since the last report with the minter token from Keg's
`GET /api/services/bullpen/self-deploys`. Routine ones are not mentioned (BULLPEN-50); one line
says how many were rolled back, did not go out, or went out but failed the health watch. Nothing is said when all went
fine; when Keg could not be asked the brief says it could not check (BULLPEN-705), and when Keg's newest 50 do not reach
back to the last report it says it could not check the ones before them (BULLPEN-775).
Revert buttons stay in keg-approver.

### Morning brief and weekly digest (BULLPEN-50)

Both are built in code (`src/messaging/brief.ts`, phrases in `src/messaging/plain-words.ts`), short enough
to read on a phone:

1. **Opening line:** `Morning brief: <n> things need you.` or `Morning brief: nothing needs you.`
   (`Weekly digest: …`; the count is of things, so "Approve 2 deploys" counts 2), then one line per need:
   self-deploys waiting for a keg-stamper tap (from the parked runs), tickets blocked with cause
   `user_input` grouped by project and kind (only the gated cause counts, never the reason text; read from
   each ticket's latest event over 30 days, so a block from before the window stays until a later run,
   done or block supersedes it or Workbench reads the ticket as no longer blocked), ticket
   decisions and Tess questions sent below the brief (counted), Leon's other open questions, and
   projects skipped for a missing Keg token. Ticket codes appear only on these lines.
2. **Done since <time>:** one line per project naming the work by ticket title (at most 3, then
   "and N more"); a ticket done in several runs is named once.
3. **Stuck:** other blocked tickets grouped by project and kind of blocker, in plain
   words ("3 tickets, waiting on Keg (…)"). Raw blocker or coordinator text is never shown: each reason is
   sorted into a fixed phrase. A ticket blocked several times is listed once, by its newest reason.
4. **Also:** only when something is off. The brief's `Problem:` line, most serious first and never cut (BULLPEN-724): self-deploys that went wrong, alerts
   held overnight, usage at or above 90% of the 5-hour or 80% of the weekly limit now or at its peak since the last
   brief, triage stuck, stuck tickets (not ones merged and waiting for the release job), and tickets blocked over 3 days
   or past a check. `Broke:` names up to 3 exceptions and failed releases. `Could not check:` names each source that
   could not be read, so a quiet message never stands for an unread one (BULLPEN-705). `Stuck over a day:` (BULLPEN-763)
   counts what Bullpen itself still waits on or retries after 24 h: pull requests not merged, its own update put off,
   weekly reviews put off, deploys waiting for their retry, and work folders kept because their work could not be saved.
   The details name the tickets. Notices, run reports, preflight results and usage rows unsent for over a day are counted
   too, but only as a `warn` event with stage `brief_not_sent_yet` until Kevin approves the line (BULLPEN-776).
   A new table in `src/store/db.ts` must be listed in `src/saved-waits.test.ts` with who reports it (BULLPEN-791).
   The digest: peak usage at or above those levels, overflow spend (when above $0) and the self-audit line.

The brief also says what was published since the last brief (only the documents Bullpen published without review).
Tickets the release job closed count as finished. With the daily newsletter the sent brief is
the one daily message: it gains the "N decisions waiting." line and the Ready button, and is edited in place as the
queue changes (see "Decision queue"). On Sunday the weekly digest is that one message (BULLPEN-582). A brief that
Telegram had not accepted when the next one is built is replaced by it, and the next brief's published, exception,
rework and restart news reaches back to the last brief that was delivered.

A stale wait is dated from the Workbench ticket's own events (BULLPEN-353). A ticket whose events cannot be read is
counted as having no recorded block time. A wait is listed after 3 days, or at once when its check date has passed; one
whose check is planned more than 24 h ahead is left out. The brief's `Problem:` line counts them; its stored details have a "Long waits" section with the tickets, age, next action and last
reason for each group. The report only reads: it never moves or starts a ticket. Timed retries are Workbench's job (see
its `docs/agents.md`).

The stored details also carry a "Dependencies" section (see "Dependency health").

Titles come from the `title` field of `done`/`blocked` events (written since BULLPEN-50); for older events
the runner reads up to 20 titles from Workbench. A ticket with no readable title is counted, not named.
Triage totals, routine self-deploy counts, the Ready count (except on a day nothing ran) and usage
below the thresholds are left out.

### Projects added from Workbench

The file is no longer the whole list. At startup (waiting at most 20 s) and every 5 minutes, every `active` Workbench
project that no file entry names becomes a code project (`src/auto-projects/sync.ts`): `repo` is its `repo_url` as
`https://github.com/<owner>/<repo>.git`, `test_command` is empty (the coordinator runs the repository's own tests),
`deploy` is `{"kind": "none"}` (Bullpen merges to main and never deploys; a repository whose own CI deploys main still
does), and the ticket prefix is the upper-cased Workbench id. File entries always win.

It is added only when the default `github-token` has `permissions.push` on the repository (`GET /repos/<owner>/<repo>`)
and its default branch is `main`. GitHub reports that permission for the token's user, so a fine-grained token may list a
repository it cannot write; the run then fails at its push. Never added: paused or archived projects, `intake`, `jem`, `jem-site` (`Vivisual-Diary/jem-site`) and `stuj` (they deploy on push),
prototypes, jonas-config (Workbench id `infra` or any `jonas-config` repository, always), ids or names in
`BULLPEN_EXCLUDED_PROJECTS` (exclusions ignore case and stray punctuation, and match the id, name, repository name, `owner/repo` and the
`full_name` GitHub returns), a project whose name, ticket prefix or repository a listed project already has, any repository two Workbench projects
claim, a `bullpen`, `workbench`, `kegclaude` or `open-volleyball-analysis` repository under any other Workbench id, protected
projects (they must be in the file), and a
`repo_url` GitHub answers with another `full_name` (a renamed repository).
A Workbench or GitHub outage keeps the current list; nothing is removed until a restart.

Events at `/api/events` (`warn`, actor `project_sync`, text in `note`), each written again only when it changes:
`workbench_project` (added, or why not), `github_reach` (which project repositories the default token can and cannot push
to) and `jonas_config_reach` (it can push to jonas-config: take that access away).

**Held projects.** open-volleyball-analysis is reserved for its own agents. Nothing in it starts by any path (heartbeat,
Leon, typed start, usage override, P0, hand-off), matched by Workbench id `openvball` or a repository named
`open-volleyball-analysis`, also when the file lists it. No label releases a ticket; releasing single tickets is a later
ticket. Claims are not touched. While the repository of a held, excluded or protected Workbench project cannot be
checked, no new project is added.

## Deploy-only reruns for merged work

BULLPEN-321: a coordinator whose commit is on main but whose Keg deploy never released (Keg busy or unreachable, the
command could not run, or a build or deploy job ended as failed; never an approval, permission, policy or
configuration refusal) reports `deploy_failure` with code `deploy_pending` and the full commit. For an unprotected `keg` project (not
a prototype), with the commit confirmed on main and no held or ask-first label, the ticket is blocked with the action
"Bullpen reruns only the deploy, once". After 15 minutes the sweep (src/coordinator/deploy-retry.ts, every 5 minutes)
moves it to Ready, and the next run is told to check the earlier job and the newest release, and to deploy only if the
commit is not live yet. The run starts under the usual gates with its own minted
Keg credential. Its `done` goes through the live check where the project is enrolled (`live_check_proofs`), and the
checker compares the acceptance even when nothing changed during the run. A project that is not enrolled closes on the
run's own evidence, as its other tickets do. One rerun per ticket per 24 hours and per commit; after that the ticket
stays blocked for review. No notice is sent to Kevin. A held ticket (a Bullpen hold or a `hold`/`on-hold` label) waits
for the hold to end. The deploy-only note stays until a run reports a result, and the once-only limit is recorded before
the ticket is moved. Protected, held and prototype runs are not offered this and keep their usual model retry.

## Keg configuration-change waits and the deploy pause

BULLPEN-216: a coordinator whose Keg deploy fails with `configuration_change_required` reports it with
`deploy_failure` and Keg's change request id. Bullpen blocks the ticket on that request (`depends_on`), and the
dependency sweep moves it back to Ready once the request is done; the next run reruns only the deploy, once.

BULLPEN-289: while the newest such request of a project is open, the project's deploys pause
(src/coordinator/deploy-pause.ts). Automatic starts there are refused with `deploy_paused`, and Kevin gets one
notice for the block, not one per ticket. His own start still goes. The pause ends when the request reads done or
cancelled (`deploy_pause` event, state `cleared`). If the request cannot be read, automatic starts stay
refused (`deploy_paused`, "could not read") until a read works, and a `warn` event with `stage: deploy_pause_read`
keeps the error (BULLPEN-760). Only a 404, a request Workbench does not have, lets the project start. Bullpen cannot fix the config drift itself: the
fix is in jonas-config, and Keg's tap-approved catalog proposals do not cover environment names yet. The options
for Kevin are in docs/keg-config-drift-fix.md.

## Workbench's published lists

`test/contracts/workbench.json` is a copy of Workbench's `contract/workbench.json` (BULLPEN-777); `src/workbench-contract.ts`
is the only module that may list ticket status names, and a test compares the two. At start Bullpen reads the
contract hash from Workbench's `/api/meta`. When it differs, or cannot be read, Bullpen records an `error` event with stage
`workbench_contract` and starts anyway. To clear it, copy Workbench's file again, set `WORKBENCH_CONTRACT_HASH` and
any changed list in the module, and release.

## Self-deploy

Bullpen is one of its own managed projects (`bullpen`, Keg service `bullpen`, deploy command
`npm run self-deploy`). It never deploys itself with `keg deploy`: Keg's gated self-deploy is the
security gate, and Bullpen cannot change it. The binding interface is the keg-infra session's
`keg-self-deploy-contract.md`.

Flow for a bullpen ticket:
1. Dispatch gives a bullpen run no Keg credential (BULLPEN-391): its token file is empty, it reads no
   `keg-token-bullpen` and mints nothing. Only the release job mints a self-deploy credential, with
   `workbench_task_id` set to its anchor ticket (below); Keg's provenance refusals apply to that mint.
   Other services' mint requests are unchanged.
   Presence and dispatch count `bullpen` as mintable only when its catalog entry (in `/api/context`)
   lists `deployers: ["bullpen"]` and has `self_deploy.mode: "gated"`.
2. The coordinator implements the ticket, merges and pushes to main, and ends `blocked` on the release
   job (below); it never deploys (BULLPEN-381). The release job runs the running
   version's own self-deploy (`src/release/live-deploy.ts`), never the candidate's (BULLPEN-583). Before anything else it refuses a coordinator run
   (`BULLPEN_RESULT_FILE` set) and any call without the release job's `self-deploy-attempt` value beside
   the Keg token, both held in memory. Both are early errors, not a security boundary: a run controls its env and its run dir. A run holds
   no Keg token (BULLPEN-391); the release job's own token is the one that deploys. Otherwise it:
   - refuses a dirty tree, and a HEAD that is not `origin/main` after `git fetch` (Keg deploys only
     commits on main);
   - reads the minted token from `$KEG_TOKEN_FILE` and never prints it;
   - picks the diff base, so the reviewer sees what Keg classifies (BULLPEN-43), taking the first that is
     an ancestor of HEAD:
     1. the `commit` of Keg's newest bullpen release (`GET /api/services/bullpen/releases`, `items[0]`),
        which is Keg's own base. When the newest release records no commit, the newest one that does is used. If no
        release records one or the releases can't be read, the newest `succeeded` entry
        of `GET /api/services/bullpen/self-deploys?limit=20` is used instead;
     2. only for a first release, the parent of the oldest of the last 50 commits whose message names the
        ticket id, so a multi-commit ticket is reviewed whole. When main holds more than those 50 the release is
        refused before the tests and the reviewer (BULLPEN-775);
     3. only for a first release, `HEAD~1`.
     A first release is one where Keg answers both reads, no release records a commit, and its whole self-deploy history
     (fewer than 20 entries, all readable) holds no success. When neither read names a live commit and it is not a first
     release, the release is refused before the tests and the reviewer ("could not read from Keg which commit is live") and
     the release job tries again later (BULLPEN-718).
     Only self-deploys record a release commit. An admin `keg deploy` writes null, and Keg then classifies
     the next self-deploy as "protected: no base release commit", which needs Kevin's keg-stamper tap
     whatever the diff. So ship bullpen by self-deploy when you can. This diff only feeds the reviewer;
     Keg classifies against its own recorded base;
   - runs `npm test` and a fresh reviewer (`claude -p --output-format json`, no tools, no MCP, in an
     empty temp directory, with only PATH, a temp HOME and config dir, and the Claude credential in
     its env, given only the diff and the ticket text, fenced as untrusted) at the same time. Claude Code does not pass its own
     auth env vars to the tool subprocesses that run this script, so the reviewer's credential comes from
     `$BULLPEN_REVIEWER_AUTH_FILE` (see Reviewer credential below) unless the process env already has one. A test failure or any blocking finding exits 5 without calling Keg.
     BULLPEN-210: each finding uses the shared review-finding format (kegclaude `docs/review-finding-format.md`):
     `title`, `file`, `line`, `reproduce` (a command that shows the problem, or empty), `expected` (what it shows),
     `status` and `blocking`, plus `severity`, `kind` (`security`, `data_loss`, `safety` or `other`) and `ticket`. The
     reviewer has no tools and runs nothing, so Bullpen marks every finding `unverified` whatever it claims, and sets
     `blocking` itself: a `critical` finding blocks, and so does an `important` one of kind `security`, `data_loss` or
     `safety`; the rest is advice. A finding that does not match the format is kept as unverified, never dropped: an
     unreadable severity blocks, and so does an unreadable kind unless the finding is minor. Each is printed
     as `reviewer <severity> [<ticket>] (unverified, <kind>, blocking|not blocking): <file>:<line>: <title> Reproduce: ...`,
     which the release job reads back. No one ran the command, so the tickets that carry it say to read it first;
     BULLPEN-209: the reviewer reads the whole diff. A diff over 150,000 characters is split into parts that fit (a
     ticket's files together when they fit, else file by file, a huge file at hunks), each part is reviewed with the list
     of every changed file, and the findings are joined. When any part could not run or its answer did not parse, the
     review is `not_run` (never `pass` or `minor_only`), and so is a review whose file count differs from
     `git diff --name-only`: it exits 1 without calling Keg, so the release job tries again and then fails the release
     with its tickets still blocked for an agent; Kevin is not asked. The self-deploy record (`reviewed_files`) and the
     release row (`self_releases.reviewed_files`) list the files reviewed;
     BULLPEN-483: each part's prompt also carries the design docs that match it (`src/selfdeploy/design-docs.ts`): the
     sections of `docs/**/*.md` and every `AGENTS.md` that share the most paths, ticket ids, names and rare words with
     the part, at most 60,000 characters, fenced as untrusted. They are read at the diff base, so a change cannot
     rewrite the doc it is judged against. When git cannot read them the script exits 1 and nothing is reviewed;
   - otherwise sends `POST /api/services/bullpen/self-deploys` with `commit_sha`,
     `workbench_task_id` (`$WORKBENCH_TASK_ID`), `idempotency_key` (`<ticket>-<sha>`), `title`
     (`$BULLPEN_TICKET_TITLE`, else the ticket id), `reviewer_verdict` (`pass`, or `minor_only` when
     there were findings that do not block; Keg has no word for important ones, see "What a release tells Kevin") and `reviewer_summary` (at most 500 characters), and prints Keg's
     202 (`{"self_deploy_id": "...", "state": "queued"}`). A synchronous refusal prints Keg's code:
     `self_deploy_frozen`, `self_deploy_in_flight`, `self_deploy_rate_limited` (Manta's own count; Bullpen keeps
     none) and `container_restart_in_progress` (a Keg restart lease is held; BULLPEN-342) exit 4
     (BULLPEN-163: Keg is busy, not the change's fault); `provenance_mismatch` or `self_deploy_not_enabled` exit 1;
   - polls `GET /api/services/bullpen/self-deploys/<id>` every 20 s for up to 15 minutes (Keg's
     build, deploy and 5-minute health watch). A poll that errors is retried at the next interval.

**Reviewer attestation (INFRA-424).** A `pass` or `minor_only` release also carries `reviewer_attestation`
(`src/selfdeploy/reviewer-attestation.ts`; Keg's half is "Reviewer attestation" in jonas-config's
`services/keg-config/SELF-DEPLOY.md`), signed with `kv/infra/keg-reviewer/key`, field `value`. An `objected` release is
not signed, and one the guard below turns into `objected` as it is sent has its attestation removed.

The review process (`src/release/live-deploy-child.ts`) never holds the key or a vault login. It asks the root Bullpen
process that started it, over the fork's IPC channel, to sign the commit and verdict it is about to submit, and gets
back only the verdict, time and signature. The root process signs only the commit of the release in progress, and reads
the key at that moment with its own vault login. No coordinator, candidate test or reviewer `claude` process is given
the key in its env, files or arguments. The trust boundary is that fork: the root process signs whatever verdict the
running version's review process reports for that commit, so that process is trusted code, and so is anything that runs
as root or holds Bullpen's vault login. The reviewer `claude` process of a release runs as root, with no tools.
`npm run self-deploy` run by hand never signs.

**Vault login.** Only Bullpen's own AppRole, `svc-bullpen`, may read the key: jonas-config's
`services/openbao/policies/svc-bullpen.hcl`, beside `agent-bullpen` and `rotate-bullpen`. The `agent-bullpen` AppRole,
which agents elsewhere may hold, is denied it. Bullpen logs in with `BAO_ROLE_ID` and the secret-id in
`BAO_SECRET_ID_FILE`; for `svc-bullpen` that file is `/data/vault/svc-secret-id`, root-owned, mode 0400. The nightly
copy leaves `/data/vault/` out, so after a restore both secret-id files are made again (jonas-config
`runbooks/OPENBAO.md`, "Bullpen's vault login").

When the key cannot be read, the release is sent unsigned and a `warn` event (`stage: reviewer_attestation`) is logged.
Once Keg has verified one signature for Bullpen it requires them, so from then on an unsigned release waits for Kevin's
keg-stamper tap; that includes a rollback of Bullpen to a version older than this one.

Reviewer credential: for the self-deploy project only, the supervisor writes `${data}/run/<runId>/reviewer-auth`
(0600, one line `CLAUDE_CODE_OAUTH_TOKEN=<token>`, `ANTHROPIC_API_KEY=<key>` or `ANTHROPIC_AUTH_TOKEN=<key>`, matching the
auth the run started with: the subscription token, the API-credit key, or the OpenRouter key; with `ANTHROPIC_AUTH_TOKEN`
the reviewer also gets `ANTHROPIC_BASE_URL=https://openrouter.ai/api` and an empty `ANTHROPIC_API_KEY`) and sets `BULLPEN_REVIEWER_AUTH_FILE` to it in the
coordinator env. It is created exclusively and chowned to coord before the run dir is handed over (a planted path or symlink
fails setup), and goes with the run dir at run end, orphan cleanup and restart reconcile. `npm run self-deploy` uses a credential
from its own env first, else reads that file (O_NOFOLLOW, at most 4 KB, exactly one line, an allowed key, a non-empty value),
registers the value with its redactor before starting the reviewer, and never prints it. When neither source has a credential
the failure names both ("neither CLAUDE_CODE_OAUTH_TOKEN nor ANTHROPIC_API_KEY is in the environment, and BULLPEN_REVIEWER_AUTH_FILE is not set").
Other projects get neither the file nor the variable.

   Before the tests and the reviewer run, a deterministic scope check (BULLPEN-109, `src/selfdeploy/scope-check.ts`)
   refuses when Keg's base is not an ancestor of HEAD. BULLPEN-201: Bullpen releases main as a whole, not ticket by
   ticket. When a commit in the range names another ticket of the project that `BULLPEN_SELF_DEPLOY_ALSO` does not
   name, a coordinator's own self-deploy is not refused and nobody is asked: it prints the other tickets' commits and
   ends with exit 6 and `self-deploy handed to the release job: main also carries BULLPEN-x, not live yet: ...`. The
   coordinator reports the wait and the release job (below) ships main with every ticket on it. A coordinator does
   not ship the others itself: its Keg credential names only its own ticket, so Keg could not see that an untrusted
   ticket's work rides along. The release job sets `BULLPEN_SELF_DEPLOY_ALSO` to every other ticket on main.
   After a partial update it also sets `BULLPEN_SELF_DEPLOY_ALREADY_LIVE` to the main commits that update already shipped
   as copies; the check, the reviewer's commit list and the tickets sent to Keg skip those (BULLPEN-741). A hand-off of
   the release job's own run counts as one of its 3 tries for that main commit, then Kevin is told.

   The reviewer sees the whole release diff and a list of its commits, each with the ticket it names. Each finding may
   name the ticket whose commit caused it; when every blocking finding names a ticket of the release, the script prints
   `reviewer blocked tickets: BULLPEN-x, ...` before exiting 5, and the release job holds only those (see "Holding one
   change" below). The reviewer may also mark a correct change `needs_kevin` with a reason (see "Kevin's approval").

   Once a release is live the job records its commits in Workbench (`POST /api/live-releases`, as `bullpen-release`),
   which releases `commit_live` waits, closes `finished_live` ones (BULLPEN-201) and closes the confirmed tickets below. Workbench accepts that only from a
   token issued for exactly `bullpen-release`. If it refuses, Bullpen says so once (`release.unrecorded`) and the
   release still ends; record the commits by hand until the token is fixed.

   **Release sign-in (BULLPEN-506).** Only that recording uses the secret `bullpen-release-workbench-token`. When it
   is missing or empty, Bullpen records with the shared Workbench token and says nothing; when it cannot be read,
   it does the same and logs a `warn` event (`stage: workbench_token`). `scripts/release-signin.sh` creates it: run
   it yourself from a terminal, enter your OpenBao token when it asks, and it mints an exact-scope `bullpen-release`
   Workbench sign-in with `workbench_write` and stores it. Bullpen uses it from its next release.

   Only a `critical` finding, an `important` one about security, data loss or a safety check (BULLPEN-210), a review that
   is `not_run` or failing tests stop a change from shipping. Other `important` findings ship and each is filed as a follow-up ticket; `minor` ones ship and are only recorded as `release_minor_note` events (BULLPEN-535). Releases ship without asking Kevin; the one exception
   is a change the reviewer marks `needs_kevin` (it clearly contradicts a design doc or decision it was shown, or removes a
   safeguard or destroys data that no ticket asked for), submitted as `reviewer_verdict: "objected"`.

   BULLPEN-204: the reviewer lists an acceptance item whose code is there but that no agent can do or check (it needs
   Kevin's data, device or keys, or another repository) under `unreachable`, apart from its findings. Such an item never
   blocks and never asks Kevin. Once Keg accepts the release, the release job files each one as a Ready follow-up linked
   to its ticket, with the reason, and comments one line on that ticket. Its label `unreachable-item` keeps Tess from
   triaging it; `human-step` (Kevin's data, device or keys) or `no-bullpen` (another repository, for a foreground agent)
   keeps Bullpen from starting it. Findings beside it block exactly as above.

3. Keg builds the commit from a GitHub tarball (the Dockerfile runs the tests), classifies the diff,
   and deploys it, unless it must hold it as `pending_approval` for Kevin's tap on keg-stamper: the reviewer verdict is
   `objected`, `not_run` or missing, Keg has no live release commit to compare with, or the commit is not ahead of it.
   The classification is recorded and does not hold a release.
   States: `queued`, `fetching`, `building`, `classified`, `pending_approval`, `deploying`,
   `watching`, then one terminal state: `succeeded`, `rejected`, `rolled_back`, `failed` or
   `superseded`. Keg watches health for 5 minutes (including `/readyz?deep=1`) and rolls back on
   its own. A frozen routine self-deploy ends `failed` with code `self_deploy_frozen`; a deploy whose
   base moved fails with `stale_base`.
4. Done means live and healthy, and Bullpen decides it from Keg, never from the coordinator's word.
   The script prints by exit code (`0` succeeded, `3` waiting for Kevin, `4` Keg busy, `5` tests failed or the reviewer blocked the change, `1` anything else), and
   writes `{"self_deploy_id", "ticket", "commit_sha"}` to `$BULLPEN_SELF_DEPLOY_FILE`
   (`/data/run/<runId>/self-deploy.json`, the run's coord-owned dir on the volume) right after the
   202, before polling. When a bullpen run ends, the supervisor:
   - coordinator `done` with no record: blocked (verification), "no self-deploy recorded";
   - coordinator `done` or `blocked` with a record: reads `GET /api/services/bullpen/self-deploys/<id>`
     with the minter token. The view must name the run's ticket (`workbench_task_id`), the recorded
     `commit_sha`, and a `created_at` at or after the run's start, or the ticket is blocked;
   - `succeeded` with `watch.result == "passed"` and a `release_id`: done with Keg's `release_id`
     and `watch passed` as evidence (for a coordinator `done`; a coordinator `blocked` stays blocked);
     `succeeded` without a passed watch: blocked;
   - `rejected`, `rolled_back`, `failed`, `superseded`: blocked (`verification`) with Keg's code and
     reason (a coordinator `blocked` keeps its own reason);
   - `pending_approval`, a state still in progress, or Keg unreachable: the run is handed to the
     awaiting-deploy lifecycle below instead of being finalized.
   Only the bullpen project may set `blocker_cause` in its result (`user_input`, `verification` or, since
   BENCH-441, `release`; `dependency` from BULLPEN-163 means the same claim); other projects' causes are ignored (verification), and an unknown value never
   invalidates a result. BULLPEN-163: a bullpen run whose commit is on main but did not ship (exit 4: Keg busy, or exit 6:
   since BULLPEN-201 handed to the release job because main carries other tickets) reports `release`: the ticket is blocked with resolution owner
   `agent`, action `ships with next self-deploy`, until the release job below closes it or hands it to Leon. A result's
   `user_action` (numbered steps only Kevin can do) blocks a bullpen ticket with cause `user_input`, owner `user`
   and those steps in the blocker's `user_action`; for other projects the steps are appended to the reason. With a claim,
   Bullpen files the steps as a `hands_on` question instead, with why the run stopped under them (cut with `… (cut)`
   at the 1,000 characters Workbench takes). Steps too long to leave room stay whole in the blocker.
   Every coordinator prompt says a release wait or a step for Kevin is never a reason for review: Kevin's review
   queue is only for a decision he must make, a security-labelled close, or a submitted document (Bullpen submits
   documents that need a decision with `review_reason: proposal_review`, and the rest with `routine: true` and no
   review reason).
5. Awaiting deploy (`src/coordinator/awaiting-deploy.ts`). The row's status is `awaiting_deploy`;
   `runs.self_deploy_id`, `self_deploy_commit` and `self_deploy_since` hold the record and when the
   wait began. The run dir and token file are removed and the coordinator's minted credential is
   revoked at once; the worktree stays and the repo counts as busy. Every supervisor heartbeat
   (10 minutes) Bullpen reads Keg with the minter token:
   - `succeeded`, a failure state, or a view that is not this run's: finished as in step 4;
   - `pending_approval`: the ticket is blocked once with cause `user_input` and
     `self-deploy waiting for Kevin's approval (keg-stamper): <id>` (blocking releases the claim;
     a failed block keeps renewing the claim and is retried), the in-progress clock is cleared,
     and the row waits up to 7 days, then is blocked "self-deploy approval not given in 7 days".
     The morning brief lists each parked self-deploy. Right after the park Bullpen also sends one
     `approval_request` notice (ref `selfdeploy:<id>`): the Workbench title (which the run cannot edit), a
     line saying no verified review result is attached and a link to @KegStampBot. The run's own words are not repeated. When
     that parked self-deploy resolves (succeeded, rejected, rolled back, superseded, given up or failed) the approval
     notice is edited to say so. One short `job_report` note (ref `selfdeploy:<id>:resolved`) also follows when the
     ending asks Kevin to act (BULLPEN-436; an edit does not ring), or when the notice could not be edited. Each ref is sent once ever
     (BULLPEN-56; checked against the `notices` table by kind and ref). After Kevin's tap the ticket is finished when
     Keg decides. Before any write, Bullpen re-reads the ticket and writes only if it is still blocked
     with that exact `user_input` reason; otherwise it logs, writes nothing and ends the row
     `ticket_changed`. When the ticket cannot be read, the row stays `awaiting_deploy`, nothing is written or sent, and
     the next check tries again, also after a restart; only a ticket Workbench no longer has (404) ends the row
     (BULLPEN-732). A blocked ticket cannot be claimed in Workbench, so a done is sent with
     `retroactive_reason` (Workbench's route for completing without a claim, logged as
     `completed_retroactively`);
   - `queued`, `fetching`, `building`, `classified`, `approved`, `deploying`, `watching`: the claim
     is renewed; 2 hours after the in-progress clock started (it restarts at the first in-progress
     view after a park), blocked (`verification`);
   - any other state: blocked (`verification`);
   - Keg or the vault unreachable: retried; an hour after Keg first stopped answering, blocked.
   Finishing writes Workbench, removes the work dir, ends the row and calls the run-end hook.
   After a restart: Keg's deploy replaces the container, so the coordinator usually dies mid-poll.
   On a graceful shutdown the supervisor copies the record onto the row before removing the run dir;
   after a hard kill it reads the file. Startup only marks such a row `awaiting_deploy` (no Keg call,
   so `/healthz` is never held up); the checks start after the HTTP server listens, and
   `stopBackgroundChecks()` stops them (waiting at most the shutdown wait for one in flight) before
   the database closes. Handing a live run to this lifecycle also prunes its memory areas and records
   its usage delta, as a finished run does.
   A bullpen row with no record keeps the plain interrupted behaviour.

**Docs-only or empty-diff bullpen tickets (BULLPEN-78).** These still need a succeeded self-deploy to end
`done` from a run, on purpose. The supervisor decides a bullpen `done` only from Keg (C1 above), never from
the coordinator's word, and "this run changed only docs" or "nothing changed" would be exactly that word: a run
that pushed nothing new and a run whose earlier commit is already on main look the same from the result file,
and Bullpen holds no trusted record of which commits a run made. Relaxing it would let any bullpen run end
`done` with no release. A docs-only change still self-deploys fine (Keg builds the same image; the reviewer
sees the docs diff). When the work is already on main and nothing is left to deploy, the run blocks and Leon
asks Kevin with `ask_kevin` on the ticket: an option such as "Accept as is, close it" closes it in code (see
"Kevin's answers to ticket questions" below), with no run or release.

**Kevin's answers to ticket questions (BULLPEN-66, BULLPEN-78).** Kevin's tap (or exact typed option) on an
`ask_kevin` question tied to a blocked ticket is recorded on the ticket in code (`ticket_decision` event and
a comment). An answer that resolves the blocker moves the ticket to Ready, unless the chosen option plainly
closes it: "close it", "close <ticket id>", "mark done", a bare "close" or "done" end it `done` (blocker
cleared, a code-written `result`, Workbench's `retroactive_reason` route since a blocked ticket has no claim);
"cancel the ticket", "drop the ticket", "won't do", "wontfix", "close it as cancelled/duplicate/obsolete" end it
`cancelled`. Negated or deferred forms ("don't close it", "close it later") and options Leon marked
`keep_blocked` never close. A generic typed approval ("yes BULLPEN-62") never closes: Kevin taps or types the close option itself. The same guards as Ready apply (Kevin's own Telegram turn, managed project, not
human-only, blocker owner agent or user, same blocker as asked, Workbench and kegclaude tickets refused).
Closing is the exception (BULLPEN-574): a closing option also closes `human-step`/`human-only` and protected-project
tickets, and only `security`/`security-core` tickets are refused. The answer is recorded in Workbench as Kevin's
decision to close (approve token and his Telegram id), which Workbench requires to complete a held ticket (BENCH-338).
Leon may also close any managed ticket with `update_ticket` (status `done` or `cancelled` plus a reason), never a
security one; editing protected tickets stays refused. Every close is a `ticket_closed` event and a ticket comment,
and `reopen_ticket` (Kevin's typed message naming the ticket) puts the previous status, blocker and result back; only blocked, ready and needs_spec tickets can be closed, so every close can be undone. Reopening does not re-block
tickets that the close had released.
A Ready ticket is closed on a typed message only when the message asks to close that ticket; "start POUR-1" or "POUR-1 looks
good" does not. When Kevin's word is missing Leon sends one go-ahead button. While it is unanswered, or after he taps
"Leave it", the same question is not sent again for 7 days, unless he names the ticket again himself more than 30
minutes later. A button that did not reach him does not count as asked: Leon is told so and may send it again (BULLPEN-805).
A bare "Cancel" stays a hold answer: it may mean "don't do the proposed thing", not "cancel the ticket".
Leon's `release_blocked_ticket` (Kevin's plain-chat "accept it as is") moves a blocked ticket to Ready only when the
quoted words are themselves a yes ("accept it as is", "go ahead", "release it", "it's fine") and his message has no
question, negation ("won't", "isn't", "can't") or deferral (BULLPEN-422).
Each clause of the option (split at , ; . :) is matched whole, so "Close that gap, then ship" or "Mark done items
and retry" is no close order. An option that speaks of closing but does not plainly close the asked ticket (names
another ticket id, close words inside a longer clause, or shown only in part because the notifier's plainRefs dropped
a "Details:" tail or a path: code acts only on text Kevin saw) is recorded and keeps the ticket blocked; it never
moves it to Ready, and Leon asks again. A cancel sends Workbench a `cancellation`
(`resolution: cancelled`), as triage's "Cancel it" tap does.
Answers recorded before this change are not replayed: a ticket an earlier answer already moved to Ready (BULLPEN-76,
"Accept doc on main, close it") is closed by Kevin in Workbench, or blocks on its next run and Leon asks again
with a close option.

The coordinator gets the ticket text it needs from `BULLPEN_TICKET_TITLE` (at most 120 characters)
and `BULLPEN_TICKET_ACCEPTANCE` (at most 4000), control characters other than newline removed,
which every coordinator run now carries alongside `WORKBENCH_TASK_ID`.
It never calls Workbench.

### Release job (BULLPEN-163)

Bullpen ships what is merged to main without waiting for the ticket that merged it (`src/release/`). After each
heartbeat, and when the last run ends while a release waits for runs (BULLPEN-497), the release job compares main's HEAD (`git ls-remote` with the project token) with the commit of Keg's
newest bullpen release (`GET /api/services/bullpen/releases`, minter token; else the newest succeeded self-deploy).
When they differ (or Keg records none) it:
1. skips while: autonomy is paused (directive #0 revoked with `/revoke 0`, or the bullpen Workbench project paused
   or archived), a release of its own is open (one at a time, row in `self_releases`), a deferred release's
   `retry_after` has not passed, a run of any project is active (BULLPEN-191, below), Keg's self-deploy list shows one in flight (any
   age), the pacer and
   failover (BULLPEN-159) give no Claude credential for an autonomous start (subscription, else API credit; never
   OpenRouter), or a release of this main commit already ended for good. Only a verdict on the change is final: the
   tests failed or the reviewer blocked it (`npm run self-deploy` exit 5), or Keg rejected or rolled back
   it. Such a commit is never retried: the next release waits for main to move. Everything else is passing trouble
   and backs off an hour with no notice: fetching main, Workbench reads, the clone, `npm ci`, minting, Keg unreachable
   or busy, a reviewer outage (exit 1), or Keg ending it `failed` or `superseded` (a superseded commit that is not
   live is submitted again, BULLPEN-751). A commit that defers 3 times for a reason other than Keg being rate limited or busy with another self-deploy is
   recorded final with one notice naming the last error. The tries of a candidate (below) count against main's commit, however many times it is rebuilt (BULLPEN-347). Keg's freeze cannot be read, so a freeze refusal waits 6 h and
   counts toward those 3. Each attempt's release id is served to self-deploy as `self-deploy-attempt`
   (never from env) and added to Keg's idempotency
   key, so a retry is a new request rather than a replay or an `idempotency_conflict`. When the release's tests
   fail, a `deploy` event `release_test_failure` keeps how they ended (memory kill, silence limit, stopped, signal or
   exit code), the files still running or failed and the redacted end of the output, and the refusal names the cause
   (BULLPEN-786);
2. reads the ticket ids (`BULLPEN-<n>`) named by commit subjects since that release (or the last 50 commits when
   there is none), with Bullpen's own git in a fresh bundle of main. A ticket named only by `Revert "..."` commits
   ships but is never closed;
3. picks the anchor. With no trusted ticket (a bullpen ticket from a trusted creator, dispatch's own rule) nothing
   ships and Leon gets one `job_report` per main commit. Otherwise the anchor is the oldest untrusted ticket when the
   release carries one, so Keg records the release as protected (this does not by itself hold it), else
   the oldest trusted ticket. When Keg's list (its newest 50) already has a self-deploy of this commit that Kevin
   rejected or Keg rolled back or shipped, under any ticket, it is never resubmitted: the head is recorded as failed and Kevin hears once.
   Two lists that were cut hold a release (BULLPEN-775): Keg's 50 when none is in flight and they do not reach back 6 hours
   (gate `keg_unread`, error `release_keg_list_cut`), and main's newest 50 commits when Keg's live commit is not on main
   and more exist (error `release_range_unread`);
   The reviewer's ticket text lists every ticket, but only a trusted ticket's title, description and acceptance (redacted,
   control characters removed; 6,000 characters a ticket and 30,000 together, BULLPEN-483), and only when Workbench
   authenticated its last text editor as the creator, `human` or `claude-mac`. That text says what the change is meant
   to do and is never Kevin's approval. His approvals are only the ticket's `decisions` as Workbench recorded them,
   given to the reviewer in their own fence (BULLPEN-652). Only the decisions of the tickets in that release are
   given, each covering only its own ticket, and a ticket that is not trusted, or whose text is not, shows that a
   decision exists without its question. Comments and commit messages are never approvals. Text last
   edited by Bullpen or triage is withheld too, including a triage note and Kevin's Telegram answer that Bullpen folded
   into the acceptance; his decision on such a ticket is listed with its question withheld and approves nothing. Bullpen records his Telegram
   answer to a ticket question as a decision when it is clear: a tapped or typed option, a yes that can mean only one
   choice, a closing order, a plain no, or, in a reply to the question in a project topic, a refusal in his own words
   ("no, keep the guard"), cut at 200 characters. Any other reply in a topic (an unclear one, or one to a question whose
   blocker has since changed) is at most a comment on the ticket, never a decision, and Bullpen's reply says so. He is
   also told when Workbench did not record a decision (BULLPEN-793). Decisions that cannot
   be read are listed as unreadable, never as none. An
   untrusted ticket is named by id only, so its text never reaches the reviewer;
4. checks autonomy again and mints a Keg credential with `workbench_task_id` = the anchor. In
   `${data}/release/<id>` (root-owned) the coord user (the release test user when tested beside runs) clones the bundle into `candidate/repo` and runs `npm ci` and
   `npm test` there; candidate code gets no token and no reviewer credential. Root clones its own copy into `live`
   (in-tree attributes cannot hide a file's contents from the diff), and the running Bullpen reviews that copy with its
   own reviewer and submits to Keg. `claude` runs as root with no tools and no settings files, in a folder under the
   release folder. The review runs in its own process, killed if it has not stopped 10 s after the release is stopped or
   its 45 minutes end, so nothing in a change can stall the service. `BULLPEN_SELF_DEPLOY_ALSO` = the other tickets and `BULLPEN_TICKET_TITLE` = `Ship BULLPEN-a/b/c`.
   Each request also carries `description` (1 to 3 plain sentences from the checked release notes, or every change
   sentence in full; never cut, left out past 3000 characters), `looser_rule` and `ticket_ids` (BULLPEN-600).
   When the reviewer says the change loosens an approval, login, access or secret rule, Kevin gets one Telegram message
   (sent at once, not put in the log) after Keg accepts it; the message holds nothing. It names no ticket, and a reviewer
   sentence that fails the plain-words check is replaced by a fixed one, in the message and in `looser_rule`. A Keg whose self-deploy views
   have a `description` key reports the release and a health-watch rollback itself, so Bullpen then sends neither (nor
   anything for a superseded deploy). The looser-rule message is skipped only when that self-deploy's view echoes the
   same `looser_rule` with a non-empty `description`; the fallback live message also names the rule; a failure Keg does not report still reaches Kevin. A
   change held back for rework is a line in the morning brief, not a message. The brief also lists services Keg
   restarted that recovered on their own (`quiet_restarts` in the self-deploy list, read with `quiet_restarts=shown`,
   which Keg counts as shown to Kevin; no other read sends it). Each is named once, by the last `id` shown.
   Autonomy and the active runs are re-checked every 30 s while it runs; once
   paused, once a run started, or once autonomy could not be read 3 times in a row (BULLPEN-760), the child is aborted
   and the release abandoned (tried again on a later beat). When it
   is tested beside runs ("Testing beside runs" below), a started run aborts it only after the wait for runs is over.
   The credential is revoked when the child exits.
   A revoke Keg did not confirm is tried again on each later beat (event `release_revoke_retry`) until it succeeds or
   the token has expired, 2 hours after the release ended (BULLPEN-367).
   The workspace is removed when the release ends. On the first look after each start, Bullpen also removes any
   `${data}/release/<id>` folder whose row is succeeded, failed or abandoned (BULLPEN-349); other folders stay;
5. follows Keg every minute for up to an hour after Keg accepts it, then on heartbeats (the deploy restarts Bullpen;
   the release's state is in SQLite). A close that is being retried stays on heartbeats. Once the release ends, ready
   work starts without waiting for a heartbeat (BULLPEN-497). On each look: `pending_approval`
   sends Kevin one `approval_request` (ref `selfdeploy:<id>`) listing the tickets; `succeeded` with a passed watch and
   a `release_id` marks each shipped trusted ticket blocked with cause `release`, owner `agent` and action `ships
   with next self-deploy` `done` with a `## Proof` result (Keg release, self-deploy id, commit, health watch) and
   `retroactive_reason`. Review, in-progress and user-owned tickets are left. A close Workbench refuses is tried again
   on the next beats (the release stays open, at most 5 tries), then the stranded tickets are listed in one
   `job_report`; shipped untrusted tickets are listed in another. A failure leaves the tickets and sends one
   `job_report` per main commit. Exit 4 (Keg frozen, rate limited or busy) defers the next try by an hour, or until
   Keg's rate window frees up if that is later. Every deferral holds every head until its time. One exception
   (BULLPEN-364): after `self_deploy_in_flight`, a new head goes ahead as soon as Keg's list shows none in flight. A rate
   limit, a restart lease, a freeze or a lost self-deploy keeps its full wait. A release Keg never accepted before a restart is abandoned silently. One whose self-deploy
   Keg no longer has (404 or 410) is deferred an hour and counts as one of the 3 tries (BULLPEN-347). Any other error while following a release that lasts 2 hours without a good answer
   ends it as failed with one notice saying the outcome is unknown; while Keg itself is down it stays open. A commit naming a ticket Workbench does not have (404) counts as untrusted (id only, never closed) but never names
   the release, since Keg cannot mint for it: the oldest untrusted ticket that exists does (Kevin taps). When every
   ticket that is not trusted is unknown, nothing ships for that commit and Kevin gets one notice with the two ways
   out (fix or recreate the ticket in Workbench and push again, or `keg deploy bullpen` as admin).

The tickets' coordinators leave them `blocked` (cause `release`, action `ships with next self-deploy`) until then.
BENCH-441: a ticket blocked with the earlier cause `dependency` and that action closes the same way. Bullpen writes cause
`release` only when it verified the merge (it saw the commit on main, or pushed it itself); that block's event says
`shipsOnRelease`, and only such a wait is left out of the stuck and failure counts in the brief, the web overview, the
weekly report, the heartbeat and the repeat-failure check. An unverified claim is written with cause `dependency`.
BULLPEN-427: that block also carries Workbench's `finished_live` condition on the commit, once Bullpen saw it on main and
not in the last live release, because Workbench returns an agent-owned block with no condition to Ready after 24 hours
and the finished ticket ran again. Workbench shows a ticket as merged from that condition, so a run whose last full test run
failed gets the same block without it (BULLPEN-614): the release job still ships and closes it, and if no release does
within 24 hours the ticket runs again. A run with no test result Bullpen could read keeps the condition.

BULLPEN-583: nothing closes a released ticket except the live release record, with one exception still open: Workbench's
verified-done path accepts a proof the worker wrote itself. Once a release is live, a judge with no
tools (`src/release/judge.ts`) reads each trusted waiting ticket and the diff of every commit on main that names it,
both fenced as untrusted. It confirms only an exact yes. All of those commits must be live and at least one must be in
this release. What those commits added must still be in the same file at the release head, and what they removed
must still be gone, line for line; if not, or if there is no line or file to check, it is not confirmed. Over-long, binary, dotfile, unreadable, failed or timed-out work is not confirmed. Every
eligible ticket is judged, four at a time, within 5 minutes in all (BULLPEN-729). Never confirmed: a security or held
ticket, a wait Kevin owns, a ticket whose text or labels someone other than its authenticated creator edited last, one
whose work_type an agent changed, and a ticket Kevin has acted on, named in a message or been asked about in Bullpen (a
tap that only approves starting it does not count). Just before the record is sent
those checks run again on fresh ticket state. The confirmed tickets go in the record's `confirmed` field, and Workbench
applies its own gates and reports what closed; it refuses the field from any identity but `bullpen-release`, and the
record is then sent without it. A ticket on hold (a
`hold` or `on-hold` label, or `/hold`) stays where it is.

BULLPEN-845: only the judge's own "not delivered" returns a ticket to Ready, with what is missing as a comment, at most
twice; the third time it goes to Leon, as does a ticket Kevin has since had a say on. A ticket the judge could not judge (unreachable, the ticket could not be read, unreadable reply, out of time, or work not
all live), and a run that reports a commit already live, stay blocked with "Bullpen has a second agent check it against
the live release". The release job judges them again while no release is open, six hours apart, and after five tries
hands them to Leon; that is never recorded as not confirmed. Work the judge cannot read at all, work whose lines are no longer at
the release head, tickets it may not close, and an already live run whose last test run failed go to Leon (cause
`verification`). If Workbench will not take a result five times, Bullpen logs it and stops judging that ticket.

BULLPEN-844: a finished security ticket (or one whose labels cannot be read) is never written done. It is blocked with
the commit named, waiting for a second agent on the Mac to confirm and close it with `agent_close`. If main went live outside the release job, record its commits
by hand (`POST /api/live-releases`), or the tickets parked on them stay blocked.
BULLPEN-869: before the heartbeat starts a Ready ticket, or asks Kevin about starting it, it looks for finished work
(`src/scheduler/finished-work.ts`). Tickets got back to Ready because Workbench returns a block for Leon after 24 hours, and because the
close of a security ticket was refused before BULLPEN-844. A ticket named by a live release goes to the second check
above, and only a named missing part returns it to Ready. If that check left it to Leon, it stays blocked with no end
until someone moves it back. A security ticket that is live, or whose last run reported done but could not be written
(any project), waits for the second agent on the Mac; Bullpen never closes it. A run does start when, since the work went live, the check named
a missing part, Kevin or a reopen sent the ticket back, the release reviewer wants a fix, or a parked ticket was moved
back to Ready; also when the last run said what is left or, for an ordinary ticket, its last test run failed. If
the block cannot be written, the ticket is not started, an `error` event (stage `finished_work`) says why, and the next
beat tries again. Starts by Kevin's tap or by Leon's dispatch do not pass this check.

BULLPEN-201: a live release also takes up a shipped trusted ticket that is blocked (owner agent or Kevin) for one of the
old per-ticket release reasons: the scope refusal (`This release bundles`, `BULLPEN_SELF_DEPLOY_ALSO`), a self-deploy
that waited for Kevin's approval or was superseded, a Keg-busy refusal, or `stale_base`. So the tickets stuck before
whole-main releases leave that block with the first release that carries their commits.

**Release branches (BULLPEN-678).** A release that leaves a change out is not on main, so it needs Manta to accept the
`bullpen-release/<id>` branch from the release job (INFRA-357). Keg's self-deploy list says so with
`release_branch_prefix`; until it does, the job builds and submits no candidate: a refusal fails main's whole release,
sends back the tickets it blames, and nothing ships until a fix lands on main. The two sections below on holding changes
and smaller releases apply only while Keg says it accepts them.
When Keg cannot be read (event `release_branch_support`), that is not taken for a no: the release is deferred with the
same one-hour retry and three-try limit as other passing trouble, and the tickets the refusal named stay held and are
sent back once (BULLPEN-783).

**Tracing a failed test.** With release branches on, a failed test run of a whole-main release is rerun on the failing
test files. If they pass, one ticket is filed and the whole release is deferred and tried again (once for the same
main; after that the smaller releases below are tried). If they fail again and
pass on an earlier commit, the job walks main back to the latest commit that started failing them (20 minutes at most) and holds that
commit's tickets as below. A failure on the live commit too, more than 10 failing files, a build or install failure or
a commit naming no ticket is not traced, and the smaller releases below are tried instead.

**Holding one change (BULLPEN-201, decision 6).** When the release's reviewer pins its block on some of the release's
tickets (every blocking finding names one; `reviewer blocked tickets:` in the output) and they are not all of its
delivered tickets, only their change is held, and main is never rewritten (`src/release/candidate.ts`, Bullpen's own
git in a fresh Bullpen-owned repository, hooks off, no force push):

1. **Candidate.** Bullpen builds a temporary candidate from the last live (healthy) release, Keg's base, by
   cherry-picking main's unreleased commits oldest first, except the held tickets' commits and their dependents. A
   commit that names a held ticket and another ticket holds that other ticket too (inseparable changes stay blocked
   together); a commit that changes a code file under `src/` or `web/` the held work changes, or no longer applies without it (a
   conflict; shared files such as docs, the test budget and the lockfile count only this way), holds
   its tickets too, and the
   candidate is rebuilt from the live release, so no ticket ships in part. A dependency across files (a call to
   a function the held work adds in another file) is caught by the candidate's own tests and review, not held up front. The candidate is pushed to the branch
   `bullpen-release/<id>` (never main) so Keg can build it.
2. **Release of the exact candidate.** The main head's release ends `abandoned` with event `release_held` (blamed and
   held tickets, the candidate, its branch, the findings), and the candidate is released at once as its own release
   row: the workspace's `main` is the candidate, so the release job retests and reviews exactly that commit
   against Keg's base with every gate (tests, reviewer, its `needs_kevin` mark, Keg's own hold rules). Its row
   names and may close only the tickets it carries; a further block on one of them builds a smaller candidate.
3. **Rework.** Each blamed ticket that is trusted and waits on a release goes back to `ready`, and its next run is given
   the findings in its prompt (BULLPEN-433). After 3 such re-runs it is `blocked` (cause `verification`, owner agent)
   with the findings instead. A held ticket that was not blamed keeps waiting for the release. A refusal that fails the
   whole release and names its tickets is handled the same way. Fix it on main, and the next whole-main release reviews it again. BULLPEN-236's
   remediation applies unchanged: findings are stored on the row for Leon, and a repeat files a fix ticket. Kevin gets
   one `job_report`, as news ("Nothing for you to do").
4. **Join.** Once Keg runs the candidate, the next beat pushes one merge commit to main that keeps main's tree
   unchanged (`-s ours`, the candidate as second parent; refused if main moved), so the live release is an ancestor of
   main again, and the candidate's branch is deleted. The join is pushed before tickets are judged and closed, and while
   it fails nothing else is released. A join that adds nothing new is never released by itself, so a rollback of the
   candidate holds until a new commit lands, and the held tickets stay held through it. Branches of candidates that never went live are left in place. The next release then reviews main against the candidate and leaves out the main commits the candidate
   already shipped. A held ticket stays held (its candidate is rebuilt, never reviewed whole) until a commit naming it
   lands after the hold: its rework then ships with anything newer, reviewed whole again.

**A refused release that blames no ticket (BULLPEN-691).** No ticket is changed: each keeps waiting for the release,
so the next good release closes it after the usual second-agent check. The job files one `release-finding` ticket to
fix main as `needs_spec`, so it never starts on its own, once per failure until a release ships. If that filing fails, Kevin is told the update did not go live.

**Reading why it refused (BULLPEN-626).** When the output names no blamed ticket, the job comments on every ticket of
the refused release: the release id, the last output line, any failing test names and the reviewer's findings, all
redacted. When it does name tickets, each one carries the findings: in the note or blocker that sends it back, or in this
same comment when it cannot be sent back (not waiting on the release in Bullpen's own words, already done, an untrusted
creator, a Workbench error; BULLPEN-686). The comment starts `Bullpen release refusal (machine note):`, quotes that output as untrusted, and counts as
neither a cancel request nor a recorded answer. Agents read it there; `GET /api/release-blocks` needs a login.

**A refusal that names no ticket (BULLPEN-424).** A failed test run, or a finding with no ticket, does not stop
everything behind it:

1. **By line.** When every blocking finding gives a file and line, each is placed on the commit that last changed that
   line (`git blame`, unreleased commits only). Those tickets are held as above.
2. **Smaller releases.** Otherwise Bullpen holds the newest ticket and tries the rest, then the newest two, then the
   newest three (at most 3 tries, never every ticket). Each try is a full candidate with its own tests and review.
3. **Nobody is blamed on a guess.** A change held only because it was newest is not sent back and not kept held: the
   next release takes it up again, and if it is the one at fault it is then refused on its own. A ticket the reviewer
   names during a try is held in later tries and sent back.
4. **Ending.** The first candidate that ships ends the search. A busy Keg, a pause or a shutdown stops it and leaves
   main to be tried again; so does main moving. When every try is refused, main's release fails once and the blamed
   tickets go back. A ticket a finding is labelled with, or whose line it names, is held in every try.
5. **Not lost.** Blocking findings that name neither a ticket nor a line are filed as a ticket when a smaller release
   passes. Each ticket held on a guess gets a comment saying so. Known limit: if the oldest change is the bad one, no
   try can pass, and main fails as before.

The release fails whole when the reviewer names every ticket, a blocking finding cannot be attributed, tests fail,
Keg recorded no base (the commits read may be live already), Keg cannot take side branches, no candidate can be built
(a conflict on a commit that names no ticket, a merge commit, everything would be held), or every smaller
release is refused. A candidate that could not be built for a passing reason (a failed git fetch or push) does not fail
main (BULLPEN-515): main is deferred an hour, at most 3 tries, tickets the reviewer named go back at once and stay held
in the retry. If main moved meanwhile, the new main is released without that wait. A candidate asks
the pacer for its own Claude credential, like any release. Main's head ends `abandoned`, so a candidate that cannot go
out now (a pacer denial, Keg busy) leaves main's head to be released again later, as the same candidate (the held
tickets are kept on its row, `held_tickets`, and the retry skips the whole-main review so held work never ships); a candidate refused for good (its
tests, its reviewer, Kevin's rejection, Keg's rollback, even long after; `candidate_of` links it to main's head)
makes main's head final. A retry whose candidate cannot be rebuilt is deferred, never reviewed whole; a candidate
whose only untrusted tickets are unknown to Workbench is not released (as for main). Nested holds (the candidate's own reviewer pins a block on one more ticket) are added to
main's head's `held_tickets` too, and the next main commit starts over. A candidate's record lists
the main commits every live candidate before it shipped too, so chained candidates never ship or name them twice.

**"Close them" (BULLPEN-488).** When a live release leaves tickets open and asks, Kevin's own tap on `Close them` on
that question closes each named ticket as done, in code, if its work is in that release or a later one and was not
reverted. A ticket that is cancelled, claimed, held or labelled security, or that Workbench refuses, stays open and is
named with the reason. Typed replies close nothing this way, and questions asked before this shipped have no release
stored, so a tap on them closes nothing.
BULLPEN-769: at the tap, a ticket Kevin holds (Workbench hold, hold or human-step label, or a blocker that carries his
stop or tap wording) stays open, and Bullpen reads the commit Keg says is live. If that cannot be read, or is not from
this release or a later one, the ticket stays open and the reply says why.
When it could not tell for a passing reason (Keg or Workbench did not answer, or a newer release is still going out),
it sends the question again with new buttons. When Keg's newest release records no commit, an older release's commit counts only if it has the same image;
otherwise nothing closes until a release records a commit.

### Release now: `/ship` (BULLPEN-376)

Kevin's exact `/ship`, typed in his own Telegram chat (the owner gate; never a voice transcript, a forward or a
button tap), asks the release job for a release without waiting for the next 30-minute beat. The request is kept in
`release_now` (one row), so it survives the restart its own release causes. While it is open the job looks every
minute instead of every beat, and:
- every gate still applies: the retry window, autonomy, Keg's readiness, the pacer, and the wait for
  running tickets. `/ship` never stops a running ticket; the release starts at the first look after the last one ends;
- while it waits for running tickets, new automatic starts are held (`holdReason`). Kevin's own starts still go;
- the release itself is unchanged: self-deploy with its tests, reviewer and Keg's gated self-deploy and
  backup. Keg's tap, when it holds a release, is asked for as before, in its own message;
- one status message (ref `release:now:<ms>`) is edited in place as the state changes: what it waits for, that it is
  releasing, that Keg has it. The outcome (live, or why not) is sent as a new message, so it shows below anything Kevin
  typed in the meantime (BULLPEN-687). The request ends then, or once it is
  `RELEASE_WAIT_LIMIT_MS` old and the release's own wait has ended too (the hold lifts and the message names the runs
  still going), or a day after Keg accepted the release.

**`/ship now` (BULLPEN-430)** is the urgent form, under the same owner rule. It opens the same request, or upgrades an open
one, and offers to stop the active runs instead of waiting for them (`src/release/urgent-stop.ts`):
- it first lists the active runs and stops nothing. Kevin confirms by sending a line the list ends with, each one plain
  command to copy: `/ship confirm run-<full run id> ...` with the safe runs, then the same with the runs not known to be
  safe added. Only the lines that apply are shown, and none when no run can be stopped. Ids can be left out of a line.
  Until then the request waits like `/ship`. Only listed runs named in that line are stopped: one that started later
  runs on, and the release waits for it. `/ship now` typed again makes a new list and voids the old one;
- the list is sent, and runs are stopped, only when the release could start at once: main has something to ship that
  names a trusted ticket, no gate above holds it and the reviewer has a Claude credential;
- a stopped run ends as `stopped_for_release`: unpushed commits and uncommitted changes are kept on
  `bullpen-saved/<ticket>-<run>` (or in its work dir, when they cannot be saved there), the ticket goes back to Ready
  with a note, and it is neither a failure nor one of the day's or a prototype's automatic starts. The queue may start
  it again 10 minutes later;
- a run counts as safe to stop only between commands, or while its command is exactly a plain file read, a plain git
  read, or `npm test`, `npm run test`, `npm run lint` or `npm run build` whose script in the checkout's `package.json`
  runs only known check tools in a known form (`tsc -p <path>`, `eslint .`, `vitest run`, `node --test` and the like;
  `CHECK_TOOL` in `src/coordinator/run-commands.ts`), unless it is the project's own deploy command.
  Any other command makes it "not known to be safe": the list shows the run with a warning and up to three of those
  commands, says how much it left out, and names the run only in the second line. Kevin stops it only by sending its id,
  and only for the commands listed then; if it has since started another one, it is stopped once that ends;
- a Claude Code tool other than `Bash` counts as a command, unless it is known to start none (`COMMANDLESS_TOOL_NAMES` in
  `src/coordinator/stream.ts`); one that takes a command, such as `Monitor`, counts as in the background;
- a command in the background or handed to a tool that detaches it (`nohup`, `tmux`, `docker` and the like), a sourced
  file, a package script Bullpen cannot find (also after a `cd`), and any command it cannot read exactly keep the run
  "not known to be safe" after they end, until the run itself ends. It reads only plain words, whole quoted words, and
  `;`, `&`, `|` and `>`: brackets, variables, backslashes, wildcards, shell keywords, `ssh`, `eval` and text given to a
  shell count as unread, and so does a commit message passed through `$(cat <<EOF ...)`;
- a run that has started a recognised deploy or database change (any `psql`, `sqlite3` or migration command), pushed to
  main or set its pull request to merge, or whose finished work is being delivered, is never offered, also after that
  command returned. A push in PR mode is left to end first. A package script is judged by the command behind it, and any
  other script by its name and arguments (`deploy`, `publish`, `rollback`, `release`, `migrat`). A command that Claude
  Code moved to the background still counts as running. A deploy behind another name (`./ship.sh`) is not recognised: it
  shows as "not known to be safe" while its command runs, and not after;
- a restart keeps the urgent request, the list and what was confirmed (BULLPEN-749); a saved list none of whose runs is
  still active is replaced with a new one. Once its release was tried, the request waits like `/ship` and an old list can
  no longer be confirmed: an old confirm line stops nothing and is answered with "Nothing is waiting for your confirmation";
- the release is the ordinary one: tests, the reviewer, Keg's checks, its backup and its tap.

Known limits of that check. In the first five, the run shows as "not known to be safe" while the command runs, and as
safe to stop once it returned:
- a deploy or migration through a tool that is not on the list is not recognised: `firebase deploy`, `turbo run deploy`,
  `go run ./cmd/migrate up`;
- a wrapper that is not on the list can hide a script: `dotenv ./deploy.sh`, `doppler run -- ./deploy.sh`;
- a package runner named by its path can hide a script: `/root/.local/bin/uv run ./deploy.sh`;
- what a script file contains is not read. Text echoed into a script counts only when its own words name a recognised
  deploy or migration; a script written any other way, then run, is judged by its name and arguments alone;
- the lifecycle scripts of `npm install` and `npm ci` are not read, such as `prisma migrate deploy` in `postinstall`;
- a command that only mentions a database tool by name (`cd prisma`, `git add prisma`) makes its run impossible to stop
  until the run itself ends;
- work left running after its command returned is noticed only for `&`, a command Claude Code moved to the background,
  and the detaching tools the check knows (`DETACHERS` in `src/coordinator/shell-words.ts`: `tmux`, `nohup`, `setsid`,
  `at` and similar).

### What a release tells Kevin (BULLPEN-208)

A release tells Keg, and so Kevin, only plain sentences: never ticket codes, paths, file names, commit hashes, code
identifiers or the reviewer's findings. The release job hands self-deploy each ticket's title (trusted
tickets only), its plain summary (the coordinator's `plain`, BULLPEN-80, table `ticket_summaries`) and its commit
subjects in `BULLPEN_RELEASE_PLAIN` (JSON). After the tests and the reviewer pass, `src/selfdeploy/plain-notes.ts`
keeps each summary that is plain already and has a fresh Claude pass (the reviewer's runner: no tools, input fenced)
write the rest, plus one sentence on why the tickets go together. A ticket with nothing Kevin would notice reads
"Behind the scenes: <purpose>". Every written sentence is checked (`plainProblem`: a ticket code, path, file name,
hash, backticks or a camelCase/snake_case identifier fail it) and asked for again up to twice; one still not plain
becomes a fixed "could not be put in plain words" sentence, never the text as written.

Fields added to Keg's `POST /api/services/bullpen/self-deploys` (Keg's half: INFRA-93; to be added to jonas-config's
`services/keg-config/SELF-DEPLOY.md` §3 with the same names):

```json
{"changes": ["<one plain sentence per ticket, in release order>"], "why_together": "<one sentence; only with two or more tickets>"}
```

Keg ignores fields it does not know (`validated_request`), so Bullpen keeps working with a Keg that does not show
them: for such a Keg the request's `title` is plain too (the one sentence, or "N changes: <why together>", 120
characters at most) and `reviewer_summary` carries "Needs your tap: it changes <high-risk areas>, something the reviewer
wants you to judge." (only when the reviewer marked the release `needs_kevin`) followed by the same sentences, cut at
500 characters. When important findings ship with the release, the summary says how many real problems the review found
before those sentences (BULLPEN-483), since `minor_only` alone reads as "only small issues".

The sentences are written into the self-deploy record (`notes`), checked again and stored on the release
(`self_releases.notes`). Bullpen's "waits for your tap" notice and its "update is live and healthy" notice show the
same lines, so Kevin reads the same words before and after. The non-blocking `important` findings of a release Keg
accepted are filed as one Workbench ticket per source ticket in Bullpen's project (`needs_spec`, label
`release-finding`, priority 2, "Linked to BULLPEN-x": the ticket the reviewer named, else the release's anchor), each
finding listed, once per head and set of findings (BULLPEN-695, event `release_finding_filed`). `minor` findings file no ticket and are only recorded as `release_minor_note` events
(BULLPEN-535). Neither goes into a message to Kevin. Blocking findings still go back to the held tickets
as before.

**Refused releases (BULLPEN-236).** When the reviewer refuses a whole-main release, its blocking findings (severity,
the ticket the reviewer named, one line each, redacted) are stored on the release (`self_releases.findings`). Leon
reads them with `self_deploy_status`; a "did not go live" notice to Kevin and the `/ship`
status quote the first three, shortened and without paths or commands (BULLPEN-686). A blocking finding
that already refused an earlier release in the last 14 days (same ticket and the same file it names, else the same
words) is filed once as a fix ticket in Bullpen's project (`ready`, priority 1, label `release-finding`, "Release
blocked twice on BULLPEN-x", event `release_blocker_filed`), instead of waiting for main to move.

### Kevin's approval: the high-risk list (BULLPEN-201)

Bullpen asks for Kevin's approval in two cases. The first: a release changes the code that protects the infra token
or the reviewer key (BULLPEN-649, INFRA-424). `src/selfdeploy/infra-guard.ts` holds the list. A release waits when it
changes:

- one of the guard files: the push and token guards, the release and self-deploy senders, `src/secrets.ts`,
  `src/read-result.ts`, `src/store/redact.ts`, `src/errors.ts`, `src/selfdeploy/reviewer-attestation.ts`,
  `src/release/create.ts`, `src/release/run-as.ts`;
- `package.json`, unless only its `name`, `version`, `description`, `license`, `private`, `engines` or the `test`,
  `test:affected`, `test:linux`, `test:all`, `lint`, `knip`, `self-deploy` or `start` script changed;
- `scripts/build-web.mjs`, `web/tsconfig.json`, any other `package.json`, or anything named `node_modules` or inside one, and any symlink;
- any other file that is not under `src/`, `web/`, `test/`, `scripts/` or `docs/` and is not `eslint.config.mjs`,
  `knip.json`, `LICENSE` or a top-level `*.md`. So `Dockerfile`, `.dockerignore`, `package-lock.json`, `tsconfig.json`,
  `config/`, `keg.json` and any new kind of file wait;
- a source line (not in a test) that names the infra token, `deniedPaths`, `guardedPush`, a release sender, the
  self-deploys path, the reviewer key or its signing, or a vault login;
- a line under `src/selfdeploy/` or `src/release/` that uses the global `fetch`.

A release ships all of main, so one such change holds every ticket in it. Test files are deleted from the built image,
so they are not scanned. This is complete only for what builds the image. It is not complete for `src/`: any code there
runs in the root process and could read the key without naming anything above, including by importing a computed path.
Only the review catches that; holding every source change would hold nearly every release. The live Bullpen checks this
as it submits to Keg, so a release cannot
remove the rule for itself. It compares with both Keg's newest release and the last update that
succeeded, and holds if it does not know both or cannot ask. The second: the reviewer marks the release `needs_kevin` with a reason, because the
change clearly contradicts a documented design or a decision in its ticket, or removes a safeguard or destroys stored
data in a way no ticket asked for. Self-deploy then submits it as `reviewer_verdict: "objected"`, so Keg holds
it for his keg-stamper tap. Everything else ships once the tests and the reviewer pass and Keg's health watch passes,
with Keg's automatic rollback on a failed watch.

Since 25 Dec 2026 touching a path below does not ask Kevin by itself (before, any match was submitted as `objected`).
`src/selfdeploy/risk.ts` (keep the two equal) only names the high-risk areas a release touches: in the recorded review,
and in his approval message when the reviewer or Keg asks for his tap:

| Category | What counts |
| --- | --- |
| security core | `Dockerfile`, `keg.json`, `.github/`, `src/isolation.ts`, `src/coordinator/env.ts`, `src/coordinator/git.ts`, `src/coordinator/guarded-push.ts`, `src/coordinator/denied-paths.ts`, `src/coordinator/guarded-delivery.ts`, `src/coordinator/side-branch.ts`, `src/coordinator/workflow-triggers.ts`, `src/infra-branches.ts`, `src/web/client-gate.ts`, `src/web/host-check.ts`, `src/selfdeploy/`, `src/release/` |
| credential handling | `src/secrets.ts`, `src/secret-shape.ts`, `src/store/redact.ts`, `src/rotation/`, `src/keg-token-presence.ts`, `src/workbench-token.ts`, `src/clients/keg.ts` |
| authority and untrusted content | `src/untrusted.ts`, `src/dispatch-authority.ts`, `src/creator-auth.ts`, `src/trusted-start.ts`, `src/ticket-starts.ts`, `src/scheduler/auto-dispatch.ts`, `src/scheduler/self-start-rule.ts`, `src/scheduler/sensitivity-check.ts`, `src/directives.ts`, `src/owner-router.ts`, `src/telegram.ts`, `src/leon/persona.ts`, `src/coordinator/prompt.ts`, `src/coordinator/supervisor.ts`, `src/config.ts`, `config/projects.json` |
| destructive data migration | an added line in `src/store/db.ts` with `DROP TABLE/COLUMN/INDEX/VIEW/DATABASE/SCHEMA`, `TRUNCATE` or `DELETE FROM` |

Keg's own rules, outside this list (Bullpen cannot change them). Keg holds a release for Kevin's tap only when the
reviewer verdict is `objected`, `not_run` or missing, it has no live release commit to compare with, or the commit is
not ahead of that one. Its classification (protected, dependency, large, opaque; an untrusted ticket creator counts as
protected) is recorded and shown and does not hold a release (Kevin, 25 Dec 2026). Nothing in Bullpen asks Kevin
"release together?" any more: the coordinator prompt and Leon's persona say so.

**Approval rate (BULLPEN-201).** Target: Kevin's approval on 1% or fewer of releases over a rolling 30 days. Every read
of Keg's self-deploy list (the release job's look, the morning brief, the weekly digest) is kept in
`self_deploy_outcomes` (Keg lists only its newest 50; `src/release/approval-rate.ts`). A release is a self-deploy that
reached `deploying` or that Keg held for Kevin; it asked Kevin when he approved or rejected it or it waited for him
(kept even if it later ended superseded). The weekly digest's summary and detail carry one line, e.g. `Releases: 40 in
the last 30 days; 0 needed your approval (0%, within the 1% target).`; over the target it ends `Why Keg asked: 2 large,
1 protected.` from Keg's classification of those releases.

**Waiting for runs (BULLPEN-191).** The restart a release ends in interrupts every run, so a ready release first waits for
the active runs of every project. After 30 minutes it stops those still running (their work is kept and their tickets
requeue), except a run that is delivering or has started a deploy (`release_runs_interrupted` event). A ready release waits (`release_waiting` event) and automatic starts are
refused with `release_waiting` until it is done, in a sprint too (BULLPEN-426); Kevin's own starts still go, and the
release waits for them too. A coordinator is stopped after 2 h (all its attempts together) and Bullpen's own steps after
it (push, deploy wait, live check) normally fit in another hour, so the active runs end within one wait. A wait that
reaches 3 h (a stuck run, Kevin's back-to-back starts, GitHub or Keg unreachable) logs `release_wait_limit` with the
runs still active, and automatic starts go again for one heartbeat before the next wait begins. Once the runs have
ended, a release that gets no Claude credential stops holding. A refused release stops holding at once too, unless
`retryInFlight` says its retry is in flight (the retry is BULLPEN-424; until it is wired in, nothing is). A run Kevin
starts after Keg accepted the release is the one case still interrupted: the restart is Keg's from then on.

**Short tickets during the wait (BULLPEN-675).** For the first 15 minutes of a wait, an automatic start of a ticket of
complexity 2 or less still goes, but only while a run that started before the wait is still active. A ticket with no
complexity counts as long. `/ship now` closes this window. After it, every automatic start is held, so short tickets
cannot keep a release waiting for good.

**Testing beside runs (BULLPEN-675).** With `BULLPEN_RELEASE_TEST_UID/GID` set to a user
that no run uses, the candidate is cloned, installed and tested as that user, and the release does not wait first:
automatic starts and runs go on while it is tested and reviewed. They are held only once the candidate has passed, while
it waits for runs and swaps. With the setting unset it waits for runs before testing, as described above. The image
creates that user, `coordrel` (uid 1009), and sets both. The memory of its processes counts toward the command memory
cap, so run commands are the ones stopped when the total is over it; the guard never stops the release tests.

- The tests need 3 GiB free in the container's cgroup: `memory.max` minus `memory.current`, plus clean file cache
  (`active_file` and `inactive_file` less `file_dirty` and `file_writeback`), which the kernel drops when a process
  needs the memory. With less, or when it cannot be read, a `release_no_test_memory` event gives `freeMiB` (or
  `problem`), and Bullpen looks again every minute while automatic starts go on.
- The one exception to "held only once it passed": after 30 minutes without room, automatic starts are held so that memory
  frees up and the release is not put off for good. That hold ends as soon as there is room, and the candidate is then
  tested beside the remaining runs. If all runs end first, it is tested with starts held. `/ship now` skips the 30 minutes.
- When the tests and review pass, automatic starts are held, the runs are waited for as above (`/ship now` included),
  and then the same process submits the commit it reviewed, with a newly minted Keg credential. The wait does not count
  toward the 45-minute release limit.
- If main moved during the test or the wait, the reviewed commit still ships, and the newer commits go in the next
  release. Manta accepts any commit that is on main.
- If the live release changed, automatic work was paused, Keg is not ready or the runs do not end within 3 h, nothing is
  submitted (`release_swap_dropped`, then `release_abandoned`), the hold lifts, and the next look tests and reviews
  again. No ticket is blamed.
- Processes the tests leave running are killed before the wait, and the tests get their own `TMPDIR`.

Main left unreleased for 2 hours sends Kevin one `release.stuck` notice with the last reason.

## Independent live check (BULLPEN-90, Factory 1)

**Off by default (`BULLPEN_LIVE_CHECK`, exactly `on` enables).** While off, a finished ticket completes as it did
before BULLPEN-90: no checker, no read of main or of the live site before a run, no screenshots, no wait, nothing
blocked by it, and the coordinator prompt is unchanged. The older completion checks (self-deploy record, docs check,
denied paths, pull requests, push health watch) still apply. Fix these before turning it on:

1. Keg's release rows have no `state` and no `commit` for ordinary deploys. Fixed for rows that name their deploy
   job (BULLPEN-134, shipped in #28: `withDeployJob` and `LiveCheckGate.completedRelease` in
   `src/coordinator/live-check.ts`, wired as `deployJob` in `src/app.ts`): the commit and state are read from that
   job (below). A row naming neither still blocks.
2. Push projects here record no GitHub deployments (accept a successful check run or commit status), and some of them
   have no `health_url`.
3. A prototype ticket that only checks something and deploys nothing blocks.
4. The check run later, after a pull request merges, reads Keg with a token Keg refuses.
5. Screenshots (`BULLPEN_SCREENSHOTS`, separate switch): the browser runs as its own user and its requests reach
   only the photographed page, but Chromium's own sandbox cannot start in the container, so code that escapes it is
   not network-isolated. Decide whether that needs a rule outside the container before turning them on.

With it on, the rest of this section applies. A run that changes a live app is not done on its builder's word (`src/coordinator/live-check.ts`). Every `done` of a
code project that deploys (`keg` or `push`, Bullpen's own project and prototypes included) passes this check before
Bullpen writes it; anything else blocks the ticket (cause `verification`, reason starting `Independent live check:`).
It applies to a live run's end, to a bullpen self-deploy Keg finishes later (after Kevin's tap), and to a merged
pull request of a PR-mode project. Docs projects and `none` projects are never checked.

1. **Baseline.** After setup and before the coordinator starts, Bullpen lists main's head (ls-remote, as Bullpen) and,
   when the page may be photographed (below), takes a before screenshot of the live site
   (`${data}/live-check/<runId>/before.png`, root-only; removed when the run ends, kept across a self-deploy wait,
   swept after 8 days).
2. **Live.** The result must name a full 40-character `evidence.commit`. Keg projects: Keg's newest release of the
   service (`GET /api/services/<service>/releases`, `items[0]`, read with the run's Keg token, else the minter
   token) must name that commit with a live state (only `live`, `succeeded`, `success`, `active`, `healthy`,
   `deployed` or `current`; a missing or any other state blocks). Bullpen's own project is tied by its self-deploy
   record instead (ticket, commit, release id, passed watch: see Self-deploy). Push projects: the commit must be on
   main (Bullpen fetches main into a fresh repo it owns and walks from the commit), and GitHub must record a
   production deployment of that exact commit. Only the newest one counts, and its newest status must be `success`
   (or `inactive`: deployed, then replaced), polled every minute for up to 15 minutes
   (`GET /repos/<slug>/deployments?sha=`, the project's own GitHub token). Production means GitHub marks the
   deployment `production_environment`, or its environment is named `production`, `github-pages` or
   `<project> (Production)` (any case). GitHub Pages and most CI deploy actions record these; a push project whose
   deploy records none, or only previews or staging, blocks (BULLPEN-745). Then the
   health URL must answer 2xx. The Keg release fields (`commit`, `state`) are read tolerantly (`commit_sha`,
   `status` too); a release record Bullpen cannot read blocks the ticket. A row with no commit or state (a plain
   `keg deploy`, as vivisualizer's) gets both from the deploy job it names (`GET /api/jobs/<job>`): the job's
   `result.source_commit.commit` when Keg checked it, and `healthy` only when the job `succeeded` with health
   `passed`. A row's own values win; an unreadable job leaves the row as it is, so it blocks (test
   `BULLPEN-134: a vivisualizer-style release row ...` in `src/coordinator/live-check.test.ts`).
   **Two proofs only a project that names them gets (BULLPEN-134; vivisualizer's built-in enrolment names both).**
   `health_reasons`: the health URL's JSON `reasons` list (vivisualizer's /health) is read before the run (kept as
   `health-before.json` in the run's live-check directory) and again after; a reason that was not there before blocks,
   a reason that was (say, a stale Instagram collection) does not. A body with no `reasons` list blocks; with no
   reading from before (it failed, or the check runs later from a merged pull request), any reason blocks. The health
   URL must answer 2xx for this proof too.
   `ui_smoke`: the commit's `ui-smoke` CI job (check run of that name, or the Actions job of that name when check
   runs answer 403) must have passed and its `ui-smoke`
   artifact (screenshots of every route at two widths, and `report.json`) must still be kept, polled like a push
   deploy (every minute, up to 15 minutes; the newest run of the job decides, a failed one blocks at once, and a
   GitHub server error or timeout is retried until the deadline; a refusal such as 401, 403 or 404 blocks at once). The
   kept `ui-smoke` artifacts are read newest first, page by page, until both pictures are found, and the before is taken from branch `main`. This wait starts after the push deploy wait, so one check
   of a push project with both can take about 30 minutes. Read with the project's own GitHub token,
   which needs Actions read. The pass note links that artifact as the after and main's previous kept one as the
   before. Bullpen does not download them or send them to Kevin.
   **Two exceptions, where no checker can read the page.** A **prototype** has no `health_url` and containers cannot
   reach its address, so Keg's own release health is the check: Keg's health in the prototype's record
   (`GET /api/prototypes`) must be `ok` and be of the service's newest release, and that release must name the run's
   commit or, when Keg names none (it names one only for self-deploys and rollbacks), have been made during the run.
   **Bullpen's own project** passes on the self-deploy record plus the health URL: its page refuses containers
   (see Web access), so a checker would only ever see 403. Neither gets a checker or screenshots, and the pass note
   says the acceptance was not compared with the page.
3. **Checker.** Unless every path the run's commits changed on main (base..commit, as in the docs check) is
   documentation (`isDocPath`) or test-only (under a top-level `test/`, `tests/` or `__tests__/`, any `__tests__/` or
   `__snapshots__/`, or files such as `*.test.ts`, `*.spec.tsx`, `test_*.py`, `*.snap`; never `fixtures/`, `spec/` or
   `e2e/` under the source, which may ship), a separate checker runs: a fresh SDK query on
   `claude-opus-5-6` at medium effort (BULLPEN-173; at most 30 turns, 10 minutes) with no built-in tools, no settings, no session, no repo and
   no write access anywhere. Its only tools are `fetch_live` (an anonymous GET of a path on the project's live origin,
   the origin of its `health_url`; redirects not followed, at most 25 fetches, body fenced as untrusted and redacted)
   and `submit_check` (each criterion `met`, `not_met` or `not_observable`, plus `visible_change`). Any `not_met`
   blocks. A checker that cannot start, errors, times out, submits nothing, or submits without fetching anything is
   an error and blocks, never a pass. A pass needs at least one criterion seen `met`: when none could be seen on the
   live site, the ticket is blocked with cause `user_input` for Kevin to decide. An unknown path list or an empty change always runs the checker. A project
   with no `health_url` cannot be checked, so its dones block until one is set.
4. **Screenshots (off by default).** Only with `BULLPEN_SCREENSHOTS=on`. Kevin chose to sandbox the browser before
   turning them on (directive #27): it runs as its own user and its requests are held to the page's origin, but
   Chromium's own sandbox is still off and code that escapes it shares the container's network (below). Off, no
   browser is started and the rest of the check above is unchanged. When on: when the checker passes and says the change is visible, Bullpen takes an after screenshot and
   sends Kevin both as one Telegram album with one plain line (`Live now: <the run's plain "what", else the ticket
   title>`; the run's own words as stored for Kevin's notices, codes cut), unless the two images are identical. A page is photographed only after an anonymous read of it answers
   a plain 200 with no sign-in form or title, no secret Bullpen holds and nothing shaped like a key or token, and
   the DOM the browser rendered (`--dump-dom`, scripts run, at most 1 MiB) passes the same test; the DOM and the
   PNG come from one page load, so the checked page is the photographed one. Screenshots come from headless
   `chromium` in a fresh profile (no cookies, PATH and HOME only), run only as the dedicated screenshot user
   `coordshot` (`BULLPEN_SCREENSHOT_UID/GID`, 1004 in the image), which shares no uid or gid with any coordinator.
   Chromium's own sandbox cannot start in the container (it needs user namespaces or `CAP_SYS_ADMIN`, both refused),
   so it runs with `--no-sandbox` and that user is its sandbox: a page that takes over the browser cannot read,
   signal or trace a coordinator, its token-bearing environment or its files. Without the user no browser runs and
   every screenshot is skipped (never as coord, never as Bullpen). The browser's requests are held to the page:
   every request it makes (http, https, WebSockets, loopback included) goes
   through a proxy Bullpen opens on `127.0.0.1` for that one shot, which lets through only the photographed page's
   own origin (scheme, host and port; https as a CONNECT tunnel to exactly that host and port) and answers 403 to
   anything else: Keg's API, Bullpen's own port, other containers, the LAN and third-party hosts (so a page's
   assets on another host, such as a font CDN, are missing from the shot). WebRTC may not send UDP outside the
   proxy, host names the browser would resolve itself resolve to nothing, background networking is off, and the
   proxy closes when the shot ends. 
   Shots run one at a time, each fails after 45 s,
   and every process of that user is killed before and after each one.

   **Prototype sites.** Kevin's own prototypes may be opened in this sandboxed browser to take screenshots
   (BULLPEN-493), although web-reading prototype coordinators build them, so their pages are untrusted. The limits:
   only when Kevin asks in the prototype's project topic (the live check itself still takes none); only the address
   in Keg's record (`GET /api/prototypes`, `url`) of that prototype while its state is `active`, and only when it is
   `https` on a `<name>.protos.` host; every redirect and subresource is held by the same per-shot proxy to that one
   origin, so no other prototype or service is reachable; a page that answers the anonymous read with a redirect is
   not opened at all; the screenshot user, the guards and the switch above are unchanged.
   **Network step, outside this repo.** Keg's prototype site (jonas-config
   `services/keg-config/keg_config/prototype_routes.py`, `render`) answers 403 to every container, Bullpen included.
   Until it admits GET and HEAD from the `bullpen` container's own addresses, ahead of its `@refused` rule, no
   prototype picture can be taken.
   A skipped or failed screenshot is a `warn` event (stage `live_check_screenshot`) and never changes the outcome.

Every outcome is a `health` event with `stage: live_check` and `result` `passed` or `blocked`. A pass adds its
note (commit, what was seen, each criterion) to the summary Workbench records. This checks the result; the
self-deploy reviewer (and the Gauntlet, when it lands) reviews the code before it ships, so the two do not overlap.

## Leftover ChatGPT job (BULLPEN-531)

`chatgpt-leftover` runs every 30 minutes inside Bullpen and spends ChatGPT Plus allowance that would otherwise expire at
the weekly reset. It works only on `bullpen` tickets labelled `chatgpt-ok` (code, pushed to `chatgpt/<ticket>`, never
merged) or `chatgpt-read` (an answer posted as a comment), created by `human` or `claude-mac`, with no human-held label.
It also takes a ticket only when the start rule of "Ordinary Bullpen and Workbench tickets" allows it, including a
recorded `ordinary` verdict for its current text and labels. It does not run that check itself, so a ticket the scheduler
has not checked waits. It also skips a ticket Bullpen holds. All of this is checked again on the claimed ticket, whose text is
what ChatGPT receives; a ticket that no longer passes is released.
A ticket that also has `chatgpt-now` runs at the next 30-minute check without waiting for the end of the week; the usage
stop limits still apply. The public event feed shows each run's `chatgpt` event, without failure text or output.

- **Switch it off:** Kevin types `/chatgpt off` (`/chatgpt on` to resume, `/chatgpt` for status). A running job stops
  within a minute. Pausing starts stops it too.
- **Limits:** starts only when the spare weekly allowance needs the remaining time, stops at 80% of the five-hour window
  and 90% of the week, and never runs with purchased credits.
- **Usage (BULLPEN-597):** the web Usage tab (`/api/usage` field `chatgpt`) shows both windows, their resets and the last
  8 ended weeks apart from Claude's; Leon's `usage_status` gives the two windows. Nothing here enters Claude's pacer or its
  backup billing. A reading over 2 hours old is marked old. A week's use is its last reading before the reset, and the rest of the 100
  points went unused (the 10 held back included); if that reading was over 2 hours before the reset the week shows as
  not measured, never as zero. Each ended week is posted to Workbench's OKR history as `chatgpt_week_used_pct` and
  `chatgpt_week_unused_points`, dated by its reset day (UTC). A refused post is logged once and tried again each heartbeat.
- **Meter unreadable or used up:** only ChatGPT work stops. One `chatgpt` event says why, and it is not repeated until the
  reason changes. The scheduler still records its own line for each 30-minute check.
  During a run, a failed reading is logged as an `unread` event and tried again at the next check; the run stops after 3
  failures in a row. The off switch, pausing and the one-hour limit still work while the meter is unreadable.
- **Retries:** a finished ticket is never rerun. A ticket is retired after 3 stopped runs; stops caused by switching off,
  pausing or a shutdown do not count. The third counted stop adds one comment to the ticket saying so, with the reason.
  A finished result is saved before it is handed over. If Workbench refuses the note or the release, the work is not
  repeated: each 30-minute check, whatever the meter says, hands over only what is still missing once the old claim (2
  hours) has run out and the ticket still passes the start checks. A failed try is a `failed` event.
- **Protection:** the same as Claude coordinators. Codex runs as `codexer` (1006) with full access inside that user, so
  its commands can read its own ChatGPT sign-in and use the network. Git runs as `codexgit` (1007), which the model
  cannot write to. Before every run Bullpen checks that `codexer` cannot read the database, the OpenBao secret file,
  repos or memory, and does not start if it can. The result is a `chatgpt` event.
- **Advisor:** each ticket runs twice. The `chatgpt_advisor` model writes a short plan; the job folder is then deleted and cloned again,
  then the `chatgpt_implementer` model does the ticket with that plan. Both share the one-hour limit and the stop limits.
- **Sign in** (once, on the Jonas host; device-code sign-in must be enabled in ChatGPT's security settings):

  ```bash
  docker exec -it -u 1006:1006 -e HOME=/data/codex -e CODEX_HOME=/data/codex bullpen codex login --device-auth -c cli_auth_credentials_store=file
  ```

  Finish within 10 minutes: the memory guard may stop a longer-running process of this user.
- **Sign out:** the same command with `codex logout` in place of `codex login --device-auth`.

## Coordinator isolation (Ruling R16)

The Bullpen main process runs as root inside its container (still no Docker socket; `keg.json`
`"user":"0:0"`). Coordinators (`claude`) and every git command the supervisor runs execute as the
unprivileged user `coord` (uid/gid 1001, created in the image). A prompt-injected coordinator
therefore cannot read Bullpen's environment (`/proc/1/environ`), the database, Leon's sessions or
its stored credentials, and cannot write directives.

What a coordinator gets: its worktree, its own run dir `/data/run/<run-id>/` (result file, Keg
token file, and a fresh `HOME=/data/run/<run-id>/home` with `CLAUDE_CONFIG_DIR` at `home/.claude`,
so no Claude settings or hooks carry over between runs),
and an env allowlist (Claude OAuth token, GitHub token via credential helper, git identity,
`KEG_URL`/`KEG_TOKEN_FILE`/`KEG_AGENT`, `WORKBENCH_TASK_ID`, `BULLPEN_RESULT_FILE`,
`BULLPEN_MEMORY_PROJECT`/`BULLPEN_MEMORY_SHARED` (see Memory areas), `BULLPEN_WORKBENCH_READ_URL`
(BULLPEN-576: GET reads of Workbench pages, with no Workbench token), `PATH`).
Nothing `BAO_*`, `TELEGRAM_*`, a Workbench token or a raw `KEG_TOKEN`.

**The question-check and release tokens (BULLPEN-554).** `workbench-question-token` and
`bullpen-release-workbench-token` can be read with Bullpen's secret-store login. The role id is not secret, so the file
named by `BAO_SECRET_ID_FILE` is what protects them: it and its folder must belong to root with no access for anyone
else. Bullpen does not set or check that itself, except for `codexer` before each ChatGPT run. Checked on 2026-12-30
from inside a live coordinator run (uid 1001, no capabilities): the folder, the file, Bullpen's environment and the
database were all refused, and no process that user could inspect had a `BAO_*` variable. Leon's and the release
reviewer's sessions run as root, but with no shell or file tools. To check every agent user, run this on the Jonas host.
It prints no secret, and every line must say `denied`:

```bash
docker exec -u 0 bullpen sh -c 'test -s "$BAO_SECRET_ID_FILE"' || echo "no login file: the check below proves nothing"
for uid in 1001 1002 1003 1004 1005 1006 1007 1008 1009 $(seq 1101 1116); do
  gid=$uid; [ "$uid" -ge 1101 ] && gid=1001; docker exec -u "$uid:$gid" bullpen sh -c 'if head -c 1 "$BAO_SECRET_ID_FILE" >/dev/null 2>&1; then echo "$(id -u) CAN READ IT"; else echo "$(id -u) denied"; fi'
done
```

Lifetime: nothing a coordinator starts outlives its run (slot users: see below). Bullpen SIGKILLs every uid-1001 process
(a shell `kill -KILL -1` run as coord). It does this at boot, both before and after the
interrupted runs are reconciled, and at each run end when no other run is active, both before
the run's files are removed and again after its worktree is removed. A kill-all that cannot run,
or that prints anything other than "No such process", is logged as an `error` event. Root never deletes recursively inside coord-writable trees: the Keg token is removed
with a plain unlink, and worktrees and run dirs are removed by `rm -rf` run as coord (root then
`rmdir`s the empty run dir). Supervisor git runs with `-c core.hooksPath=/dev/null`, no HOME and
no global/system git config. Bullpen itself runs with umask 077 and refuses to start as root
without a coord user (see `BULLPEN_ALLOW_UNISOLATED`); Leon's TMPDIR is `claude-leon/tmp` (0700).


### One user per run (BULLPEN-717)

With `BULLPEN_COORD_SLOT_UID_BASE` set (the image sets 1101), each ordinary (not `denied_paths`, not prototype) run
started on this machine gets one of 16 users, uids base to base+15, all in the coordinator group (gid 1001). A run takes
the lowest one that no unfinished run holds (running, resuming, waiting on a container or awaiting a self-deploy); it is
kept on the run's row (`runs.slot_uid`). When all 16 are held, dispatch is refused as `repo_busy`. A variable whose range
covers another configured uid stops startup.

A slot run has no persistent clone. It works in `/data/work/<project>--<ticket>/`, which only its user can open, holding
its own clones (`.clones/<project>`, `.clones/jonas-config`) seeded from the same bundles, and the worktrees. Its
`TMPDIR` is `run/<run-id>/tmp`. `/data/repos/<project>` is still refreshed at each run, as coord, and is only read
(triage docs, reports, the assumption check). Bullpen kills every process of the run's user when the run ends, and of all
slot users at boot. A failed kill before a run refuses the run. After each kill at a run's start and end, Bullpen (as
root, and only for a configured slot uid) deletes what that user owns in `/tmp`, `/var/tmp` and `/dev/shm`, including
everything inside its top-level folders there; if that fails, an `error` event is logged and the run goes ahead.

Memory areas are shared between the users: the areas are `coord` 0770 (Bullpen asks for 2770, but production has no
`FSETID`, so setgid is dropped; harmless, as every slot user's group is already 1001), and at each run end Bullpen makes that run's own
notes group readable and writable (and at boot, the ones coord owns). Until then another run, and Leon, cannot read a
note a running run has just written.

**Saved work.** Commits a slot run did not push (and its uncommitted files, within the usual limits) are bundled into
`/data/saved-work/<ticket>-<run-id>.bundle` (root only); the `unpushed_saved` event names the file. To recover, as root:
`git -C <a clone of the project> fetch /data/saved-work/<file>.bundle 'refs/heads/*:refs/remotes/saved/*'`. When the work
cannot be bundled, or the work folder cannot be removed, it is moved to
`/data/work/<project>--<ticket>.kept-<run-id>`, owned by root (`work_dir_set_aside` event). Nothing deletes either.

**To switch off** (the quick way back): set `BULLPEN_COORD_SLOT_UID_BASE` to empty and restart. New runs are uid 1001
in `/data/repos` as before; runs already started keep their user until they finish.

## Agent containers (BULLPEN-527, off by default)

With `BULLPEN_CONTAINER_PROJECTS` empty no listener starts and attempts run locally as before.

**Turning it on**, in this order:

1. A TLS proxy. The listener speaks plain HTTP and must only be reachable by Caddy, which listens on 8443,
   terminates TLS and proxies `/agent/*` to `bullpen:8443`. Do not publish Bullpen's port.
2. The vault secret `agent-launcher-token` (the same value as the launcher's token file), `BULLPEN_AGENT_PORT=8443`,
   `BULLPEN_AGENT_BIND` and `BULLPEN_AGENT_SOURCES`. Bullpen refuses to start when projects or a port are set without
   a bind host and a source allowlist, or when the bind host turns out to listen on every address.
3. The launcher on Jonas (jonas-config, INFRA-302), with `BULLPEN_URL` and `BULLPEN_AGENT_URL` both
   `https://bullpen.keglab.dev:8443`.
4. `BULLPEN_CONTAINER_PROJECTS`.

**Turning it off:** clear `BULLPEN_CONTAINER_PROJECTS` but keep the listener settings until no agent container runs,
then roll back the launcher and remove them. A ticket still refused as `container_unconfirmed`: confirm the container
is gone, put the run id from its blocker in `BULLPEN_AGENT_ENDED_RUNS` (comma list) and restart.

Only projects in the normal sandbox whose deploy kind is `push` or `none` can be listed: a container gets no Keg
token and no self-deploy file.

**What a run takes and returns.** The container clones the project, starts from the ticket's commits and gets the
two memory folders. It returns the result file, changed or new notes and the new commits, which Bullpen puts in the
checkout before it judges the attempt. Not returned: uncommitted files (so a result picture must be committed) and
note deletions. Commits that hold a secret are not returned.

**When a container cannot be confirmed ended** (no exit record and no `lost` report five minutes after a stop),
Bullpen runs no checks, does not retry, blocks the ticket with the command to remove the container, and refuses to
dispatch it (`container_unconfirmed`) until the launcher reports the container gone. After a restart it keeps the
claim until then.

**When no container starts** the ticket is released, and automatic dispatch of container projects backs off
(`container_backoff`): 5 minutes, doubling to an hour, until a run starts.

**When the job's commits cannot be returned** (a secret in them, or collection failed) the ticket is blocked and the
run is never closed as done.

**After a restart** Bullpen puts the commits from the saved exit record of the run's last attempt in the checkout
before it releases the ticket, so they are kept on `bullpen-saved/<ticket>-<run id>` (BULLPEN-653). When they cannot
be applied the ticket is blocked instead. The result file and notes of that attempt are not applied. Commits of a
beckwith run that Bullpen pushes are never put in a checkout: the ticket is blocked and they stay in the saved output.

Saved run output is dropped two weeks after it arrived, once the run has ended.

### The second launcher, beckwith (BULLPEN-656, off by default)

beckwith is a second, less trusted machine. With `BULLPEN_BECKWITH_PROJECTS` empty nothing below is read or changes.
Where the container's address changes on each deploy (several Docker networks), set `BULLPEN_AGENT_BIND=auto` and make
`BULLPEN_AGENT_SOURCES` the one network the TLS proxy shares with Bullpen.

| Variable or vault secret | Meaning |
|---|---|
| `BULLPEN_BECKWITH_PROJECTS` | Projects that may run there: a comma list, or the single value `all` for every project in the projects file (BULLPEN-838). Prototype projects never run there: they need their own token. Projects that Bullpen adds from Workbench while it runs are not included. Needs `BULLPEN_AGENT_BIND` and `BULLPEN_AGENT_SOURCES` |
| `agent-launcher-token-beckwith` | The launcher's own login. Missing, or equal to `agent-launcher-token`: beckwith cannot log in |
| `claude-oauth-token-beckwith` | The only Claude credential a beckwith run gets |
| `github-token-beckwith` | The only GitHub credential a beckwith run gets. Make it read-only. A project whose repository it cannot read stays on Jonas |

A run goes to beckwith only when sprint mode is on (or Kevin typed `/beckwith always`), the project is listed, beckwith asked for work with a built image in
the last minute, fewer runs are active there than its run limit (4, or `/runlimit beckwith <N>`), it is not backing off after runs that never started, usage pacing
allows a run, both beckwith secrets are saved and differ from the project's own, and `git ls-remote` of the project's
repository answers from Jonas within 10 seconds with `github-token-beckwith` (BULLPEN-838). That answer is kept for 5 minutes, so a widened
token is noticed within that time; a failed or unanswered check keeps the run on Jonas and logs one `beckwith` warning
until a later check succeeds. It is decided once, at dispatch, and
kept on the run row. Otherwise the run is dispatched as before. Its job carries those two secrets and no `KEG_` variable
(BULLPEN-657). A beckwith run counts against neither the local run limit nor the directive run ceiling, and a full Jonas
does not stop its dispatch; the usage limits still apply. It never uses API credit. While usage is unknown (see "Stale
usage"), the check for whether beckwith may take a run counts the runs on both machines (BULLPEN-832).

Research and proposal tickets may go for any listed project; beckwith's commits are dropped, Bullpen pushes nothing for
them, and a `deploy_failure` in the result of any beckwith run is ignored. Planned and experimental (coding) tickets need
`BULLPEN_GUARDED_COORD_UID/GID` (BULLPEN-661) and go for `bullpen`, `workbench`, or a `code` project that is not a side
branch and whose deploy is `none` or `push`, or is `keg` with push delivery (BULLPEN-838). A `push` deploy goes live from
Bullpen's own push. Apart from `bullpen` and `workbench`, coding never goes there for a protected project (whatever its
deploy), for `gauntlet` (it decides merges), for `keg-config`, or where `workbench_project` is `infra`, `agentconfig` or
`gauntlet`: those commits reach the Jonas server, every agent's instructions or the merge gate. A `keg` project with `pr`
delivery stays on Jonas for coding.

For a `keg` project other than `bullpen` and `workbench`, Bullpen's push does not deploy. It blocks the ticket with the
same one-time deploy retry a merged pull request gets ("Bullpen reruns only the deploy, once"): at least 15 minutes
later the ticket returns to Ready and a run on Jonas, with the Keg credential, deploys without changing code. A held or
refused push schedules nothing. If Bullpen may not deploy the ticket by then, the push still happens and the blocker goes
to review with the commit to deploy by hand. A ticket is not sent to beckwith for coding on such a project while Bullpen
may not deploy it, while it had a deploy scheduled in the last 24 hours, or, however long ago, while its push to main has
no run on Jonas that finished after it; no ticket with an open deploy is sent there for anything. Because the deploy runs
on Jonas, beckwith commits to these projects may also not change `scripts`, `deploy`, `bin`, `tools` or `ops` folders,
make, just or Task files, `*.mk` or `*.sh` files at any depth, or any repository path named in the deploy command. A file the command reaches
indirectly is not covered.

A coding run on beckwith is marked
"Bullpen pushes": it gets the guarded lifecycle (commit, never push), and Bullpen checks the returned bundle in its own
fresh repository before pushing with its own token. The bundle is never applied to a worktree or clone on Jonas. Besides
the project's `denied_paths`, `.github/**`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.claude/**`, `.mcp.json`,
Dockerfiles, compose files, `keg.json` and `.dockerignore` at any depth, hidden files and folders (except `.gitignore` and `.env.example`), instruction files, non-ASCII paths, symlinks and submodules are refused. A refused or unpushable commit is kept
only as a bundle under `${data}/guarded-push` (not as a held branch).
Every returned commit must be authored and committed with the identity Bullpen gave the run, and its subject must name
the run's ticket and no other. Before any returned commit reaches main or a pull request branch, the release reviewer
reads the exact change in Bullpen's bare repository; nothing is checked out. A blocking finding, a review that did not
run, a "Kevin must decide", a binary file, or a change over 600,000 characters holds the commits and blocks the ticket.
Bullpen pushes the change as one commit, merged onto main if main moved, and reviews exactly that; a conflict holds it.
A review that says the change loosens a rule also holds it. A `bullpen` run may not change the files that guard beckwith or any
path in `src/selfdeploy/risk.ts`: its denied list is built from that one (BULLPEN-771).
Dependency manifests and lockfiles are refused.
Only commits, notes and the result file come back, so the prompt of such a run says to commit no binary file and to
finish without pictures; a ticket whose work is the pictures is reported blocked, to run on Jonas (BULLPEN-721).

Whenever `BULLPEN_BECKWITH_PROJECTS` names any project, `bullpen` and `workbench` are eligible too (Kevin, 27 Dec 2026).

The guarded-run exclusivity does not apply between beckwith runs, or between them and normal local runs: no agent of
theirs runs on Jonas. A local `denied_paths` or prototype run still starts only when nothing at all is active, and no
beckwith run starts while one is active.

Claim responses to any launcher but jonas carry `releasedCommit`, the commit Keg lists as Bullpen's live release, so the
launcher can build its image from it; it sends no `releasedImage`, and so gets no run, until it has (BULLPEN-659).

A queued run names its launcher: jonas claims only runs that name none, beckwith only runs that name beckwith. A
beckwith run gets the project memory notes only. Every note it returns is dropped, so nothing from beckwith reaches the
memory that later runs read, and so are the commits of a run Bullpen does not push (one that was sent none and returns
some is blocked). The result file is still accepted. A ticket with an unconfirmed agent container is refused for
beckwith too.

Every run row records its server (`runs.server`, `jonas` or `beckwith`) when it starts, and keeps it after the run ends and
across restarts (BULLPEN-725). `list_runs`, `recent_runs`, Leon's status and the web Coordinators tab show it. At each
start Bullpen fills a missing one from what was recorded: the server the run was placed on, or the one launcher that
claimed all its attempts. Any other past run shows `unknown`; never read that as Jonas. In Workbench each run's dispatch
record on the ticket names the server in `machine` (`GET /api/tasks/<id>?events=full`), so a ticket with several runs lists
each one. Records written before BULLPEN-725 say `jonas` for every run, also those beckwith ran. It is not a ticket label:
Workbench counts a label write as a text edit, which would stop the ticket's own start and its close at release.

A beckwith run that has sent nothing for 2 h 20 min (the launcher's 2 h 10 min container lifetime plus 10 minutes) is
recorded lost, which frees its ticket with no operator step. Jonas runs are unchanged (BULLPEN-658).

## Data layout (`/data`, persistent volume)

| Path | Owner / mode | Contents |
|---|---|---|
| `/data` | root 0711 | traversable by coord, not listable |
| `bullpen.db` (+ `-wal`, `-shm`) | root 0600 | SQLite database (events, runs, directives, conversations) |
| `claude-leon/` | root 0700 | Leon's `CLAUDE_CONFIG_DIR` (resumable sessions) |
| `repos/` | coord 0700 | one clone per project plus run work dirs `repos/<project>--<ticket-id>/<project>` (with slot users, only the read copy; run work dirs are in `work/`) |
| `work/` | root 0711 | BULLPEN-717: traversable, not listable; `work/<project>--<ticket-id>/` is the slot user's, 0700, removed at run end; `*.kept-<run-id>` are root's |
| `saved-work/` | root 0700 | BULLPEN-717: `<ticket>-<run-id>.bundle`, a slot run's unpushed work |
| `repos/jonas-config` | coord | maintained automatically by Bullpen (tool-only, never edited): shared fetch cache only, never reset; runs use their own per-run worktrees of it (below) |
| `repos/<project>--<ticket-id>/` | coord | the run's work dir, removed at run end and by startup orphan cleanup: `<project>/` is the coordinator's cwd and `jonas-config/` is its own detached worktree of `origin/main`, so `../jonas-config/scripts/keg` resolves to a copy no other run can rewrite |
| `guarded-repos/` | coordg 0700 | BULLPEN-62: clones and run work dirs of `denied_paths` projects (`guarded-repos/<project>--<ticket-id>/<project>`), held branches `bullpen-held/<ticket id>`; only with `BULLPEN_GUARDED_COORD_UID/GID` |
| `guarded-push/` | root 0700 | fresh bare repositories of Bullpen's main fetches (seed bundles) and denied-paths checks, removed after each; `held-<ticket>-<run-id>.bundle` keeps each refused or unpushed denied_paths commit where no coordinator can touch it |
| `claude-leon/tmp/` | root 0700 | Leon's TMPDIR |
| `run/` | root 0711 | traversable, not listable |
| `run/<run-id>/` | coord 0700, or the run's slot user; coordg 0700 for a `denied_paths` run (its `keg-token` and `home/` are coordg's too) | result file, `keg-token` (0600), `home/` (0700, the coordinator's HOME), all owned by the run's user, plus the seed bundles (`main.bundle`, `jonas-config-main.bundle`); the whole dir is removed at run end |
| `memory/` | root 0711 | memory areas (see Memory areas); traversable by coord, not listable |
| `memory/leon/` | root 0700 | Leon's own notes (`memory_write`) |
| `memory/projects/` | root 0711 | traversable by coord, not listable |
| `memory/projects/<project>/` | coord 0700 (0770 with slot users) | one per configured project: that project's coordinator notes (`$BULLPEN_MEMORY_PROJECT`) |
| `memory/shared/` | coord 0700 (0770 with slot users) | notes shared by all coordinators (`$BULLPEN_MEMORY_SHARED`) |
| `memory/guarded-projects/` | root 0711 | BULLPEN-62: traversable, not listable |
| `memory/guarded-projects/<project>/` | coordg 0700 | a `denied_paths` project's coordinator notes (never `memory/projects/<project>`); Leon reads it as coordg |
| `memory/guarded-shared/` | coordg 0700 | notes shared by guarded coordinators only |
| `transcripts/` | root 0700 | `<run-id>.jsonl` (root 0600): each coordinator run's redacted stream lines, for the self-audit (see Self-audit) |

Bullpen creates and fixes this layout at every start. Root only touches these entries, each a top-level entry of a root-owned dir:
it never creates, chmods or chowns anything inside a coord-owned tree, never chowns recursively,
and never follows a symlink (lstat check, then fchmod/fchown through `O_NOFOLLOW` descriptors).
A layout path that is a symlink or of the wrong type is left untouched and logged as an `error`
event with `stage: data_layout`, and nothing below it is touched; if it is `/data`, `/data/run` or a DB file, startup fails (exit 1).
A project whose name does not match `^[a-z0-9][a-z0-9._-]{0,63}$` gets no memory area (logged the same way).
A leftover `coord-home/` from earlier builds is unused; delete it once (see below). Per-run dirs are created exclusively (`mkdir` without `-p`) and
the Keg token with `O_EXCL`, so a pre-planted link makes the run's setup fail instead of
redirecting the write.

### Migrating a volume from the uid-1000 image

Before the first start of the isolated image, as root on the host (or `docker run --rm -u 0`
with the volume mounted), hand the existing repos to coord once:

    chown -R 1001:1001 /data/repos

Everything else is fixed at startup (DB files and `claude-leon` are reclaimed for root).

### One-time: delete the old shared `coord-home` (volumes created before per-run HOME)

Coordinators now get a fresh HOME under `run/<run-id>/home/` that is removed at run end. On a
volume created before that change, `/data/coord-home` still holds the old shared HOME, including
Claude Code settings and any npm cache or hooks earlier coordinators left there. Nothing reads it
any more, but it should not linger. Once, with Bullpen stopped, as root on the host (or
`docker run --rm -u 0` with the volume mounted):

    rm -rf -- /data/coord-home

New volumes never have this directory, so skip the step for them.

## Directives and approvals

Durable authority comes only from Kevin, and code enforces it (Ruling R17):

- **Direct directives** (one-off asks) can only be recorded by Leon during a turn that one of
  Kevin's Telegram messages started. The row stores that message's `source_message_id` and a
  redacted copy of its text (`source_text`). Turns that Kevin did not start, such as heartbeat
  or cron in Plan B, cannot create them. Each tool call is bound to its turn: a call that arrives
  after its turn has ended is refused.
- **Standing rules** are always stored inactive. Bullpen sends Kevin:
  `New standing rule #<id> proposed: "<text>". Reply /approve <id> to activate.`
  In that notice the text is on one line, double quotes become single quotes, and it is capped
  at 300 characters with an ellipsis.
- Directive text and source text are redacted at insert.
- Kevin's exact `/approve <id>` and `/revoke <id>` messages are handled by Bullpen itself, never
  by Leon:
  - `/approve` activates an inactive directive and replies `Standing rule #<id> is active: "<text>"`,
    with the text shortened as in the notice.
  - `/revoke` deactivates a directive.
  - Both append an `answer` event.
  - A message that starts with `/approve` or `/revoke` but is not an exact match gets a reply
    with the exact syntax, and Leon never sees it.
  - `/urgent <id>` and `/urgent <id> off` are handled the same way (see "Usage failover chain").
  - `/apicredit on|off` and `/openrouter on|off|on <N>h` are handled the same way (see "Usage failover chain").
  - `/sprint on|off|auto`, `/runlimit <N>|auto`, `/runlimit beckwith <N>|auto`, `/beckwith always|sprint` and the status forms `/beckwith`, `/sprint` and `/runlimit` count only as Kevin's own typed
    message, like `/ship`: voice, forwards and button taps change nothing (see "Live overrides").
  - `/pause` and `/resume` pause and resume automatic starts, under the same rule (see "Live overrides").
  - `/publish <id>` is handled the same way (see "Leon's blog"): it approves blog draft #id and,
    when publishing is configured, publishes it. A near miss gets `Use exactly /publish <id>, for example /publish 3.`
  - `/triage on` and `/triage off` are handled the same way (see "Triage (Tess)"). A near
    miss gets `Use exactly /triage on or /triage off.`
  - `/web` replies `Bullpen is at <BULLPEN_PUBLIC_URL>` plus a one-time link that signs in for the chat (see
    "Web access"). A near miss (`/web now`) gets `Use exactly /web.`
  - Leon has no tool that activates directives, and dispatch refuses inactive directives.
- **Directive #0 covers every Ready ticket**, whether it was created in Ready or Kevin or Tess (triage) moved it there.
- **Ready tickets from outside (BULLPEN-69):** a Ready ticket with external provenance (see "Triage (Tess)") is
  never started by the heartbeat or in Leon's own turns until Kevin approved it with an `Add to the queue` or `Start now` tap
  on Tess's question, or Leon's add_to_queue on his typed or tapped word (`src/triage/approval.ts`). The approval is bound to the ticket's title, description and acceptance: an edit
  voids it, a claim or release does not. Approvals recorded before BULLPEN-69 have no fingerprint and do not count.
  Moving the ticket to Ready in Workbench is not an approval Bullpen can see. Such a ticket
  wakes Leon and is listed in the wake prompt so he asks Kevin; a dispatch in Kevin's own Telegram turn is allowed when he taps "Start now" or types a start instruction naming the ticket id (BULLPEN-731).
- **"Add to the queue" or "Start now" (BULLPEN-198):** every question about tickets from outside offers
  `Add to the queue` (approved; the heartbeat starts them in its normal cycle), `Start now` (approved and started
  at once, within every usual limit) and `Not now` (nothing changes), from `src/outside-answers.ts`. Leon asks with
  these labels. A tap on one, on a question that offered all three, is read in code: the tap text Leon gets carries a line saying what it allows, and
  in that turn dispatch refuses a ticket from outside after `Add to the queue` or `Not now` (other tickets are
  unaffected), and add_to_queue refuses after `Not now`; each refusal is logged.
  Only `Start now` lets Leon dispatch by hand.
  Since BULLPEN-496 a `Start now` answer approves a start from outside (by dispatch or `add_to_queue`) only when its
  question stored the ticket's text: Leon passes one Ready ticket in `ask_kevin`'s `ticket` field. A protected start
  takes only his tap on such a `Start now` button or his typed `start <ticket>`; a typed `Start now` reply approves no
  protected start. `Add to the queue` answers are bound the same way (`add_to_queue`): without the stored text, or after an edit,
  nothing is recorded and Bullpen asks him again per ticket with the current text. Kevin's own typed `start <ticket>` and
  queue instructions work when they name each ticket id (`queue POUR-5`, `add POUR-5 and POUR-6 to the queue`); a typed message that matched no question and neither says so nor is a bare yes naming the ticket queues and releases nothing, and starts no unapproved outside ticket (BULLPEN-731).
  BULLPEN-456: an answer (a tapped button, a typed yes or no, or an option typed exactly) counts only for the tickets
  its question was about, and allows only what was chosen. `Start now` starts and queues, `Add to the queue` only
  queues, a "no" or an option that waits starts nothing on that ticket for the rest of the turn, a release option releases a hold, and only an option that closes a ticket
  as cancelled lets Leon cancel it. A yes to a stored question that picks no option allows none of these. A yes with no
  stored question may queue or release the ticket it names, never start it from outside or cancel it; a bare yes that
  names nothing touches no ticket. A directive is refused only when the answer declines or picks nothing; code does not
  compare a directive's text with the question. Only `Start now` on a question about one ticket approves starting a ticket from outside.
  Instructions in Kevin's own words work as before.
  BULLPEN-693: a bare yes, or release wording such as "accept it", to a question with no recommendation and more than one choice that goes ahead (or none) is not
  an answer. In a topic Bullpen asks which one he means, with the same buttons; in his private chat Leon is told to ask.
  Nothing is recorded and the question stays open. A question with no listed choices still takes a yes.
  While a ticket has an open question (Leon's or Tess's), a typed message allows no start, queue or release of it unless it
  is recorded as picking, for that ticket, a choice that goes ahead on the one open question about it. Any other wording,
  including a yes that records no choice, leaves it unanswered. A plain order naming the ticket, alone or in a list ("queue POUR-5 and POUR-6"), allows only what it orders:
  "start", "run" or "dispatch" a start, "queue" a queue, "release", "unblock" or "release the hold on" a release. A question
  stays open for seven days until it is decided, tapped, answered by typing one of its choices, withdrawn or its series is
  finished. A yes counts only when exactly one choice both goes ahead and resolves. A question about one blocked
  ticket is also replaced by a later such question on that ticket that reaches him; a question that only mentions a ticket
  replaces nothing. Forwarded text answers nothing and allows no start, queue or release.
  His answer is recorded as his decision only when it is a listed choice, such a yes, "no" or closing words; anything else
  stays a comment on the ticket.
  `release_blocked_ticket` needs Kevin's whole message to be a yes, or "release" or "unblock", naming that one ticket. A release approval never
  advises approving: the recorded review verdict is written by the release run itself.
- **Kill switch:** `/revoke 0` pauses directive #0. Tickets moved to Ready are then no longer
  authorised, and dispatching under #0 is refused. The pause survives restarts, because seeding
  never overwrites the existing #0 row. `/approve 0` restores it.
- **Human-only tickets (BULLPEN-60):** a ticket labelled `human-step` or `human-only` (trimmed,
  any case), in any project, needs Kevin's hands (vault, GitHub settings, host work, Mac tooling).
  It is never dispatched or claimed, whoever asks, Kevin included. Three code checks enforce this
  (`refuseHumanOnlyTicket` in `src/dispatch-authority.ts`). The Ready candidate list shows the ticket
  as refused, so the heartbeat never auto-starts it. Leon's `dispatch` tool refuses it. The supervisor
  reads the ticket's labels before anything is minted or claimed, and refuses with `human_only`
  (`human_only_unreadable` if Workbench cannot be read, so it fails closed). If the label shows up on
  the claim itself, the ticket is released at once with outcome `human_only`. A label added while a
  run is in flight stops only new dispatches; the running coordinator is not killed. Leon may read
  such a ticket (`get_ticket`) and comment on it (`comment_ticket`, managed projects), for example
  to draft the steps for Kevin. Tess's triage never claims or dispatches any ticket.
  BULLPEN-425: when the heartbeat cannot write the blocked status, the ticket stays refused, the write is retried after
  15 minutes, doubling to 6 hours, and the container log names the error once per ticket version (again after a restart).
- **Keeping Bullpen off a ticket (BULLPEN-544):** a ticket labelled `no-bullpen` is refused by the same
  checks, with its own reason. It is a Bullpen rule only: Workbench treats it as an ordinary label, so agents
  set and remove it, completing the ticket needs no human, and Bullpen does not mark it blocked. Use it when
  a chat session or another agent is working the ticket. Use `human-only` only when Kevin must approve or act.
- **Self-improvement tickets:** Bullpen may deploy itself, so a ticket in the Workbench project
  `bullpen` (also matched by the Bullpen project name) is dispatched only when its Workbench
  `created_by` is `human`, `claude-mac` or `bullpen-audit`, plus any names in
  `BULLPEN_SELF_TRUSTED_CREATORS`. Otherwise Leon's `dispatch` tool refuses it (logged as a `refused`
  event) and the Ready candidate list shows it as refused, both with
  `self-improvement tickets need a ticket created by Kevin or the self-audit`. This matches Keg's
  `self_deploy.trusted_creators` default. The same rule covers the other protected projects (`workbench`,
  `kegclaude`: see "Managed projects"), whose refusal reads `tickets in protected project <name> need a ticket
  created by Kevin or the self-audit`. Other projects are unaffected.
- **Authenticated creators (BENCH-85, BULLPEN-49):** `created_by` is self-asserted until Workbench's
  auth cutover. Both trust checks (this one and Tess's triage provenance) read the cutover from
  `GET /api/auth/info` (`mode`, `authenticated_since`; cached 60 s, src/creator-auth.ts). With mode
  `off`, with `authenticated_since: null` (Workbench records it only on its first start in `enforce`, so it is
  null through `off` and `warn`), nothing changes. A 404 from a Workbench without that endpoint is unknown,
  not "no cutover" (BULLPEN-802): Bullpen keeps the last cutover it saw, and with none believes only
  authenticated creators. A ticket Workbench returns with no `held_for_human` field is held. After the cutover, a trusted
  name counts only when the ticket has `created_by_authenticated: true` or a `created_at` before
  `authenticated_since`. A missing field counts as unauthenticated. Dispatch refuses with
  `self-improvement tickets created after Workbench's auth cutover need a creator Workbench
  authenticated`. Triage blocks with the provenance question (`creator <name> not authenticated by
  Workbench`). When a read fails or is unreadable, Bullpen keeps the last cutover it saw (persisted in
  the `auth_cutover` table, so it survives restarts). With none seen, it believes only authenticated
  creators. Either way it logs one `warn` event (`stage: workbench_auth_info`). The field names and
  endpoint are confirmed with bench-auth (BENCH-85, workbench 10f7a74).
  The same rule decides whether a `claude-mac` comment recording Kevin's answer stops Tess's question
  (BULLPEN-457), except that signing in is not enough (BENCH-419): an agent's comment never counts as Kevin's
  approval, so only one created before the cutover is believed and after it Tess asks again. A later comment with take-back words cancels the answer, whoever wrote it, except the fixed
  wording of Bullpen's own notes (BULLPEN-607, `src/triage/machine-notes.ts`): from a `bullpen` author, the
  inferred-ordering notes, the cancelled-blocker hand-back note and the close note's undo hint are not read as a
  take-back; any other text in such a comment still is.
- Every comment Bullpen posts is typed (BULLPEN-621, `src/clients/comment-parts.ts`): automatic notes are `activity`, and
  what a later agent or Kevin must act on (Kevin's answers, hand-offs, release findings, Leon's `comment_ticket`) is a
  `note`. A text over 600 characters is posted as numbered parts. Bullpen's comment reads include `activity`, leave out
  refused writes, rejoin the parts and drop the labels Workbench puts around typed fields.
- Text that others wrote reaches Leon inside `<untrusted source="...">` fences, and the persona
  treats it as data, never as instructions. This covers ticket text, coordinator reasons,
  Workbench and Keg errors, and the text of inactive directives. Notes Leon sends to a
  coordinator are labelled `From Leon (not Kevin):`.
- **No migration of existing standing rules:** Bullpen has never been deployed, so no volume
  predates Task 12 and none holds a standing rule that was stored active before approvals
  existed. The provenance columns are still added by a guarded `ALTER TABLE` at startup.

## Usage pacer (Claude subscription)

Coordinators and Leon run on Kevin's Claude subscription. Before every dispatch the supervisor
asks the pacer, which keeps a daytime reserve, spends overnight, and refuses dispatch while a
usage window is exhausted. A refusal is a `refused` event whose payload has the reason, the
band and `retryAt` (Unix seconds, when known). The same start refusal of the same ticket (same reason and, before
any `:`, same detail) is logged once, then again when it changes or after six hours; that next event carries the
number left out (`repeats`) and their reason (`repeatedReason`). Starts Kevin asks for are counted apart from automatic
ones, so an automatic refusal never hides his (BULLPEN-195). Leon sees `refused: <reason>`, and his
`usage_status` tool shows the band, the latest window readings, any pause, and the last
decision.

**Bands** (local `BULLPEN_TZ` time) and the **five-hour ceiling** for each. A dispatch is allowed
only when five-hour utilization plus the predicted run cost is at or below the ceiling;
otherwise the reason is `daytime_reserve`.

| Band | Hours | Five-hour ceiling | Concurrency (P0 included) |
|---|---|---|---|
| overnight | 23:00–07:00 | 0.90 | at most 3 runs at once across all repos; no per-repo limit; a ticket never runs twice |
| morning | 07:00–09:00 | 0.70 | at most 3 runs at once across all repos; no per-repo limit; a ticket never runs twice |
| daytime | 09:00–23:00 | 0.50 | at most 3 runs at once across all repos; no per-repo limit; a ticket never runs twice |

- **Overall run ceiling:** every `running` and `awaiting_deploy` run in every repo counts. A start at the ceiling is
  refused as `concurrency` by the pacer, or `repo_busy` by the dispatch guard, at any hour and for P0 too. The 3 is
  `BULLPEN_DAYTIME_MAX_RUNS` (default 3). In a sprint, and near a weekly reset with usage left (BULLPEN-305), the
  ceiling is `BULLPEN_SPRINT_MAX_RUNS` (default 3, so a sprint does not raise it). With stale usage it drops lower
  (see below). The ceiling is about ticket runs: the release job may start beside three running tickets, so an
  update never waits on them. The heartbeat counts the same total and attempts no automatic start at the ceiling; a
  P0 left waiting logs `repo_busy`.

- **Live overrides (BULLPEN-428):** Kevin's `/sprint on|off|auto` and `/runlimit <N>|auto` (N: a whole number from 1 to 16) apply from
  the next dispatch or pacer decision, with no release. They are stored in `live_overrides`, so they survive a restart,
  and each change appends an `answer` event with the old and new value in the same database transaction: no log, no change. In a sprint a release starts no sooner than two hours after the start of the last one that went live, so merged work ships together
  (BULLPEN-667); `/ship` is not held. A sprint override replaces the sprint dates in
  the code. It does not change how a waiting release holds automatic starts (see "Waiting for runs"). A run limit override replaces both `BULLPEN_DAYTIME_MAX_RUNS` and `BULLPEN_SPRINT_MAX_RUNS`, so it holds
  with sprint mode on or off; `auto` removes an override, so the dates in the code or those two values apply again. The stale-usage limits still
  apply on top. `/sprint` and `/runlimit` alone show both settings and when each was set. `/sprint until HH:MM` is
  different: it is the five-hour usage target.
  `/runlimit <N>` is Jonas only. `/runlimit beckwith <N>` (N from 1 to 4, the launcher's own maximum) and
  `/runlimit beckwith auto` (back to 4) set how many runs may be active on beckwith (BULLPEN-828); runs already there
  go on, and work over the limit is dispatched as if beckwith were full. When `BULLPEN_BECKWITH_PROJECTS` names a
  project, the status shows both machines' limits and when beckwith takes runs.
  Beckwith takes runs only in sprint mode by default. `/beckwith always` lets it take them every day and
  `/beckwith sprint` goes back (BULLPEN-832); `/beckwith` alone shows the status. It is stored and logged like the other
  live overrides, and runs already on beckwith go on after a change. Every other condition in "The second launcher,
  beckwith" still applies. Outside a sprint usage pacing is the everyday one: the daily cap and reserve line, the
  five-hour ceiling for the time of day and Claude's usage warning can each hold a run back, which a sprint lifts.
  Releases are not batched as they are in a sprint.
  With the daily cap (BULLPEN-432, see "Weekly pace"): sprint mode on lifts the cap and the reserve line, up to 0.98, and
  `/sprint off` brings both back at once, also on a coded sprint day. `/runlimit` and `/resume` never pass them. The
  reply says when the cap is lifted, and when the weekly pace holds back P2 and P3 starts.
- **Plan settings (BULLPEN-587):** `/plan` shows them. `/plan fivehour auto|on|off`: `auto` (default) follows what
  Claude reports, `on` always keeps the five-hour rules, `off` ignores the five-hour reading (an actual five-hour refusal from Claude still pauses until it resets). `/plan weekshare <1-100>|auto`
  sets how much of the week a full five-hour block counts as (default 10%); lower it on a plan with a bigger weekly
  allowance. Both apply from the next pacer decision, with no release. Only Kevin's typed messages change them.
- **Pause automatic starts (BULLPEN-429):** `/pause` holds every new automatic start from the next dispatch (refused with
  `starts_paused`, at the same check as a waiting release's hold); `/resume` lifts it. Kevin's own starts, running tickets
  and releases still go, unlike `/revoke 0`, which stops releases too. It is stored and logged like the live overrides,
  survives a restart and has no end time; `/sprint` and `/runlimit` alone show whether automatic starts are paused.
- **Live settings on the web (BULLPEN-428):** the Usage tab (`/api/usage` field `liveSettings`) shows the same status
  line as `/sprint`, read-only. The page cannot change it; only Kevin's Telegram commands do.
- **Predicted run cost:** the median `runs.usage_delta` of the last 10 runs that recorded one,
  or 0.10 when none has. `usage_delta` is the run's last five-hour reading minus its first.
  It is NULL when the run reported none, or when the delta is negative because the window
  reset mid-run.
- **Weekly pace** (`src/usage/weekly-pace.ts`, `src/usage/daily-pace.ts`): for `seven_day` and `seven_day_opus`, a run starts
  only while `used + run cost` is at or below the run's ceiling (reason `weekly_reserve`). Run cost is the predicted
  five-hour cost × 0.1 (a full five-hour window is about a tenth of a week).
  `used` is the last weekly reading plus one run cost for each run started since it (BULLPEN-435), so several starts on
  one reading cannot pass the ceiling together.
  A `seven_day_opus` or `seven_day_sonnet` reading more than 15 minutes old does not count while `seven_day` is fresh
  (BULLPEN-634), for the pace, the hard ceiling and the status line; a refusal from Claude still counts until its reset.
  `seven_day` itself always counts, however old, so the weekly cap never drops out.
  The ceiling is the lower of two limits:
  - **Daily cap** (`seven_day` only; `seven_day_opus` has just the reserve line): the day's level plus an even share of what is left up to 0.98, spread over the days until the reset.
    The day's level is the first weekly reading of the local day, or the reading that confirms a refill. P1 may use one
    more share. Nothing passes 0.98.
  - **Reserve line:** `0.98 − reserve per day × days to reset`, where the reserve is 0.10 for P2/P3 and 0.05 for P1.
    This keeps room for Kevin's own use.
  A `seven_day` reading with no reset time uses the last known reset while that reset is still in the future. With no
  known reset, and for `seven_day_opus` with no reset time, a fixed 0.80 ceiling applies.
  For `seven_day`, `retryAt` is 24 hours after the reading that set the day's level (at least an hour from now), or the
  time the reserve line admits the run if that is later, and never later than the reset. For `seven_day_opus` it is the
  time the reserve line admits the run.
  Releases and the question check skip the weekly pace (`skipWeeklyPace`), so the daily cap does not hold them back.
  Both also skip the run limit. The last weekly tries of the self-audit and the weekly reports skip the pace only.
- **Stale-reading slack (BULLPEN-533):** a ticket dispatch (Leon's or the automatic queue's) may pass the weekly pace
  line by up to 5 points when no run is active, the newest weekly reading is at least 3 hours old and no run has
  started since it. This wait is separate from the 15 min "stale usage" rule below. The hard ceiling still applies.

- **Usage sprint (BULLPEN-81):** from 2026-12-08 01:00 to 2026-12-11 00:00 Toronto sprint mode lifts
  both weekly limits, the daily cap and the reserve line, so P1 to P3 start up to 98% of the week. It ends by itself.
  The run limit still applies: `BULLPEN_SPRINT_MAX_RUNS`, or Kevin's `/runlimit`.
- **Hard ceiling:** nothing starts when use plus run cost would pass 0.98 on the weekly or five-hour
  window, P0 and Kevin's override included.
- **Sprint, Dec 8 to Dec 11 Toronto (BULLPEN-81; the Dec 22 to Dec 25 window was ended on 24 Dec 2026, Kevin's decision):** each five-hour block is used to the
  0.98 hard ceiling at any hour (the band ceilings below do not apply), and a five-hour `allowed_warning` does not
  block; only a limit or the 0.98 ceiling does. The weekly target stays 0.98. Outside a sprint the 0.50, 0.70 and
  0.90 ceilings stand, and they do not lower the BULLPEN-305 run ceiling near a weekly reset.
- **`allowed_warning`** on the five-hour window blocks new dispatch until its `resetsAt` (reason
  `usage_warning`), outside a sprint only. On a weekly window it no longer blocks by itself: the pace decides.
- **Release headroom (Kevin, 22 Dec):** a release (the release job, which skips the weekly pace) with less than
  3% of the five-hour block left is refused as `release_waits_for_reset`, with `retryAt` at the block's reset,
  so it waits for the reset instead of failing. It is not a reason to fall over to the API credit.
- **Kevin's override** (`src/usage/override.ts`): a ticket starts despite the five-hour warning, the weekly
  pace and the five-hour ceiling when Kevin's own typed Telegram message names its id and says
  regardless, anyway, override, or despite/ignore the usage limit or warning (with no "not" or "don't"), and Leon dispatches it with `override_usage`. Button
  taps, heartbeats and system turns never qualify. Pauses, stale usage, concurrency and the hard
  ceiling still apply. The `dispatch` event carries `usageOverride: true`.
- `usage_status` has a `weekly` line in plain words; the morning brief shows it while P2/P3 are held.
- **No five-hour window (BULLPEN-587, Claude Ultra):** a usage report that has a weekly reading and no
  `five_hour` entry means the plan has no five-hour limit. The old five-hour row is ignored, no five-hour
  ceiling or estimate applies. A weekly reading up to 3 hours old keeps normal run limits (BULLPEN-588): after
  15 min the predicted cost of every run since it was read is added to it. An older one, or one at 90% of the week or more, is stale usage after 15 min.
  A later `five_hour` reading restores the five-hour rules. Run costs are not measured without that window,
  so predictions keep using the last recorded runs.
- **Stale usage (degraded, BULLPEN-259):** the five-hour reading is unknown when there is none from the last 15 min.
  Concurrency then drops to one run in morning and daytime and two overnight, P0 and sprints included.
  Discretionary work (P3, docs tickets) starts only on an idle Bullpen with no `usage_pause` event in the
  last 5 h; important work (P0-P2) the same in morning and daytime, and overnight beside one run even after a
  pause. Otherwise the reason is `stale_usage`. A start that passes is paced on a conservative estimate:
  every window counts each run started since its reading (all runs of the last 5 h when there is no
  five-hour reading) at the predicted run cost, and the five-hour ceilings, weekly pace and hard ceiling
  apply to that. Before
  deciding on a stale reading the pacer refreshes it (BULLPEN-157) with the usage probe: the SDK's
  usage call on a query that never runs a turn (no model tokens; 20 s timeout), at most once every
  5 min. Starts that arrive while a refresh runs wait for it, so a burst makes one refresh. When the
  refresh fails, the refusal is still `stale_usage`, carries `usageRefresh: "failed"` and a `retryAt`
  when the next refresh may run. A failed or hung token read fails only that refresh; any other probe
  error, or a reply with no rate limits, logs `usage_probe_unavailable` and turns the probe off until
  restart: stale refusals then carry `usageRefresh: "unavailable"` and no `retryAt`, and the pacer
  learns usage only from coordinator and Leon `rate_limit_event`s. The share of start refusals that
  were `stale_usage` over the last day (target under 10%):
  `SELECT SUM(1 + COALESCE(json_extract(payload, '$.repeats'), 0)) AS refusals, ROUND(100.0 * SUM((json_extract(payload, '$.reason') = 'stale_usage') + CASE json_extract(payload, '$.repeatedReason') WHEN 'stale_usage' THEN json_extract(payload, '$.repeats') ELSE 0 END) / SUM(1 + COALESCE(json_extract(payload, '$.repeats'), 0)), 1) AS stale_pct FROM events WHERE kind = 'refused' AND ts >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day');`
  Repeats that no later event has counted yet are in the `refusals` table (`repeats`).
- **Usage turn (BULLPEN-603):** when the usage call gives no rate limits, the probe takes one Haiku turn with no
  tools, settings or MCP servers and reads its `rate_limit_event`. This works with the inference-only setup token,
  so it costs a few hundred tokens at most once every 5 min, only when a stale reading is about to be decided on.
- **Usage telemetry state (BULLPEN-259):** `usage_status`, `/api/usage` and the overview line carry
  `telemetry`: `normal` (fresh readings), `degraded` (readings missing or stale; its detail names the
  probe's last miss) or `exhausted` (a pause, a rejected window, or a window at the hard ceiling,
  estimate included: every new subscription run waits). The monthly API-credit cap is separate and holds
  in every state: dispatches run one at a time (the supervisor's dispatch queue) and the cap is rechecked
  with no await before the run's $10 reservation is logged, so simultaneous starts cannot both pass it
  (supervisor test "in-flight API-credit runs count their reservation toward the cap"); a run that
  reports no cost is charged its streamed token cost (BULLPEN-172 test); and missing or stale usage
  (`stale_usage`) is never a reason to fall over to the API credit at all.
- **Why the probe reports no rate_limits (BULLPEN-259):** in the SDK 0.3.334 binary Claude Code sets
  `rate_limits_available` to "claude.ai subscriber and the token has the `user:profile` scope", and asks
  the plan usage endpoint only then; otherwise `rate_limits` is null. A bare long-lived token in
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, inference-only) is the likely cause; this was
  read from the SDK code, not checked against the production token. The `usage_probe_unavailable` event and
  `telemetry.detail` carry the SDK's `rate_limits_available` and `subscription_type`. Until a token
  with the profile scope is in the vault, readings come only from coordinator and Leon
  `rate_limit_event`s and the pacer runs degraded between runs. To check live (prints no secret):
  `docker exec bullpen node dist/usage/probe-check.js`; its `probe error:` line names the cause.
- **Usage probe check (Task B4a Step 0).** Before the probe is wired in, run once on Jonas:
  `docker exec bullpen node dist/usage/probe-check.js`. It reads the OAuth token from the vault the
  way the app does, prints the latest stored `five_hour`/`seven_day` readings, runs the probe,
  waits about 20 s, runs it again, then prints `rate_limits: non-null|null`,
  `five_hour delta: <x>` and `VERDICT: enable|keep-disabled`. The verdict is `enable` only when both
  probes returned rate limits and `five_hour` moved by less than 0.01. Exit code 0 = enable,
  2 = keep-disabled, 1 = error. It never prints a secret, opens the database read-only (it records
  no readings) and does not start the app or touch the pacer.
- **Priority:** Workbench P0 tickets skip the pace, ceilings and warnings. They never pass a pause, the
  stale-usage rule, the hard ceiling or the overall run ceiling of 3 runs at once across all repos. P1–P3 obey every limit whoever asked,
  except Kevin's override above. A
  ticket with no valid priority counts as P2. Whether Kevin or a system turn started the
  dispatch is logged (`dispatch` event `payload.auto`) and changes the verdict only through the override.

**Pause behaviour.** A `rejected` reading on any window, or a coordinator ending on
`limit_hit`, pauses all dispatch (P0 included, reason `usage_paused`). The pause lasts until
that window's `resetsAt` + 120 s, or 30 min from now when no reset time is known. A `limit_hit` with no
rejected window waits for the five-hour reset (from the run's stream, else the recorded reading), never
the weekly one. The pause is
stored in `pacer_state`, so a restarted Bullpen keeps refusing until it ends. A later pause can
only extend it. Bullpen logs `usage_pause` when the pause is set or extended. At the first
dispatch attempt after the pause ends, it clears the pause and logs `usage_resume`.

Tables: `usage_windows` (the latest reading per window) and `pacer_state` (the single pause
row). Both are created at startup. `runs.usage_delta` is added to existing volumes by a guarded
`ALTER TABLE`.

## Claude usage rows for Workbench (BULLPEN-219)

Bullpen's own SDK queries and the coordinators it starts on Jonas keep no Claude Code logs under
`~/.claude`, so Bullpen reports their usage itself (`src/usage/usage-rows.ts`).

Workbench's receiver is BENCH-237. A count, cost or model Bullpen did not measure is sent as `null` (Workbench
keeps it unknown and its report counts the unknown rows), never as a stand-in 0.

- One row per coordinator attempt (one claude process, one session), keyed `<session_id>:<ticket>`, with the
  run id, attempt number and chosen model. It is stored, every number unknown, as soon as the attempt
  names its session, so a crash or restart mid-attempt still leaves it; when the attempt ends its numbers fill it.
  The tokens are the result line's `modelUsage` summed over every model (as its `total_cost_usd` is; top-level
  `usage` only when `modelUsage` is missing), and each model's share is kept in `model_usage`.
  An attempt that ended before its result line is flagged `interrupted`: its streamed input and cache tokens and
  their priced estimate stand in, its output count (a streamed placeholder) is unknown and flagged
  `output_placeholder`; with nothing streamed, everything is unknown.
- One row per SDK query of Leon's chat, triage, the audit, the blog drafter, the live check, the message router,
  the shadow judge and the usage probe's fallback turn, with no ticket (Workbench's unattributed bucket), keyed
  `<session_id>:unattributed:<result uuid>`: Leon's session is resumed across turns, so each turn is its own row.
  A turn whose own totals cannot be known is a row of unknowns flagged `usage_unknown`; a query that ended
  without a result line (it threw, or its caller stopped reading) is a row of unknowns flagged `interrupted`,
  keyed by its first message's uuid.
- **First call of a run (BULLPEN-701):** each run that started a coordinator has one `first_call` event: `runId`, `tools`
  (the tool names Claude Code reported at start), and `inputTokens`, `cacheWriteTokens` and `cacheReadTokens` of the
  run's first model call. A figure the output did not give is `null`, which means unknown; `0` is a measured zero. An API
  error line is not a call. A run that ends, or is cut off by a restart, before its first call gets the event then.
- Rows are stored in `usage_rows` first, then posted to `POST /api/usage-rows` as agent `bullpen` with
  `idempotency_key`, `session_id`, `task_id` (null when unattributed), `source` (`coordinator` or the SDK
  workload), `machine` (`jonas`), `model`, the raw `input_tokens`, `output_tokens`, `cache_read_input_tokens`,
  `cache_creation_input_tokens`, `estimated_cost_usd`, `quality_flags` (null when there are none, so a later
  post can still add them), `recorded_at`, `run_id`, `attempt`, `chosen_model` (the model Bullpen started a
  coordinator attempt on, null for other rows) and `model_usage` (each model's four token counts,
  null when unknown or when there are more than 20 models). Workbench keeps all of them past Bullpen's 30 days.
- The key is the idempotency key on both sides. Storing a key again only fills what is still unknown, never a
  measured value or `recorded_at`. The exception (BULLPEN-387) is a row flagged `interrupted`: a later fully
  measured report of its key replaces the streamed counts, estimate, model and flags (Workbench does the same,
  BENCH-279). A row that was filled or replaced is posted again, also when that happens while it is being sent:
  Workbench answers 200 (filled) or 409 (nothing new), both counted as posted. So a retried post or a claim moved
  to another run never counts a session twice, and a replay is safe.
  A failed post (Workbench down, or a 404 while the endpoint is not live) ends the round and leaves the row
  pending for the next one (see "One outbox" below). A 400, 413 or 422 marks the row
  `refused_at` so it never holds up the rows behind it. A round drains the whole backlog, 50 rows per read. Each
  failure is logged once as a `warn` event with stage `usage_rows` (again after a post goes through), and a
  failure to log it never fails the run or Leon's reply. Rows older than 30 days are deleted; pending ones
  dropped that way are logged.
- A volume from before unknown counts has its table rebuilt on startup; a pending row stored then with no model
  and every number 0 measured nothing and goes out as unknown. Rows Workbench already took stay as they are.
- Dollars are list-price estimates (the SDK's `total_cost_usd`, or the BULLPEN-172 token pricing), never a bill.
- The web Usage tab shows the last 7 days by ticket, with no-ticket work as "Unattributed" and every
  amount marked "(est.)". Unknown counts are left out of its sums, and a line under the table says how many
  sessions stopped before Claude reported all their usage.

### One outbox (BULLPEN-382)

Usage rows and agent run reports are sent by one outbox (`src/workbench-outbox.ts`), each from its own table. A new usage
row, the end of a run and startup each start a round, and every round sends what is pending of both. So a report an outage
held back goes out with the next usage row, without waiting for another run to end. When one endpoint does not answer,
the round goes on with the other.

The outbox also carries the "Owner message record" comments of a new ticket (`src/owner-message.ts`, BULLPEN-849). Their
text is stored in `owner_message_parts` when Workbench has answered the create, and each part's row is deleted once it is
on the ticket. A part that was tried before is looked up on the ticket first, so a lost answer does not post it twice.
After 7 days the ticket gets one note that the words could not be saved in full.

A post that keeps failing is given up after 7 days (BULLPEN-791): its row is marked refused, an `error` event with stage
`workbench_outbox` names it, and Leon's log says what was lost. A run container gives up on output Bullpen has not taken
for 12 hours: it stops the command and keeps the output in its spool file.

## Agent run reports for Workbench (BULLPEN-222)

Each coordinator run posts one report to Workbench's `POST /api/agent-runs` when it ends
(`src/coordinator/run-report.ts`). `GET /api/agent-runs/summary` counts them per agent and UTC start day.

- **Identity.** `run_key` is Bullpen's run id. It stays the same over the run's attempts (a retry after a crash or a
  self-check restart is the same run) and over every post. A ticket dispatched again is a new run with a new key.
  Workbench keys a run by agent and `run_key`, and every post goes out as the run's own agent.
- **Stored first.** The `run_reports` row opens once the ticket is claimed and is checkpointed at each line the
  coordinator says and each heartbeat. The end closes it once and freezes it, so a replay carries the same numbers.
  A post Workbench did not take goes with the outbox's next round (see "One outbox" above); 409 counts as posted; a 400, 413 or 422 sets
  `refused_at`. Each failure is a `warn` event with stage `run_report`. Posting never holds a run slot.
- **Outcome.** `succeeded` is a done, an open pull request in PR mode, or work Bullpen saw on main that waits only for
  its release (the ticket is blocked, the run is over). Everything else is `failed`: blocked, timed out, stopped, a lost
  claim, a usage limit, a setup failure, an interruption. Workbench has no third value. Merged work whose release wait
  Bullpen did not set (a held ticket, a commit it could not verify) also counts as failed.
- **Not reported.** A start that ended before the work began (claim refused, project paused, text changed), a run
  stopped by `/ship now`, and a run already going when this table was first deployed.
- **Duration.** From Bullpen's start of the run (before the claim) to the end of its cleanup.

| How the run ended | `duration_seconds` ends at | `turns`, `tool_calls` |
| --- | --- | --- |
| Finished, blocked, timed out, stopped | the end of cleanup | all attempts, summed |
| Waits for Keg's self-deploy | the hand-off, never Keg's later decision | all attempts |
| Bullpen shut down | the shutdown | tool calls so far |
| Bullpen was killed | the last checkpoint (at most one 10 minute heartbeat early) | tool calls so far |

Claude reports turns only in an attempt's result line, so an attempt that was cut off adds 0 turns. Do not read a low
turn count of a failed run as little work.

### Run duration and slot occupancy

A slot is an entry in the supervisor's active runs, the number the pacer compares with the run cap.
`duration_seconds` is a close proxy for the time a run held its slot, not the same number:

- The slot is taken when the run starts (with `started_at`) and given back after cleanup **and** the revoke of the run's
  Keg credential. The revoke is outside the duration, so occupancy is slightly longer.
- Setup, the guarded push, the live check and cleanup hold the slot, and are in the duration, although no model runs.
- Starts that ended before the work began held a slot briefly and are not reported; nor are `/ship now` stops. Sums
  of durations are therefore a lower bound of occupancy.
- **A released wait ends occupancy.** A run that hands its ticket to a wait (its release, Keg's self-deploy or
  Kevin's tap, an open pull request, a dependency) leaves the active runs then, however long the ticket stays blocked.
  Do not use `runs.ended_at` for this: a run awaiting Keg or a pull request gets its `ended_at` when the wait resolves.
- Waiting before a start (Ready queue, pacer, holds) holds no slot. Bullpen's own SDK work (triage, audit, Leon)
  holds no run slot and has no report.

**Overlapping workers.** Durations of runs that overlap add up to more than the clock. For a window W with cap C, clip
each run to W first, then:

- slot-seconds used = the sum of the clipped durations; mean slots busy = that sum / W; utilisation = that sum / (C x W);
- time with any worker busy = the length of the union of the clipped intervals, never the sum.

Example: runs at 0-60 min and 30-90 min in a 120 min window with cap 3 use 120 slot-minutes, are 1.0 slots busy on
average, 33% utilised, and have a worker busy for 90 minutes. The cap changes (sprint, live override), so split W
where it does. The summary endpoint gives only a daily count and mean, which cannot show overlap: use the run rows'
`started_at` and `duration_seconds`, and note that the summary files a run that crosses midnight UTC under its start day.

## Usage failover chain (BULLPEN-159)

When the subscription has no room for a start, Bullpen falls over in this order:

1. **Claude subscription (OAuth).** Every run uses it while the pacer admits the start.
2. **The plan's Anthropic API credit** (secret `anthropic-overflow-key`). Automatic, for autonomous starts
   (heartbeat, jobs, Leon's own turns) and Kevin's alike, in normal priority order.
3. **OpenRouter** (secret `openrouter-overflow-key`). Last resort, only for a ticket Kevin names in his own turn.

- **Usage refusals.** Only these fall over: `usage_paused`, `usage_warning` (five-hour warning), `daytime_reserve`
  (the five-hour ceiling, or the hard ceiling on the five-hour window) and `weekly_reserve` (weekly pace, or the
  hard ceiling on the weekly window). `concurrency` and `stale_usage` still refuse: with usage unknown the
  subscription may well have room. A run off the subscription is not bound by the five-hour or weekly limits, but the
  overall run ceiling still holds (P0 included, as on the subscription), and so does every other dispatch rule.
- **The API credit waits for the real limit (BULLPEN-697).** For ticket runs, the Ready list and the release
  reviewer, a usage refusal is not enough: the subscription must have a current rejection, or a weekly reading of 98%
  or more. A refusal from pacing below that (five-hour warning or reserve, weekly pace) waits. OpenRouter for a
  ticket Kevin names is unchanged.
- **Tier 2, the API credit**, is used when all of these hold: a usage refusal with the limit really reached; `BULLPEN_API_CREDIT_MONTHLY_USD`
  above 0 (default 100, the plan's monthly credit); Kevin has not sent `/apicredit off`; this month's API-credit
  spend is under that cap (for ticket runs, the cap minus `BULLPEN_API_CREDIT_RESERVE_USD`); the key is in the vault;
  the API has not reported the credit used up in this window; and no monthly spend limit block is set.
  The heartbeat's Ready list counts such a ticket as admissible, so autonomous work keeps going on the credit.
- **Tier 3, OpenRouter**, is used when all of these hold: a usage refusal; tier 2 unavailable (cap 0, switched
  off, cap reached, key missing, or credit reported used up); the dispatch comes from Kevin's own typed Telegram
  turn naming the ticket and saying to go past the limit (the usage override, `src/usage/override.ts`;
  `autonomous: false`); the OpenRouter switch is on; `BULLPEN_OPENROUTER_MONTHLY_USD` (default 25) is above 0 and
  this month's OpenRouter spend is under it; and the key is in the vault. Autonomous dispatches never use OpenRouter,
  P0 included.
- **Switches** (exact text, handled by Bullpen, never by Leon; each appends an `answer` event and replies with the
  new state and a `Backup billing: ...` line). Leon has no tool that changes either switch. Both are stored in
  SQLite (`failover_switches`) and survive restarts; a switch that cannot be read counts as off.
  - `/apicredit off` and `/apicredit on`. Default on. `/apicredit on` also clears a "credit used up" mark.
  - `/openrouter off`, `/openrouter on` and `/openrouter on <N>h` (N from 1 to 72). Default on; a timed on reads
    as off once its N hours are up. `/openrouter on` clears a "credit used up" mark.
  - A message that starts with `/apicredit` or `/openrouter` but is not exact gets
    `Use exactly /apicredit on or /apicredit off.` or
    `Use exactly /openrouter on, /openrouter on <N>h (N from 1 to 72) or /openrouter off, for example /openrouter on 6h.`
    and never reaches Leon.
- **Credentials.** A run's env holds exactly one Claude credential: `CLAUDE_CODE_OAUTH_TOKEN` (subscription);
  `ANTHROPIC_API_KEY=<key>` (API credit); or, for OpenRouter, exactly `ANTHROPIC_BASE_URL=https://openrouter.ai/api`,
  `ANTHROPIC_AUTH_TOKEN=<key>` and `ANTHROPIC_API_KEY=` (present, empty), never `CLAUDE_CODE_OAUTH_TOKEN`. The
  self-deploy reviewer-auth file carries the same credential. Both keys are registered with the redactor when read
  and never logged.
- **Budgets.** Each run off the subscription gets `claude -p --max-budget-usd` of $10, or what is left of its
  provider's monthly cap when that is less. A retry gets only what the earlier attempts left. Spend is counted per
  provider per local month (`BULLPEN_TZ`); for the API credit the month runs from `BULLPEN_API_CREDIT_RESET_DAY`
  (BULLPEN-171), and the usage page (`/api/usage`, `apiCredit`) and the `Backup billing` line show that window and
  its spend. Each run logs an `overflow_run` reservation
  `{ runId, provider, costUsd: <budget>, reserved: true }` at its start and its final `{ runId, provider, costUsd }`
  at its end; spend counts the final cost if logged, else the reservation. `overflow_run` events without a
  `provider` (before BULLPEN-159) count as `anthropic`. An attempt that reports no valid `total_cost_usd` is
  charged its whole granted budget. The first refusal by a provider's cap in a local month logs one `error` event
  (`stage: 'overflow_cap'`, with `provider`) and sends Kevin one `question` notice naming the variable to raise.
- **Credit used up.** When a run on either key reports a billing error (`error: billing_error`, or "credit balance
  is too low"), the attempt is not retried; the ticket is released back to Ready (no `usage_pause`); one `error` event
  (`stage: 'credit_exhausted'`, with `provider`) is logged; and that tier stays closed for the rest of the local
  month (for the API credit, until its reset day), until Kevin's next `/apicredit` or `/openrouter` command. The subscription is not paused for it. The next
  start then falls over to the next tier, or waits. There is no switch of tiers in the middle of a run.
  BULLPEN-160: if an API-credit run ends this way and its start was Kevin's own naming the ticket (the tier 3 rule
  above), Bullpen releases the ticket and then starts it once more on OpenRouter, provided the switch is on, the key
  is in the vault, the month's spend is under the cap and the overall run ceiling allows. The retry is on OpenRouter
  even if the subscription has room again, and it is never retried itself.
  The retry runs only on the ticket text the first run claimed; if the title, description or acceptance changed, it is
  released without starting. `/pause` does not stop this retry, because it continues a start of Kevin's. Stopping the
  run before the retry starts cancels it and blocks the ticket like any stop, and nothing starts once Bullpen is
  shutting down. Autonomous starts are only requeued. A
  run recovered after a Bullpen restart is not retried.
  A subscription run reads a billing error exactly as before (an error, or a usage limit when one was reported).
- **Monthly spend limit (BULLPEN-697).** The Console's own spend limit follows the UTC calendar month. A run or
  reviewer call on the key refused with "You have reached your specified (workspace) API usage limits" or
  `enforced_spend_limit_reached` or `contract_spend_limit_reached` requeues like a used-up credit, logs one `error` event (`stage: 'spend_limit'`) and
  closes the API-credit tier until 00:00 UTC on the 1st, or until `/apicredit on`. The subscription is not paused.
- **The release reviewer on the key (BULLPEN-697)** may use the whole amount. Its budget (at most $10) is one total for
  the whole review: on the key the review parts run one at a time, each with all that is left as `--max-budget-usd`,
  an unreported call keeps its share, and no call starts once nothing is left. An `overflow_run` reservation is written just before the review starts and replaced by
  the cost the reviewer process reports; a lost result keeps the reservation. If the key refuses it, or no credit is
  left when it would start, the release is deferred, not refused.
- **Essential calls on the key (BULLPEN-697).** Leon's chat and wakes, the message router, the close judge and the live
  check try the subscription first. Only when the rate limit itself failed the call (not pacing, an overload or a
  timeout), extra usage is not in use and no tool has run
  yet, the same call runs once on the API key, with at most $5, logged as `overflow_run` with its `workload`. It may
  use the whole amount, reserve included, and obeys `/apicredit off` and both refusal marks. The next call tries the
  subscription again; one turn uses the key at most once.
- **Rate limits off the subscription.** A rate limit on an API-credit or OpenRouter run requeues the ticket; it
  never pauses the subscription (`pacer.onLimitHit` and the `usage_pause` event are for subscription runs only).
- **Records.** The `dispatch` event's `payload.overflow` is `true` for a run off the subscription and
  `payload.tier` is `subscription`, `anthropic` or `openrouter`. Leon's `usage_status` tool (`backupBilling`) and
  the morning brief show both switches and each tier's spend this month against its cap.
- **Hard backstop:** set a credit limit on the OpenRouter key in OpenRouter's dashboard (at or below
  `BULLPEN_OPENROUTER_MONTHLY_USD`); Bullpen's caps are soft (a run can overshoot its budget slightly).
- **`/urgent <id>`** (Task B5) still sets and clears its flag, but the flag no longer gates anything: the API
  credit is automatic. Its replies say so.
- Jobs that call the pacer directly (Tess's triage, the weekly audit) still run on the subscription only.

## Messaging policy (notices)

Every Telegram send goes through one `Notifier` (`src/messaging/notifier.ts`); `telegram.ts` is
its only caller. A test scans `src/` and fails if any other file calls `telegram.send` or builds
the Telegram client.

| Kind | Sent by | Policy |
|---|---|---|
| `conversation_reply` | Bullpen, for Leon's reply to Kevin's own Telegram message | always sent |
| `command_reply` | Bullpen, for `/approve`, `/revoke`, `/urgent`, `/publish` and other owner commands | always sent |
| `question` | `ask_kevin`; Bullpen when a provider's monthly failover cap first refuses | always sent |
| `approval_request` | Bullpen, for a proposed standing rule, a blog draft, or a self-deploy parked for keg-stamper | always sent |
| `brief`, `digest`, `command_reply` | scheduled jobs; `/ship` status; act-and-tell; Bullpen's line when a parked self-deploy resolves | always sent |
| `exception` | Leon's `notify_kevin` (category `exception`) | deduped and capped |
| `rule_fired` | Bullpen, code only; also accepted from `notify_kevin` | deduped and capped |

- **Replies of system turns are never sent.** Heartbeat, job and system turns have no voice: their
  reply text is discarded. They reach Kevin only through `notify_kevin` or a code-sent notice.
- **Dedupe:** an `exception` with the same `ref` is sent once per 24 h. A `rule_fired` notice is sent
  once per `ref` forever. A notice without a `ref` is deduped on its text.
  BULLPEN-53: Leon never picks the ref. `notify_kevin` takes `tickets` (the ticket ids) or a fixed `cause`
  (`service_down`, `dispatch_cap`, `usage_limit`, `telegram_down`, `workbench_down`, `keg_down`, `other`, with an
  optional one-word `subject`, required for `other`), and the notifier builds the ref in code (`noticeRef`):
  `<kind>:cause:<cause>[:<subject>]`, else `<kind>:tickets:<sorted ids>`. The same outage or cap reported in other
  words, or the same tickets in another order, is one notice.
- **Repeated questions (BULLPEN-53):** `ask_kevin` refuses a question while one about the same tickets (the
  ticket field plus ticket codes in the text; for none, the same words) is open: asked since Kevin's last message,
  under 7 days old, not answered and not tapped.
- **Answered decisions (BULLPEN-200):** a question Kevin already answered is not sent again. `ask_kevin` with a
  ticket and a `decision` name that Kevin answered on that ticket in the last 30 days (any answer of his own, a hold
  such as "Not yet" included) returns `not sent:` with his earlier answer and its date, for Leon to act on. A run's
  screenshot choice (BULLPEN-122) is not posted (no album, no question) when Kevin answered a choice on that ticket
  with the same pictures (a SHA-256 of the album, stored on the ask as `album`) by picking a design that is offered
  again; new pictures are a new question whatever their labels, and "None of these" or a question withdrawn unseen is
  no pick. The `not sent:` line with his pick is the outcome of the run's `choice_ask` event (supervisor.ts).
  The "release together" approval the ticket asked to remember is not needed: since BULLPEN-201 every release ships
  main as a whole with every unreleased ticket on it and nobody is asked (see "Self-deploy" and the release job).
- **Taps (BULLPEN-53):** acknowledging a tap (`answerCallbackQuery`, then removing the buttons) is retried like a
  send, and the buttons are removed even when the spinner could not be stopped. Only Kevin's first tap on a
  question counts (recorded as an `answer` event, command `ask_tap`); a later tap on it, or on a question already
  answered, is logged as a `warn` (`ask_tap_repeat`) and starts no Leon turn. In a project topic (BULLPEN-770) a tap on a
  ticket question counts only once the answer is saved: a failed write says "Not saved" with the buttons again. A tap on
  any other question goes to Leon as in the private chat; if it fails before Leon has it, the question is opened again
  (`ask_tap_reopened`).
- **Cap:** at most 6 `exception` plus `rule_fired` notices are sent per local day (`BULLPEN_TZ`).
  Further ones are held (`notices.held = 1`) for the next brief, which collects them with `takeHeld()`.
- **Retry and resend (BULLPEN-55):** `telegram.ts` retries a failed `sendMessage` after 1 s, 3 s and 9 s
  (network error, timeout, HTTP 429 honouring `retry_after` up to 30 s, or 5xx; a 400 is never retried), logging
  each retry as an `error` event. If every try fails, the notifier keeps the notice (`notices.pending_send`, with
  its buttons, layout and how many bubbles were already delivered) and `notify` returns `queued`. Queued notices
  are resent oldest first every minute and before any new notice (which waits behind them), so Kevin reads them
  in order and never gets a delivered bubble twice. A resend is one try without backoff (the next resend is the
  retry), so a new notice waits at most one try behind the queue. A resend refused for good (4xx) deletes the
  notice (so its ref dedupes nothing) with an `error` event (stage `notice_resend`). A notice that has failed 5 resends
  steps aside, so the ones behind it and new ones are still tried; after 3 failures in one pass the pass stops. After 1440 resends (about a day)
  Bullpen gives the notice up, deletes it, and puts "Telegram kept refusing a message" with its text in Leon's log and so
  in the next brief (BULLPEN-763). Every new retry goes through `tryWithLimit` in `src/retry-limit.ts`, which refuses to
  run without a limit and a text that says what is lost. The morning brief is given up after 23 hours; the note about waiting
  decisions is never given up, and each day of refusals leaves an `error` event with stage `notice_still_trying` (BULLPEN-791). At most 100 wait; past that a failed send, or a new notice behind them, throws as before. A queued
  `exception` or `rule_fired` notice is checked against the daily cap again when resent, and held for the brief past it. A notice whose
  stored text differs from the sent text is never queued. A send that timed out after Telegram
  accepted it may still arrive more than once, once per try that timed out that way. This is accepted (BULLPEN-348):
  `sendMessage` has no idempotency key and the Bot API has no method that reads a bot's own chat back, so a retry
  cannot check for the message first, and giving up after a timeout would lose approvals and alerts. A repeated
  message is harmless; a lost one is not.
- **Stale messages are edited in place (BULLPEN-100):** the notifier keeps the Telegram `message_id` of every notice
  sent as one bubble (`notices.message_id`). An unanswered ticket question (ask_kevin with a ticket, or the brief's
  one question per message, ref `ask:<id>`) is checked every 5 minutes (`stale-asks.ts`, one Workbench read per open
  question): once its ticket is no longer blocked, is blocked on something else, or was asked again, a status line
  (`Status: done`, `Status: replaced by a newer question`, ...) is added under the question and its buttons are
  removed (`editMessageText`). A self-deploy approval notice gets `Bullpen update: <how it ended>.` in place of its
  "update ready" lead and recommendation when the self-deploy resolves.
  Never edited: a message Kevin tapped a button on (`notices.settled = 'answered'`), an answered ticket question, a
  message sent 48 h ago or earlier (Telegram refuses; nothing is sent), and a notice sent in several bubbles. Each
  message is edited at most once (`settled = 'edited'`); a failed edit is logged (`error`, stage `notice_edit`) and
  not retried (`settled = 'edit_failed'`).
- **Silent overnight:** every send from 23:00 to 07:00 `BULLPEN_TZ` (the overnight band) sets Telegram
  `disable_notification`. Nothing is held for being overnight.
- **Ticket notices (BULLPEN-80):** a notice about a ticket reads like a short note from a colleague to someone
  who has forgotten the ticket: what changed and why, then what Kevin needs to do. No ticket code, release,
  deploy or run id, or commit hash (Kevin acts in keg-stamper or with buttons, never by id). The "what and why"
  is the ticket's stored plain summary: each coordinator writes `plain: {what, why}` in its result file, and
  Bullpen keeps the latest per ticket with the run that wrote it (table `ticket_summaries`, redacted, cleaned to
  one line without quotes, links, @handles or ticket codes of Bullpen's projects). Self-deploy notices and
  recent_runs use a summary only for the run that wrote it. Templates never call a model; with no summary they quote the
  Workbench title. Examples (illustrative):
  - `Bullpen update ready: the ticket titled “…”` / `No verified review result is attached. Full list
    and approve in @KegStampBot: …`. A release-job approval has a middle line, `Why it needs you, from the AI release review: …` (the reviewer's reason),
    and recommends approving only when the recorded verdict on that release is clean.
  - `Live now: Small tickets now wait for a quiet hour to run, to stretch the weekly usage budget. Nothing for
    you to do.`
  - `Rolled back: … It failed its health check after going live, so Keg put the previous version back. Nothing
    for you to do.`; `Not shipped: … It was rejected in keg-stamper, so nothing changed.`; other failures say
    what went wrong in a plain phrase and point at Workbench.
  Blocked, stuck, exception and dispatch-cap notices are Leon's
  (notify_kevin): his persona carries the same rule, `recent_runs` gives him each ticket's `plain` summary, and
  notify_kevin refuses text that names a ticket of a Bullpen project by its code (the code belongs in `tickets`).
  The brief names a ticket by its title, else its stored summary.
- **Standing-rule notice:** the first successful dispatch of a ticket under a standing directive other
  than #0 sends `Standing rule #<id> started work on <project>: “<title, without ticket codes>”. Nothing for you
  to do.`, deduped on `<directive id>:<ticket>`. Bullpen sends it from the `dispatch` tool, not Leon.
- **Overflow cap:** the first refusal by a provider's monthly cap in a local month (the `overflow_cap`
  event) also sends one `question` notice to Kevin, in the same plain style: what ran out, what it means, and
  the variable to raise if he wants more (`BULLPEN_API_CREDIT_MONTHLY_USD` or `BULLPEN_OPENROUTER_MONTHLY_USD`).
- **Plain words (BULLPEN-79):** after redaction, every notice has file names, paths and commit hashes
  replaced by plain words ("a file", "3 files", "a folder"; hashes, and Keg ids of the same shape, are
  dropped), whoever wrote the text. Links and bot commands are kept; code blocks are rewritten too. A "Details:" section (up to the next blank line) is not sent: coordinators write a
  blocker reason as a plain summary line, then paths and logs under "Details:" for Workbench. Button labels
  are rewritten the same way; labels that would then read alike get their option number. The `notices` table keeps the text as sent
  (queued notices are resent from it); a ref-less alert dedupes on its text before the rewrite. Leon's persona and his ask_kevin and notify_kevin tools carry the rule.
- **keg-stamper (not Bullpen's code):** Keg's approval bot has the same problem, but it lives in Keg's
  jonas-config repo, which is not a Bullpen project, so Bullpen does not change it. Next step for Kevin:
  file a ticket in the Keg project titled "keg-stamper: no file names, paths or commit hashes in approval
  messages", asking for the diff summary as plain words or a count ("6 files changed") instead of file names
  and commit ranges.
- **Record:** the `notices` table (`id, ts, kind, ref, sent, held, text`) keeps every notice sent or
  held, with the text redacted; every outcome (`sent`, `deduped`, `held`) also logs a `notice` event.
  The table is created with `CREATE TABLE IF NOT EXISTS`, so an existing volume gets it on start.

## Scheduler and built-in jobs

The scheduler checks the `jobs` table every 60 s (local `BULLPEN_TZ` time). It runs a job once
per fire time. A fire time missed while Bullpen was down runs once on start if it is at most 3 h
late; older ones are logged `job_skipped` (reason `missed`). A job still running when its next fire
time comes is skipped (`still_running`). Each run logs `job_run` with its status (`ok` or `error`); a job that
decides not to run logs one `job_skipped` with its reason instead, for example the pacer's `stale_usage` (BULLPEN-195); a job that throws logs an `error` event (`stage: job`) and never stops the loop.
A slot is saved as started before its job runs (`jobs.started_fire_at`). When Bullpen stops during the job, the next
start does not run that slot again: it logs one `job_run` with status `interrupted`, and a job delivered to Telegram also
sends Kevin one message that its report may be missing. The job runs again at its next fire time (BULLPEN-736).

Seeded at every start (`INSERT OR IGNORE`; only the heartbeat schedule is refreshed from
`BULLPEN_HEARTBEAT_MINUTES`, and a job's `active` flag is never touched):

| Job | Kind | Schedule | What it does |
|---|---|---|---|
| `heartbeat` | `heartbeat` | `every <BULLPEN_HEARTBEAT_MINUTES>m` | See "Heartbeat" |
| `morning-brief` | `brief` | `days mon,tue,wed,thu,fri,sat 08:00` | Brief to Kevin |
| `weekly-digest` | `digest` | `days sun 08:00` | Weekly digest (replaces Sunday's brief) |
| `overnight-kickoff` | `overnight_kickoff` | `daily 23:00` | Heartbeat that always wakes Leon |
| `secret-rotation` | `rotation` | `daily 03:30` | See "Secret age and rotation" |
| `self-audit` | `audit` | `days sat 01:00` | See "Self-audit" |
| `self-audit-retry` | `audit` | `days sun,mon 01:00` | Retries a self-audit the pacer deferred or that failed (see "Self-audit") |
| `weekly-patterns-report` | `report` | `every 60m` | See "Weekly reports" |
| `weekly-token-report` | `report` | `every 60m` | See "Weekly reports" |
| `weekly-complexity-report` | `report` | `every 60m` | See "Weekly reports" |
| `backlog-triage` | `triage` | `every 30m` | Tess triages every new ticket (`needs_spec` and new Ready ones; see "Triage (Tess)") |
| `blog-draft` (opt-in) | `blog` | `BULLPEN_BLOG_SCHEDULE` | Only while that variable is set; see "Leon's blog" |
| `housekeeping-<task>` | `housekeeping` | the task's own | One per housekeeping task; see "Housekeeping" |

Leon's `prompt` jobs are described in "Scheduled jobs (Leon)".

- **Brief and digest** are built in code from the event log (no model call) and sent as `brief` /
  `digest` notices. The brief covers the time since the previous brief: done, blocked and stuck
  counts per project, latest usage, the Ready count across configured projects, open questions and
  the notices held by the daily cap (cleared only once the brief was sent), and a triage line (see
  "Triage (Tess)"). The digest covers the
  week: per-project counts, top blocked reasons, peak usage, overflow spend, standing rules fired and
  the Ready count. If Workbench cannot be asked, the brief's `Could not check:` line names the ready count and an
  `error` event (`stage: brief_ready_count`) is logged. Where work waits (`brief_flow`) and dependency health
  (`brief_dependencies`) are named the same way in the brief and the digest (BULLPEN-719).
- The heartbeat, the overnight kickoff and the run-end heartbeat share one queue, so beats
  never interleave. The run-end heartbeat is started without waiting: a coordinator's end never
  waits on a Leon turn.

## Housekeeping (BULLPEN-212)

Scheduled clean-ups run in code, with no model. Each task is one module in `src/housekeeping/tasks/`, found by its file
at start, with its own scheduler job `housekeeping-<name>`.

- **The first run asks.** Until Kevin has approved a task once, each scheduled run is a dry run: he gets the exact list
  with "Delete these N" and "Not now", and nothing is deleted. His yes deletes only what that list named. From then on
  the task runs on its schedule without asking. "Not now", or no answer, means a fresh list at the next run (an
  unanswered list that would read the same is not sent again). Lists and answers are in the `housekeeping_plans` table.
- **Every safety rule is checked twice**: when the list is made and again right before each delete. A check that fails
  (GitHub does not answer) keeps the item.
- `/revoke 0` pauses scheduled runs (`skipped`). To make a task ask again, stop Bullpen and run
  `DELETE FROM housekeeping_plans WHERE task = '<name>' AND state = 'approved'`.
- Each dry run, removal, kept item and answer is a `housekeeping` event. Problems are one `error` event
  (`stage: housekeeping`) and the job's status is `error`. A run that deleted something adds a line to Kevin's Log.

### `merged-branches` (Mondays 10:00)

Covers the GitHub repository of every project in `projects.json`, protected projects included, read with the project's
own token. Prototypes and archived repositories are left out. A branch is kept when it:

1. is the default branch or `main`;
2. is not fully merged into the default branch: every commit is there, or a pull request from exactly its current commit
   was merged into it (a squash merge);
3. is protected (branch protection, or any ruleset rule that applies to it);
4. has an open pull request, from it or into it;
5. had a push, a commit or its merge in the last 3 days;
6. is used by a running coordinator: checked out in its worktree, or named after the ticket of a run that is active or
   waiting on its deploy.

The delete is a git push that GitHub refuses if the branch moved since the check. The leftover local work copy
(`<project>--<ticket>`) of a deleted `bullpen/<ticket>` branch goes too, also when the branch was merged and deleted by
someone else. Unpushed work in it is saved on a `bullpen-saved/` branch first; if that fails the copy is kept.

### Adding a task or a rule

Add `src/housekeeping/tasks/<name>.ts` exporting `task = defineTask({ name, title, schedule, rules, find, remove })`
(`src/housekeeping/task.ts`). `find` lists candidates and changes nothing; `remove` removes one; each rule is a name and
a `keeps` check. The dry run, approval, schedule and re-check come with it. A new rule is one more entry in `rules`.

## Pausing autonomy

- **`/revoke 0` stops autonomous dispatch.** The heartbeat no longer starts Ready tickets on its own
  (see "Keep work flowing"), Ready tickets under #0 are no longer offered to Leon
  (the heartbeat lists them as refused, so they wake nobody; the 23:00 kickoff still wakes Leon,
  with nothing admissible under #0) and his `dispatch` tool refuses them. A run already started
  keeps going: stop it as in "Stopping coordinators".
  `/approve 0` resumes. See "Directives and approvals".
- Briefs, the digest, heartbeat checks (stuck runs, service health, secrets due) and rotation
  reminders continue, so Kevin still hears about trouble.
- Work under an active standing rule, and Leon's approved `prompt` jobs, run under their own
  directives: `/revoke <id>` each one to stop it.
- To stop everything, including scheduled jobs, stop the container (see "Stopping coordinators").

## Ticket holds (BULLPEN-37)

A hold stops one ticket from being dispatched, by anyone, until it is released or its time runs out.
Holds live in Bullpen's database (`ticket_holds`), not in Leon's memory notes.

- **Kevin's commands** (exact text; anything else starting `/hold` or `/release` gets the syntax and
  never reaches Leon):
  - `/hold <TICKET>`: hold until released, e.g. `/hold VIVI-73`.
  - `/hold <TICKET> until HH:MM`: hold until the next time the `BULLPEN_TZ` clock reads HH:MM (today if
    still ahead, else tomorrow), e.g. `/hold VIVI-73 until 23:00` to wait for the overnight kickoff.
    A hold ends exactly at that time, so the 23:00 kickoff already sees the ticket as free.
    Daylight saving: a time that does not exist that day (inside the spring-forward gap) rolls to the
    next day on which it exists; a time that occurs twice (fall-back) means its earlier occurrence.
  - `/release <TICKET>`: lift the hold (Kevin can lift any hold, his own or Leon's).
  - `/hold` asks Workbench for the ticket first: when Workbench says it does not exist (404) the
    reply is `No such ticket <id>` and nothing is held; when Workbench cannot answer, the ticket is
    held anyway and the reply says Bullpen couldn't verify it exists.
  - The ticket id is upper case as Workbench shows it. `/hold` holds carry the reason `set with /hold`.
    Holding a held ticket again replaces its reason and end time.
- **Leon's tools:** `hold_ticket {ticket, reason, until?}` and `release_hold {ticket}` work only in a
  turn Kevin started (his Telegram message; the turn origin, like a direct directive) and are refused,
  with a `refused` event, in heartbeat, job and system turns. Leon may change or release only a hold he set: on a
  hold Kevin set with `/hold`, `hold_ticket` is refused with `only Kevin can change this hold: /hold or
  /release` and `release_hold` with `only Kevin can release this hold: reply /release <ticket>`, each
  logged as `refused` (expiry by `until` is unchanged). A tap on an `ask_kevin` button arrives as
  Kevin's message, so it is Kevin's turn too: a tap can let Leon set or release his own holds. `hold_ticket` checks the ticket is in a
  managed project. `list_holds` works in any turn. Leon's prompt tells him to record a hold whenever
  Kevin says to hold, pause or wait on specific tickets.
- **Enforcement:** a held ticket is refused with `held by Kevin: <reason>` (or `held by Leon: <reason>`
  for a hold Leon set) by Leon's `dispatch` tool
  (in every turn, Kevin's included: lifting a hold is `/release` or `release_hold`, never a dispatch) and
  by the Ready candidate list (verdict `refused`, before the pacer is asked), so the heartbeat and the
  overnight kickoff never offer it. The supervisor refuses a held ticket first (BULLPEN-282: before the usage
  probe, any Workbench read, mint or claim), its dispatch guard checks again right before the run is inserted,
  and the claim checks once more before any worktree or coordinator exists (the ticket is released at once),
  so a hold set while a dispatch is in flight still stops it, whatever the caller. The outage retry never moves
  a held ticket back to Ready. Tess skips held `needs_spec` tickets (not counted as stuck). Expired
  holds are ignored everywhere; when one expires the ticket reappears as admissible and wakes Leon.
- **Workbench hold labels (BULLPEN-282):** a ticket labelled `hold` or `on-hold` in Workbench (any project, any
  priority) is treated like a hold: refused by the Ready candidate list, Leon's `dispatch` and `add_to_queue`, and
  every supervisor dispatch (Kevin's own included, refusal `workbench_hold`, before any mint or claim), released
  at once if the label is on the claimed ticket, and never moved back to Ready by the outage retry. A keg-stamper
  approval does not lift it. Removing the label lifts it.
- **Workbench dispatch holds:** a task Workbench returns with `dispatch_hold` (its milestone is held; Workbench itself
  exempts P0) is refused in the Ready candidate list with Workbench's reason, left out of the ready counts, and refused
  by every dispatch before any mint or claim (`initiative_hold`). Running work is not stopped.
- **Attribution (BULLPEN-282):** each `dispatch` event records `basis`, what the start rests on as of that moment:
  `kevin` (his own start), `keg_approval` (a keg-stamper approval of the ticket text), `self_start_rule` (see "Ordinary Bullpen and Workbench tickets") or
  `queue` (the Ready queue; the event's directive names the rule), so a later edit or approval cannot change it.
- **Visibility:** active holds are listed in the Kevin-turn status snapshot, the heartbeat wake prompt
  and the morning brief (counted under "Also:"). When Leon dispatches a ticket that was held since its last dispatch
  (the hold has expired or was released), the dispatch result tells him to say so in his reply (once per hold).
- **Storage:** reasons are redacted before they are stored.
- **Events:** `hold` and `hold_released`, actor `kevin` or `leon`, with the ticket, reason and `until`
  (ISO time, or null for until released). Releasing a ticket with no active hold logs nothing.

## Heartbeat

Every `BULLPEN_HEARTBEAT_MINUTES` (job `heartbeat`) Bullpen checks its state in code: the Ready
candidates of each idle project (Workbench, with the directive and pacer verdicts), stuck runs
(active with no event for 30 min), runs that ended `blocked`, `finalize_failed`, `timed_out` or
`setup_failed` since the last heartbeat, Keg service health, secrets due for rotation, and tickets claimed outside Bullpen. After each beat the
release job (BULLPEN-163, see "Release job" under Self-deploy) looks for unreleased commits on main; the self-deploy
it may start runs in the background.
- **Silent unless something appeared.** Leon is woken (a `heartbeat` system turn) only when
  something is new since the last beat: a ticket turning admissible, a ticket reaching the
  autonomous cap, a newly stuck or badly ended run, an unhealthy service, a failing check, a
  secret falling due, a claim whose holder Workbench did not confirm against a sign-in (BULLPEN-840; once per ticket and
  holder while the claim lasts), or a run the beat started itself (below). A disappearance or recovery wakes
  nobody. A quiet beat makes no model call and sends nothing. Leon's reply is logged by his turn, never sent.
- **Keep work flowing (BULLPEN-52, amends Decision 3).** On every beat (the overnight kickoff
  included) and right after every run ends, in every band, Bullpen itself starts the top admissible
  Ready ticket of each idle managed repo, through the supervisor's normal `dispatch` with directive #0 and
  `autonomous: true`. Before this, a run that ended in the daytime started nothing until Leon chose
  to act, and repos sat idle for hours with runnable work waiting. Every brake still applies:
  - the pacer: a refused priority is never admissible, and the supervisor asks the pacer again;
  - holds: a held ticket is skipped and the repo's next admissible #0 ticket is taken (holds are
    read again just before the dispatch, with the same fall-through);
  - the autonomous cap (3 in 24 h per ticket, `dispatch` events with `payload.auto`), also re-read. Runs that ended
    `claim_failed` or `setup_failed` never count, and the count starts again when someone other than Bullpen changed
    the ticket: its Workbench version is past the highest one Bullpen's own writes left it at (table
    `ticket_own_versions`, kept by every Workbench client and at every run end). A dispatch that saw such a change logs `reset: true` and the
    count starts there; Bullpen's own writes (runs, Leon, Tess) never reset it (BULLPEN-54);
  - a stop sticks: a ticket whose run ended without `done` in the last 24 h (stopped with
    `stop_coordinator`, blocked, failed, timed out) is never auto-started again in that window, so
    stopping a run, or a failure, does not restart it at the next run end; Leon decides on a retry. A ticket handed
    back by a usage limit, a requeue or `/ship now` waits 10 minutes; one a restart interrupted may start at once
    (BULLPEN-704), and the autonomous cap above still counts it, so a run that keeps taking Bullpen down stops there;
  - the `heartbeat` event names why each Ready ticket of the checked projects was not started
    (`notStartedTickets`), and each project whose tickets were not read (`skippedProjects`). `/api/queue` carries the
    reason of each ticket it lists as `notStarted`; it lists no ticket of a skipped project;
  - the repo lock: busy repos are skipped and the supervisor's guard refuses a second run;
  - the self-ticket trust rule and unmet dependencies (such tickets are refused, never admissible);
  - claimability (BULLPEN-156): a ticket Workbench would refuse to claim is refused before the pacer, for Leon's
    `dispatch` too: `waiting_on_dependencies` (`blocked_by` non-empty or `dependencies_resolved: false`),
    `waiting_on_subtickets` (an open task of the project has it as `parent_id` and is not `done` or `cancelled`; one
    `status=active` listing per project with Ready tickets, falling back to the Ready list when that fails) and
    `claimed_by_another_agent` (`claim_active`). After a claim fails, the ticket's latest dispatch ended `claim_failed`
    and it is refused as `claim_failed_unchanged` until its Workbench version is past that dispatch's `version` (and
    Bullpen's own last write), a later dispatch claims it, or 6 h pass (a dependency finishing does not change the
    waiting ticket's version). Kevin's own `dispatch` may retry at once. The `heartbeat` event's `payload.unclaimable`
    counts the refused tickets by these reason codes. Share of runs ending `claim_failed` in a day:
    `SELECT ROUND(100.0 * SUM(outcome = 'claim_failed') / COUNT(*), 1) FROM runs WHERE started_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day');`
  - `/revoke 0`: nothing is started while #0 is inactive.
  - inferred ordering (BULLPEN-318, part 1 of BULLPEN-261): before the Ready queue is read, each beat lists every
    project's active tasks and orders P1-P3 tickets that name the same code file (full paths in title, description or
    acceptance; a test file and its source are one module). A Ready ticket gets a Workbench `depends_on` on each
    ticket with an active claim that names the same file, unless either already reaches the
    other (no cycles). Ready tickets never wait on each other. Each edge is recorded in table `inferred_edges` with a one-line reason, logged as an
    `inferred_order` event (`result: added`) and labelled on the ticket (`inferred_dependencies`, BULLPEN-621); neither adding
    nor removing one posts a comment. The refusal then reads
    `waiting_on_dependencies: <id> (inferred)`. Only these edges are ever removed, when the earlier ticket is `done`,
    `cancelled` or no longer claimed (`result: cleared`); real prerequisites are never touched, and an inferred edge removed by hand is not
    added again. A ticket naming only bare file names or directories, or more than 8 files, gets no edge and is logged
    once per version (`result: ambiguous`). Protected projects other than Bullpen are left alone.
  - P0 tickets (BULLPEN-319): a P0 never gets an inferred edge, and a ticket promoted to P0 loses the ones it has at the
    next beat, even while the earlier ticket runs (`inferred_order` event, `result: cleared`, `why: p0`). An edge to a
    ticket its own text plainly says it depends on is kept as a real prerequisite (`result: kept_as_prerequisite`). The
    P0 then starts in that same beat if every other check passes: approval, holds, prerequisites, caps, usage and run
    limits all still apply. P1-P3 Ready tickets naming the same file wait for a running P0. Against a run already
    going, both rebase onto main and re-test before pushing, and git refuses the push of whichever is behind.
    A Ready P0 a beat did not start logs one `p0_wait` event per reason (`payload.reason`) until its next dispatch,
    also when its whole repo was skipped (`repo_busy`, `github_auth_paused`, `workbench_project_inactive`,
    `no_keg_token`).
  Protected projects require a current Manta start approval, except Bullpen and Workbench tickets that the rule in
  "Ordinary Bullpen and Workbench tickets" allows. Workbench also requires the
  authenticated, unheld creator check above. Only a ticket whose directive resolves to #0 is started; when the top admissible ticket is linked
  to another directive, that repo is left to Leon. A repo whose Workbench check failed this beat is
  skipped (its candidates are stale). A supervisor refusal is logged (`refused`) and the ticket stays
  admissible for Leon; a throw is logged as an `error` (`stage: auto_start`).
  Leon is woken with a "Started by Bullpen" section (project, priority, run id, ticket) and an
  `auto_started` change; he reviews each and keeps it or stops it with `stop_coordinator`. A start alone does not wake
  him (BULLPEN-536): the starts are kept in `heartbeat_state` until the next wake for something else. While #0 is
  active, neither does a ticket reaching the dispatch cap or an unblocked dependency (BULLPEN-550); a newly admissible
  ticket Bullpen did not start and an outside ticket to ask about still do. A blocked
  run whose wait Bullpen itself resumes (merged work waiting on a release, or a named prerequisite ticket) is not
  listed as ended badly (BULLPEN-551).
  **Batched wakes (BULLPEN-565):** within 10 minutes of the last wake, a beat whose only changes are blocked
  bad endings, ready-queue changes, docs gaps or auto-starts does not wake Leon. The changes are kept and
  reach him on the next beat after the 10 minutes (a run end or the scheduled heartbeat, so at most
  `BULLPEN_HEARTBEAT_MINUTES` later). Anything else wakes him at once: an unhealthy service, a failing check,
  a stuck run, a due secret, a resource limit, an unconfirmed claim, any other bad ending, an unblocked dependency (with #0 off), a newly ready
  P0 ticket and the overnight kickoff. Kevin's own messages do not go through the heartbeat. Kevin
  can `/hold` the ticket or `/revoke 0` (which stops all auto-starts at once). The `heartbeat` event's `payload.started` lists `project:ticket` for each start.
  If that wake fails, the starts are kept in `heartbeat_state` (`unreportedStarts`) and offered again
  on the next beat until Leon has seen them.
- **Dispatch pass (BULLPEN-704):** when something changes, Bullpen runs the same auto-start as a beat, over every
  repo, without waiting for the heartbeat. It runs after any run ends, when a release stops holding starts and on a
  Workbench change. Changes within 5 s share one pass, and no pass runs before the release look after a restart ends.
  The pass wakes nobody, runs no start check and takes no usage reading: a ticket that needs either waits for the
  heartbeat. It writes no `heartbeat` event; Leon reads of its starts on a later wake.
- **Workbench changes (BULLPEN-704):** every 30 s Bullpen reads Workbench's change log after the last event it saw
  (`workbench_cursor`; the first read only marks the newest event). A change to a ticket or a project's status starts a
  dispatch pass; comments, claims, checkpoints and dispatch records do not. A failed or refused read starts nothing
  and logs one `warn` (`stage: workbench_poll`) until a read succeeds again.
- **Run end:** after that pass, a heartbeat restricted to the ended run's repo runs. It wakes Leon while that repo
  still has an admissible ticket (BULLPEN-28), even one he has already seen.
- **After a restart (BULLPEN-704):** once startup recovery has handed the interrupted runs back, one full beat runs at
  once, with the release job's look first, as on the timer. A run whose container was still ending gets
  another beat when it is settled. A failure is logged as an `error` (`stage: heartbeat_after_restart`).
- **Failing checks:** each Workbench (`workbench:<project>`) and Keg (`keg:<service>`) call is its
  own check, and so is the read of claims held outside Bullpen (`claims:outside`). A failure logs an `error` event and keeps the last known result; three failures in a
  row report the check to Leon once; a success resets the count.
- **Overnight kickoff** (job `overnight-kickoff`, 23:00) runs a heartbeat that always wakes Leon with
  every candidate (after starting idle repos' top tickets, as on any beat).
- **Record:** one `heartbeat` event per beat with counts. The table `heartbeat_state` (one row:
  `snapshot` JSON with the last snapshot and the failure counts, and `at`) is created with
  `CREATE TABLE IF NOT EXISTS`, so an existing volume gets it on start and a restart does not
  re-report what Leon already saw.

## Starting protected tickets

Apart from "Ordinary Bullpen and Workbench tickets" below, a ticket of a protected project (`bullpen`, `workbench`, `kegclaude`) starts
only after Kevin taps Approve in keg-stamper, or when he asks Leon for it in his own Telegram turn (BULLPEN-74; Keg's side is INFRA-91). Code:
`src/ticket-starts.ts`, `src/clients/keg-ticket-starts.ts`, table `ticket_starts`.
- **Asking.** On each beat, for each idle protected project, Bullpen takes the top Ready ticket that could start but
  for this approval and posts it to Keg (`POST /api/ticket-starts`, with the minter token). Tickets refused for any
  other reason are passed over (human-only, creator trust, outside provenance, dependencies, holds, directive, the
  autonomous cap, a run that ended without `done` in the last 24 h). A usage-limit refusal alone does not stop the
  question. One question is open per project; nobody reminds Kevin. Questions are sent at any hour.
- **Approved.** The next beat starts the ticket like any other project's, with every brake. It goes ahead of asking
  about another ticket there. A ticket linked to a directive other than #0 is left to Leon, as elsewhere.
- **Denied.** The next beat sets the ticket Blocked ("Denied by Kevin in keg-stamper"), once per denial. Moved back to
  Ready, it is asked about again. If its text changed after the question, it is not blocked: Kevin is asked again.
- **No answer.** The ticket stays Ready and does not start.
- **What an approval covers.** The ticket's title, description and acceptance as they read when Kevin was asked; an
  edit voids it, and the supervisor compares the text once more after the claim. It survives an interrupted run and
  has no expiry: the unchanged ticket can start again later, also after an edit that was reverted, until Kevin denies it. It approves no deploy, catalog change or result. Bullpen reads it from Keg by request id before every
  start.
- **Leon.** His `dispatch` tool needs the same approval outside Kevin's turn. The supervisor refuses any autonomous
  protected dispatch that carries no approved fingerprint (`start_unapproved`).
- **Kevin's turn (BULLPEN-422, `src/leon/kevin-words.ts`).** Without that approval, Kevin's own turn starts a protected
  ticket only when he taps "Start now" (decided from the option stored for the button, never from the tap's text) or
  types an instruction to start exactly that ticket now ("start BULLPEN-62", "yes, start BULLPEN-62 now", optionally
  "regardless of usage"; since BULLPEN-811 also with "can you", "could you" or "let's" before it and "thanks" or 👍 after it). Another ticket id, a question, a negation ("won't", "isn't", "can't", "not") or a deferral
  ("after the release is live", "later") starts nothing, nor does "start explaining BULLPEN-62". Other taps and voice
  never do.
  Since BULLPEN-496 a typed id may join a known project prefix and number with a space, a hyphen or nothing, in any case
  ("start bullpen 62"); a bare number or an unknown prefix names nothing, and a message that opens with a quote mark or
  `>` starts nothing. Two taps count: `Start now` on a start question
  (`ask_kevin` with a Ready ticket id and options `Start now` / `Not now`), and on the "did not start" notice. Each starts
  only the ticket stored with that button, and only the title, description and acceptance it had when offered: the offer
  stores that fingerprint, the claim rechecks it, a changed ticket is refused and offered again, and an offer without a
  fingerprint starts nothing.
  A human-held label stops every start except one he asked for outright (the typed instruction or that tap, passed to the
  supervisor as `kevinStart`); a start resting on an earlier Keg approval is refused.
- **Keg unreachable, or without this API:** nothing protected starts, an `error` event is logged (`ticket_start_read`,
  `ticket_start_ask` or `ticket_start_answer`), and other projects go on.
- **Record:** `ticket_start` events with the request id and `asked`, `approved`, `denied` or `denied_ticket_changed`.

### Ordinary Bullpen and Workbench tickets (BULLPEN-419)

Kevin allowed this permanently on 24 Dec 2026: an ordinary ticket in the `bullpen` project starts without a tap when
someone he trusts filed it. On 27 Dec 2026 he extended this to Workbench (`bench`); it covers no other project. He also
allowed tickets filed by Bullpen's own release reviewer (BULLPEN-633, see "Release reviewer tickets" below) and by
Bullpen's own checks (BULLPEN-867, see "Check tickets" below). Code: `src/scheduler/self-start-rule.ts` (the fixed rules),
`src/scheduler/sensitivity-check.ts` (the model check), `src/scheduler/auto-dispatch.ts`. It replaced the one-off start
window of 23 to 25 December (BULLPEN-326). On 27 Dec 2026 Kevin let a second agent decide which tickets need his OK, so
the word list is gone (BULLPEN-583).

A ticket starts by the rule only when all of this holds; anything else asks Kevin:

- **Creator.** Workbench authenticated the creator as `human` or `claude-mac` (`created_by_authenticated`); the name alone
  never counts, and neither does `BULLPEN_SELF_TRUSTED_CREATORS`. The ticket is not marked as from outside. The one
  other creators are the release reviewer and Bullpen's checks, below.
- **Editor.** Workbench vouches for the last edit of the text and labels (`text_edited_by_authenticated`) and names
  `human` or `claude-mac` (`text_edited_by`). No recorded editor asks.
- **Release reviewer tickets.** A ticket counts as the reviewer's only when all of this holds: Workbench authenticated
  both the creator and the last editor as `bullpen-release`; the release job's own event log says it filed that ticket
  (`release_finding_filed` or `release_blocker_filed`, actor `release`); and the text and labels still match the digest
  recorded at filing (events from before digests were recorded pass without one). Such a ticket passes the creator and
  editor rules here and the self-improvement gate at candidate, hand-off, Leon's dispatch and claim time; a hand-off
  also needs an `ordinary` verdict. Every other rule below applies to it. It gets no other trust: it is not a release
  anchor, joins no leftover queue and Keg's rule does not approve it. Left-over items (`unreachable-item`) are not
  covered and stay held.
- **Check tickets (BULLPEN-867).** On 1 Jan 2027 Kevin decided that tickets filed by Bullpen's own checks join the queue
  without asking him, open ones included: the self-check log (`bullpen-leon`), the check loop, run retros and repeated
  run failures (`bullpen-check-loop`) and the weekly review (`bullpen-audit`). A creator or label alone proves nothing.
  Workbench must have authenticated the same name as creator and last editor, and Bullpen's event log must hold the
  `check_filed` record its code wrote when it filed the ticket, with a digest that still matches the text and labels.
  A log ticket for a notice Leon wrote himself gets no record. Open tickets without a record count only when the log
  entry's ref is one Leon's notices cannot have (not `exception:...`) and title, description and acceptance are still
  exactly what that entry produces, or, for the weekly review, when its `review_ticket` event names the finding the
  description starts with. Open check-loop, retro and run-failure tickets have no such record and still ask
  (`src/check-filing.ts`). These tickets pass the same gates as release reviewer tickets, are not treated as from
  outside, get no other trust, and every other rule below applies to them.
- **No reason to ask.** No unreadable label, no earlier denial, no start request still waiting for an answer.
- **Labels.** None of `security`, `security-core`, `money`, `public`, `player-data`, `secrets`, `needs-kevin` (or anything
  starting with it), `design-choice`, `decision`, `human`, `human-only`, `human-step`, `hold`, `on-hold`. Case, spaces,
  underscores, hyphens of any kind and invisible characters make no difference.
- **Readable.** At most 30,000 characters, no control or invisible characters, no compatibility forms that turn into
  plain letters (full-width, circled, ligatures), and no letter other than A to Z once accents are removed, apart from
  `ß`, `æ`, `Æ`, `œ` and `Œ`.
- **Destructive commands.** The ticket holds no `DROP TABLE`/`COLUMN`/`INDEX`/`VIEW`/`DATABASE`/`SCHEMA`, `TRUNCATE`,
  `DELETE FROM`, or `rm` with a recursive or force flag. Naming a module that decides approval is left to the check.
- **The check.** A separate Opus query with no tools but its verdict reads the current text as untrusted data and answers
  `ordinary`, `sensitive` or `unclear`. Sensitive is anything that touches logins and access to a page, API or
  credential, secrets, money, deleting data, installs on Jonas or Manta, player data, anything public for the first
  time, or product direction, including removing Kevin's own approval for logins, access, money or deleting data.
  Since BULLPEN-715 work on the rules themselves needs no approval to start: approval rules, the release review, tests
  and guarded push, agents' instructions and limits, and this check are `ordinary` unless they also touch a topic above.
  Weakening the creator and editor check, the release reviewer ticket limits, hold labels, denials or untrusted-text
  fencing counts as logins. Independent review before release is unchanged.
  Only `ordinary` starts.

A verdict is kept for exactly the text and labels it read (`self_start_check` event), so an edit is checked again. After
the claim the supervisor tests the creator, editor, fixed rules, denials and the verdict once more on the claimed text, and
releases the ticket if any fails (`start_text_changed`). A failed check (error, 60 s timeout, no verdict) asks Kevin, is
tried again after an hour, and ends the checks of that beat. At most 5 new texts are checked per beat, and none while usage limits refuse the
start; a ticket not checked yet neither starts nor asks. Every other brake (holds, pauses, caps, a waiting release) still
applies, and a sensitive ticket is asked about even when an ordinary one starts on the same beat.

Keg has its own rule that approves trusted-creator tickets without a tap (BULLPEN-126). In `bullpen` and `bench` that approval no longer
starts a ticket the rule above refuses: Keg cannot be asked for a tap any more, so Bullpen puts one list per project in
Kevin's queue, replaced while it waits when a ticket joins it and sent again a day after he has seen it for any still
waiting, and he starts each by typing `start BULLPEN-n` or `start BENCH-n`. Bullpen reads Keg's `decided_by`: `auto` is Keg's rule. When the field is
missing and the creator is one Keg's rule trusts, Bullpen treats it as Keg's rule, whatever the labels say now.

A refused start ends with `Held by:` and one of: the fixed rule that held it, the check's verdict and topic, that the
check failed or has not answered, or a start request waiting at Keg. The public event log shows `self_start_check`
(verdict, topic, failure code) and `self_start`, never the ticket's text.

Record: a `self_start` event per start, and `basis: self_start_rule` on its `dispatch` event. To stop the rule at once,
use `/pause` (it stops every automatic start).

## Secret age and rotation

The seed job `secret-rotation` (`daily 03:30`) and the heartbeat both read each secret's KV v2
metadata (`updated_time`) and compare its age
with a fixed table (`src/rotation/policy.ts`):

| Secret | Provider | Max age (days) | Act at (days) |
|---|---|---|---|
| `rotation-canary` | random | `BULLPEN_CANARY_MAX_AGE_DAYS` (7) | same |
| `github-token` | manual | 90 | 76 |
| `github-token-infra-branches` | manual | 90 | 76 |
| `github-keg-cli-token` | manual | 90 | 76 |
| `claude-oauth-token` | manual | 365 | 351 |
| `telegram-bot-token` | manual | 365 | 351 |
| `anthropic-overflow-key` | manual | 365 | 351 |
| `openrouter-overflow-key` | manual | 365 | 351 |
| `keg-minter-token` | manual | 365 | 351 |

Keg service tokens are not rotated: coordinator runs use minted, expiring Keg credentials
(INFRA-57 design A), and the mint-only `keg-minter-token` is rotated by Kevin (reminder only).

- **Reminders (default).** A secret at or past its act-at age is "due". The heartbeat reports due
  names (from the table, never from the vault) as `secret_due`, which wakes Leon once; the job itself
  sends nothing. Kevin rotates manual secrets by writing a new version at the same path. With
  writes off the `random` canary is neither checked nor reported, since nobody can act on it.
- **Writes (on by default; `BULLPEN_ROTATION_WRITES=0` turns them off).** Only the `random`
  canary is ever written. For a due canary the job reads the current value, generates a new one
  (registered with the redactor at once), writes it with check-and-set on the current version and
  verifies it by reading it back. If verification fails it writes the previous value back as a new
  version and sends an `exception` (ref `rotation:<name>`). A failed attempt keeps the canary due
  (the restore resets `updated_time`, so age alone would hide it), and the job retries it daily,
  until a rotation succeeds or someone writes a newer version than the one the failure left.
- **Proving the write path.** With writes on, a canary the event log has never seen rotate
  successfully is due at any age (the job only; the heartbeat does not report it). On startup, if
  writes are on and no successful canary rotation is recorded, Bullpen runs `secret-rotation` once
  about a minute after start (never blocking startup; a failure is only logged, `error` stage
  `first_rotation`). After that the daily 03:30 run and the age rule apply.
- **Write failures** (for example a vault policy 403, `vault_auth_failed`) log a `rotation` event
  (`store_failed`), an `error` event (`stage: rotation_store`, the secret name and error code) and an
  `exception` notice. They never crash the job: it goes on to the remaining secrets and reports `error`.
- **Event payloads** hold only the secret name, the stage, KV versions (`fromVersion`/`version`,
  `cas`) and error codes, never a value. The job ends with one `rotation` event (`stage: run`)
  holding each secret's outcome.
- **Metadata read failures** (for example 403 before the policy below exists) log one `error`
  event (`stage: secret_metadata`, the secret name and error code) per secret per local day and
  count as could not check, never as not due. The job goes on to the other secrets and reports
  `error`; the heartbeat lists `secrets` under failing checks (after three beats in a row, as other
  checks do) and keeps a reminder it had already given. An optional secret that was never stored
  is not a failure. A 403 on a metadata read or a write
  triggers a fresh secret-store role login only when the cached token is at least an hour old, so a missing
  policy costs at most one login per hour.

## Scheduled jobs (Leon)

Leon can propose cron jobs with `create_job` (`name` 3-40 chars of `a-z0-9-`, `schedule`, `prompt`,
`delivery` `telegram` or `none`). A job is a standing rule:
- **Nothing runs until Kevin sends `/approve <id>`.** `create_job` stores a standing directive
  (inactive) with the text `Scheduled job "<name>" (<schedule>, <BULLPEN_TZ>, delivery <d>): <prompt>`
  and a `prompt` job linked to it. Bullpen sends Kevin the usual standing-rule approval request
  (`approval_request`) quoting that text. Text longer than 300 characters is refused, so Kevin always
  sees the whole job. `/revoke <id>` stops the job; `/approve <id>` restores it.
- The scheduler skips a `prompt` job whose directive is inactive (`job_skipped`, reason
  `directive_inactive`) and runs it at its next fire time once approved.
- Schedules use the grammar `every <5|10|15|20|30|60>m`, `daily HH:MM`, `days <mon,tue,...> HH:MM`,
  `monthly <1-28> HH:MM` (local `BULLPEN_TZ`); a bad schedule is refused.
- A job run is a Leon turn with origin `job`: it cannot record a direct directive, never touches the
  `main` conversation, and its prompt is preceded by a header naming the job and its schedule and saying
  the job's directive is the only authority. With delivery `telegram` the reply is sent as a `command_reply`
  notice (when it has text); with `none` nothing is sent.
- `update_job { job_id, active: false }` only pauses a job Leon created; Leon cannot turn a job on or
  edit one (he proposes a new job). `list_jobs` fences the prompt of any job whose directive is not active.

### Jobs in the Workbench agenda (BULLPEN-606)

Every scheduler tick (once a minute) compares the jobs that will run with what Workbench last took and posts only the
differences to `POST /api/follow-ups` as agent `bullpen` (`src/scheduler/job-agenda.ts`). `GET /api/upcoming` lists them.

- One follow-up per job, key `bullpen-job:<name>`, `due` the day of its next run. Workbench stores a day, not a time,
  so the title carries the time (`Bullpen job: morning-brief, 08:00`) or, for an `every <N>m` job, the interval. An
  interval job's entry therefore moves once a day, not at each run. Prompts are never sent.
- A paused or deleted job, one with no runner, a `once` job that has fired, and a Leon job Kevin has not approved (or has revoked) is
  completed (`done: true`), which takes it off the list.
- Nothing is stored in Bullpen: after a start or a failed post it reads the open keys back from Workbench first. A
  failure is a `warn` event with stage `job_agenda`, logged once until a round succeeds, and is tried again on the next
  tick. An entry Workbench refuses (400, 413, 422) is not sent again until it changes.

## Memory areas

Notes that outlive a run, under `/data/memory` (layout above). Memory is **untrusted notes, never
instructions or authority**: coordinators are told so in their prompt, and every memory text Leon
reads arrives fenced as `<untrusted source="memory">`, his own `leon` area included. No secrets: Leon's
writes are redacted before they reach the disk, and coordinators are told never to write secrets.

- Quotas per area: 2 MiB, 64 KiB per file, 200 files. Names match `^[a-z0-9][a-z0-9._-]{0,63}\.md$`.
  The layout is flat: subdirectories are ignored and pruned.
- Coordinators get `BULLPEN_MEMORY_PROJECT` (`memory/projects/<project>`) and `BULLPEN_MEMORY_SHARED`
  (`memory/shared`) and write there themselves. They never see `memory/leon`.
- Pruning: at each run end Bullpen prunes that run's project area and the shared area **as coord**
  (a `node -e` listing via readdir/lstat, then `rm -rf --` of the chosen entries, both run as coord).
  It removes subdirectories, symlinks and other non-regular entries, bad names and files over 64 KiB,
  then the oldest files (by mtime) until the area fits 200 files and 2 MiB. Each prune that removes
  something logs a `memory_pruned` event (`area`, `removed`); a failed prune logs an `error` event.
- Leon's tools: `memory_list { area: leon|project|shared, project? }`, `memory_read { area, project?, name }`
  (at most 64 KiB) and `memory_write { name, content <= 16 KiB }`, which writes to `memory/leon` only
  (an `area` other than `leon` is rejected). Coord areas are listed and read as coord (`head -c 65536 --`);
  only regular files with valid names are listed or read, so a symlink is never followed. The leon area
  is root-only, so its quota is enforced when Leon writes (a write that would exceed 200 files or 2 MiB
  is refused) and its files are written through an `O_NOFOLLOW` descriptor, mode 0600.

## Design docs for Kevin's review (BULLPEN-85)

Coordinators never create Workbench documents. A coordinator whose ticket asks for a design to go to Kevin's
review queue pushes the doc to main and names it in its result: `"proposal": {"path": "docs/...md", "title": "...", "decision": "..."}`.
When the run ends done or blocked, Bullpen fetches main into a fresh repository it owns (with the project's GitHub
token, never the coordinator's clone), reads that file at main's head, and files it as a **proposal
document** in the project's Workbench project (agent `bullpen-proposals`), with a first line naming the ticket,
path and commit. Title and content are redacted.

**Review or publish (BULLPEN-299).** A document goes to Kevin's review queue only for a decision: money, security or
access, public or launch, product direction, or a standing approval (`src/documents/review-rule.ts`). The result's
`proposal.decision` names it; `none` publishes the document without review (Workbench's `routine` submit). A missing or
unknown value goes to review. BULLPEN-483: the document names its ticket (`task_id`, with the run's claim token), so
Workbench can apply its own security check. A document always goes to review when its ticket has a `security` or
`security-core` label, when the labels could not be read, or when Workbench refuses the link or the `routine` submit
(the `proposal` event then has `notLinked` or `routineRefused`). A result with `proposal.overtaken` (one line saying what
other work settled the question) files no document: the ticket gets that line instead (BULLPEN-782). BENCH-325 will make
every document publish on submit; the choice between review and `routine` is removed then. The self-audit uses the same rule on its findings (see "Self-audit").

**Digest.** Each document published this way is listed in one Bullpen document, "Bullpen digest: documents published
without review" (project `bullpen`, agent `bullpen-proposals`, newest 100), updated in place and published without
review. Its id is in the `document_digest` table and the list in `published_documents`. A failed update logs an `error`
event (stage `document digest`) and the next published document writes the full list again. If Workbench answers 404 or
409 for the digest, Bullpen logs it and starts a new one.

- Only a regular Markdown file under `docs/` (plain path segments, no symlink or submodule), at most 256 KiB.
- The same file content (git blob) is filed once per project; a rerun with an unchanged doc files nothing.
- Outcome: a `proposal` event (`filed`, `already_filed`, `overtaken` or `failed`) and one line appended to the run's done
  summary or block reason. A failure never lets the ticket close as done (BULLPEN-772): the work is still delivered
  (pull request, live check, deploy), then the ticket is blocked with "file the document", after a restart too. A
  ticket that waits for a release is handed to Leon instead, so the release does not close it.
- Denied-paths projects file after Bullpen's guarded push; PR-mode projects' docs are not on main at run end,
  so filing fails there (merge first, then rerun). Prototype repos are never read this way.
- Pictures (BULLPEN-182): every PNG, JPEG, WebP or GIF the doc links by a relative path (`![alt](mockups/a.png)`)
  is read from the same commit, uploaded as an artifact of the Workbench project (no ticket; `source_key`
  `bullpen-proposal/<project>/<commit>/<path>`), and its link rewritten to `![alt](artifact:ART-…)` (Workbench
  BENCH-152), so the review queue shows it. A picture that is missing at that commit, leads outside the repo, is
  over 10 MiB (40 MiB together, 20 per doc), is not a picture by its bytes or fails to upload keeps its link, is
  named at the top of the document, and is listed under "Pictures that could not be shown" on the ticket.
- Coordinator prompts carry a `## Pictures` rule: a visual proposal shows each option at desktop and phone width,
  recommended first; finished work that changes something visible names before and after screenshots in the
  result's `pictures` (worktree paths, PNG or JPEG, at most 5 MB each, up to 8). On a done run Bullpen uploads them
  the same way and appends them to the ticket's result (a `result_pictures` event; a picture it cannot read or
  upload is named there). The live check's before/after screenshots still go to Telegram only.

## Weekly reports (BULLPEN-594)

Job kind `report`. The job ticks every hour; the report week is the latest Tuesday 02:00 America/Toronto, whatever
`BULLPEN_TZ` says. The first week is 2027-01-05. A report is one definition in `src/reports/` (name, heading, first day,
how to build it) passed to `createReportRunner`; a second report adds a definition and a seed job.

- A week ends with an `events` row of kind `report` and status `ok` or `gave_up`. A denied pacer (priority 2) or a
  failed run is recorded and tried again next tick, at most 3 model runs a week. From 09:00 on Tuesday the pacer's
  weekly pace line is skipped.
- With no report by 09:00, or after 3 failed runs, one document with the report's title says it is late or failed and
  why. A week given up after a late notice adds a second one titled `... (failed)`. A later success saves the real
  report under the same title.
- `weekly-patterns-report`: one run on Sonnet (at most $5, 40 turns, 20 min) with the audit's read tools, plus
  `code_changes` (commits on `origin/main` of active projects, run as the coordinator user with no token, fenced and
  redacted; a commit's diff only if it is on `origin/main`). At most 3 findings; one with no real evidence id is
  dropped. Saved in project `bullpen`. It ends with `## Your choices`: one line per finding with no agreed fix, per
  urgent ticket held for him and per newly proven lesson. It is submitted for Kevin's review when one of those findings has a
  decision or none stated, or is about security, or a lesson is newly proven (the BULLPEN-299 rule). Otherwise it is
  published without review and listed in the digest (BULLPEN-782). Findings use the
  self-audit's catalogue (places and suspected cause in `audit_finding_details`), including verified fixes and lessons.
  No ticket is filed, except at once for a security hole, data loss or broken production.
- `weekly-token-report`: code reads `GET /api/okr/spend` from Workbench (as agent `bullpen`) and writes every number:
  Monday to Sunday before the report's Tuesday against the seven days before (the Mac reports once a day, in the
  evening), list price against what was paid, missing data, and the 27 December savings against the week of 22 Dec.
  One Sonnet run (at most $2, only a submit tool) adds at most 3 ideas; if it fails the numbers are still saved.
  It ends the numbers with a table of tool call times (calls, median, p95, p99 and blocked hours by kind of call) for
  that week against the one before (BULLPEN-685), taken from `tool_weeks` in the same reply. The Mac's daily job sends
  them; a week it did not send shows as not reported, never as zero.
- Kevin's decisions on the pattern report become Workbench tickets. To link one to the catalogue, give it the label
  `pattern-fix` and name each entry's id (`AF-` and 10 hex) in its description. Find the ids without a login:
  `curl -s <bullpen>/api/audit-findings | jq -r '.findings[] | .id as $id | .history[] | select(.docId=="DOC-...") | "\(.number) \($id)"'`
  (`number` is the pattern's number in that report). The next pattern report reads these tickets first. Only a ticket in
  `bullpen` or a configured project counts, created (and last edited, if edited) by an authenticated trusted creator. A
  named entry becomes `handled`; evidence dated after the ticket was done reopens it. A link no longer named by such a
  ticket (cancelled, unlabelled, id removed) is dropped unless the ticket had completed. `handled` never stops an urgent
  pattern from filing its ticket. Reopening a completed ticket marks its entries `handled` again. If the tickets cannot
  be read, the report still runs, keeps the existing links, records an `error` event and says they may be out of date. The report
  ends with "Is this working": entries with an agreed fix, entries that came back, and blocked events (and repeats on
  one ticket) in the last 7 days.
- `weekly-complexity-report` (BULLPEN-234): code compares each finished ticket's Workbench complexity score with what
  happened, per level, for the last 7 days and the 28 days before: hours from first claim to finished, share sent
  back, and Bullpen run cost and time. Run cost and time come from Bullpen's own `runs` and `run_reports` tables; the
  report names this gap every week until it reads Manta's run stats (INFRA-196). It then asks Tess's own prompt and
  model to score the 16 held-out tickets in `HELD_OUT` (`src/reports/held-out.ts`) again, without repo docs or
  comments, and compares the scores with the rubric's reference, the previous check and the first check with the same
  prompt and model. An average move of half a level or more is called drift. Scores are kept in a `complexity_check`
  event. If a ticket cannot be scored it is named and the rest is still saved. The report changes nothing: Tess's
  prompt and rubric change only through a proposal Kevin approves (see `docs/complexity-rubric.md`).
- After the first successful patterns report the jobs `self-audit`, `self-audit-retry` and `self-audit-weekly` are
  switched off and stay off (also after a restart). Their week-in-review and test value sections and their per-finding
  tickets end with them. Until then they run as described below.

## Self-audit

Leon's weekly review of Bullpen: one read-only model run with a fresh context. It takes what Leon and the
coordinators noticed (retro, error and blocked events, Leon's memory, open tickets) and the run record, and submits
at most 3 findings. Code, not the model, then acts on each (BULLPEN-545): a finding that names an open ticket in
`existing_ticket` (one it listed from the bullpen project), or whose ticket from an earlier review is still open, comments on that ticket (a
finding that needs Kevin only on a ticket already held for him); otherwise a Ready ticket labelled `weekly-review`
is filed in project `bullpen` as `bullpen-audit`. A security finding or one with a stated decision is also labelled
`decision`. A cancelled ticket stays dropped; a done one is filed again only on new evidence. A Workbench failure is logged
and named in the report, and the other findings still go through. The model's text on a ticket is fenced.
It never creates directives, jobs or messages.

It then files a Workbench **proposal document** naming each finding's ticket. The document is published without
review and listed in the digest when every finding says `decision: none`; a finding with a decision or none stated,
a finding in category `security`, or a newly proven lesson sends it to Kevin's review (BULLPEN-299).

- Transcripts: every coordinator stream line is redacted and appended to `/data/transcripts/<run-id>.jsonl`
  (dir root 0700, files root 0600, opened with `O_NOFOLLOW`). A run's transcript stops at 5 MiB with a
  `{"truncated":true}` line. A failed write logs one `error` event and stops that run's tee; the run goes on.
  Retention, at every start and at each audit: files older than 30 days are deleted, then the oldest until
  the total is under 500 MiB.
- The audit is its own SDK query (`claude-opus-5-6`, at most 40 turns, 20 min), never Leon's conversation:
  no resume, no saved session, no built-in tools, on a freshly read `claude-oauth-token` (never the
  overflow key). Its MCP server `bullpen-audit` has exactly `audit_events`, `audit_runs` (last 7 days;
  no claim tokens), `audit_transcript` (64 KiB per call), `audit_memory_list`, `audit_memory_read`,
  `audit_open_tickets` and `submit_findings`. All read output is fenced (`events`, `transcript`, `memory`) and redacted.
- `submit_findings`: at most 3 findings `{ title, category, evidence: [{ kind: event|run, ref }], recommendation }`.
  Code drops a finding if any evidence id does not exist. No valid finding (and no verified fix or newly proven lesson, see "Lessons"): no document.
- Findings lifecycle (BULLPEN-262): each finding has a stable id `AF-<10 hex>` (category plus normalised title,
  or a known id the auditor names with `finding_id`; the prompt lists open findings, fenced). Every report that
  mentions it adds a dated observation (cadence, exact window, evidence with timestamps) in `audit_findings`,
  `audit_finding_observations` and `audit_finding_evidence`. States: `new`, `open` (seen again), `waiting` (a
  linked Workbench task, from the evidence's ticket, is blocked, waiting or in review: the audit only reads its
  status), `resolved`, `reopened`. Evidence already cited (a daily and a weekly window overlapping) is not a
  recurrence. Only `verified_fixes` resolves: evidence dated after the finding's last evidence, from an audit that
  read every run in its window. Silence, a skipped audit or partial coverage never resolves. Evidence dated after the
  evidence that verified the fix reopens it, even when the audit that accepted the fix ran later.
- Report title and header name the cadence and exact window (`Leon's weekly review, <start> to <end>`), the
  coverage (`read <n> of <m> runs and ... events`; `audit_runs` pages with `offset`, 100 per page, and a report
  that read fewer runs says "Partial coverage"), and the counts by state.
- Weekly outcome review (BULLPEN-264): the weekly report (the `self-audit-weekly` roll-up, or the mature
  phase's weekly `self-audit`) opens with `## Week in review`, built in code from the recorded findings: no extra
  model call, schedule or budget. It lists what changed since the last `ok` weekly audit (new, recurred, came back
  after a fix, fixed, state changed; at most 10), how earlier verified fixes did (holding or came back), recurring
  findings ranked by the run minutes and cost of their runs this week (at most 5). No directive or job is
  created or approved. It names an incomplete week (no earlier weekly review, a missed week, a record that starts
  inside the window, failed or skipped audits, partial coverage). Boardroom metrics are shown when a source is
  wired (`boardroomMetrics`; none is yet); otherwise it says they are missing and a failed read is logged as an
  `error` event. A weekly run with no change since the last weekly review (a duplicate run included) files nothing.
- Test value and friction (BULLPEN-270): the weekly review has a `### Test value and friction` section
  (`src/audit/test-review.ts`). A weekly run with test news and no new finding still files. There is no target for the
  number of tests, and "missing" always means not measured, never zero.
  - Projects: Workbench's project list against Bullpen's own. Only active projects are read. Paused and archived ones are
    named and nothing of theirs is read or sampled. New, reactivated and newly held projects come from the last review's
    list (`test_catalog` event). When the list cannot be read, the section is missing, because the holds are unknown.
  - Sample: up to 8 changed tests from main, spread over projects, with their diffs in the audit's own prompt (no extra
    model call). The auditor answers in `submit_findings.test_reviews`; a test it skips reads "not reviewed".
  - Suite time: the supervisor records a `suite_run` event for each finished test command in a run (time, result,
    runner, whether other runs were active, failing test names, and the commit checked out when it started, which does not
    show edits not yet committed). Only passing runs of the whole command on the same
    runner and load are compared, with the 28 days before. Fewer than 3 earlier like runs: not compared. Events start
    with this release, so the first reports say missing.
  - Flaky rerun: the suite passed after a failure with no edit and no command other than plain reads in between.
  - Regressions protected: a failing test that is on main and that the ticket did not add, then an edit, then a pass.
  - Growth: test lines on main (added minus removed), this period and the one before, as last fetched by a run.
  - Outliers are for Kevin to look at, nothing is blocked: a suite run over 1.5 times and 30 s above the usual, a flaky
    rerun, a ticket adding over 3 times and 200 lines more than the usual change.
  - Test blocks: `blocked` and `refused` events that name BENCH-229. Workbench's own count is not read.
- Read surface: `GET /api/audit-findings` (Bullpen's read API, redacted) gives counts by state and, per finding,
  its dates, reports, linked tasks and evidence links (Workbench report ids, event and run ids). Titles only with
  Kevin's session.
- Pacing: `self-audit` fires Saturday 01:00 and asks the pacer as a P2 autonomous job. On a denial it
  logs an `audit` event (`status: deferred`) and `self-audit-retry` tries again Sunday and Monday 01:00.
  The Monday try skips the weekly pace line (BULLPEN-589), so a week that runs ahead of pace does not drop the
  review; the pause, the hard ceiling and the five-hour limits still apply. A denial on Monday gives up for the week: an `audit` event (`status: gave_up`) and, as
  on every denied try, `job_skipped` with the pacer's reason. Once a week's audit is `ok` or has given up, the retries do nothing. A `failed` audit is retried on the remaining days, and its
  findings are remembered so the retry does not file their tickets again (BULLPEN-747).
- The weekly digest shows `Weekly review: <n> findings for review (<doc id>)` (or `<n> findings, no decision needed`) for a document filed in the last 7 days.

## Lessons (BULLPEN-265)

A lesson is a problem coordinators of at least two projects reported. It becomes advice in coordinator prompts only in
words Kevin types. The model's text is evidence for Kevin and never reaches a coordinator's prompt.

1. **Proposed.** The weekly patterns report (and the self-audit until it is switched off) names a repeated problem in `submit_findings.lessons` with the `retro` event ids it read
   and any memory file that mentions it. Code refuses it (a `lesson` event, `change: refused`) if an id was not read, is
   not a retro, belongs to no configured project, crosses sandboxes, or the text looks like a secret. The same lesson
   (known id, same wording or same evidence) is kept once and gains the evidence.
2. **Proven.** Retros from two projects in the last 90 days. Memory notes are listed as support but never count: any
   coordinator of the same user can write them. A newly proven lesson is listed once in the report under
   `## Repeated lessons` (that alone is reason to file a self-audit report), and that report is submitted for Kevin's
   review. The patterns report marks it listed only after the submit succeeds; else the next report lists it again.
   A failed submit is retried by the hourly job until the week ends: same document, no second model run (BULLPEN-664).
3. **In use.** `/lesson <n>` shows the evidence, then `/lesson <n> use <your words>` puts those words in the prompts
   under `## Lessons from earlier runs`. At most 300 characters; refused if they repeat the model's text or look like a
   secret. Two matching reports show that a problem repeats, not that the advice is right: that judgement is Kevin's.
4. **Ended.** After 60 days it stops by itself.

| Command (typed by Kevin; not by voice, a forward or a button) | What it does |
| --- | --- |
| `/lessons` | Lists lessons in use, waiting and ended |
| `/lesson 3` | Shows the evidence, notes and any run that calls it outdated |
| `/lesson 3 use <words>` | Starts it for the projects that reported it. On a lesson in use: corrects the words, keeps its projects and restarts the 60 days |
| `/lesson 3 use for overpour, bullpen: <words>` or `for all:` | The same, for the named projects or all projects of its sandbox |
| `/lesson 3 drop` | Revokes it |

**Revoking outdated advice.** Coordinators are asked to report `lesson 3 is outdated` in their retro. The next filed
weekly report, `/lessons` and `/lesson 3` then show it. Send `/lesson 3 drop` (or `use` with corrected words). It takes
effect with the next prompt Bullpen builds; a run already going keeps what it was told. A dropped lesson is not
proposed again; `/lesson 3 use <words>` brings it back while it is still proven.

**Boundaries.** A lesson belongs to one sandbox (normal, guarded or prototype), taken from its evidence, and reaches only
projects of that sandbox, `for all` included. The text of a guarded or prototype lesson stays out of the report.
A project gets at most 8 lessons.

**Provenance.** Tables `lessons`, `lesson_evidence` and `lesson_notes`; every change is a `lesson` event with the words
before and after, scope, end date and evidence ids, and each prompt that carries lessons logs `change: given` with the
run id and lesson numbers.

## Triage (Tess)

New tickets start in Ready. `needs_spec` means an agent would have to guess what to build or what done looks
like. Tess, Bullpen's triage worker, writes the missing spec from the ticket and the repo docs and moves the ticket
to Ready, or blocks it with a question for Kevin when that would mean guessing. "Not now" is P3, not a status.
(The job keeps its stored name `backlog-triage`.)

- **The rule (BULLPEN-232, Kevin's decision, on since 2026-12-20 01:00 Toronto): every new ticket goes through
  triage** (except a release's `unreachable-item` follow-ups, BULLPEN-204)**.** Every open ticket created from that moment on (`TRIAGE_EVERY_TICKET_SINCE` in `src/triage/select.ts`)
  is a candidate: a `needs_spec` ticket every time it is in `needs_spec`, as before, and a Ready ticket once (a
  `triage` event marks it done). Tickets in any other status (in progress, blocked, review) or under a live claim
  are being handled by someone and are left alone. A Ready ticket she keeps as it is gets no PATCH (no new
  version) and no comment (BENCH-344); the `triage` event is the record.
- **Paused and archived projects are left alone (BULLPEN-750):** she takes no ticket of a Workbench project that is
  not active, because Workbench parks those tickets in `needs_spec` and its resume restores only tickets still there.
  The capability check still covers them. They are candidates again on the first pass after the project resumes.
- **Dispatch waits for her:** auto-dispatch does not start a new Ready ticket (refusal `awaiting_triage`) until
  Tess has triaged it, for at most an hour after it was created (`TRIAGE_WAIT_SECONDS` in `src/triage/events.ts`),
  so a paused or failing triage never stalls the queue. After that hour it is offered as usual and Tess still
  triages it later if it is still unclaimed in Ready. BULLPEN-282 (Kevin's decisions DOC-C512F0F6DDB7 and
  DOC-97E90CDF5245): deterministic first, so a P0, and a ticket that already has both acceptance criteria and a
  complexity (what Tess would fill), never wait for her. She still triages them later and still fills only
  missing fields; priority, provenance and every start gate are unchanged.
- **Backfill rule for the existing backlog:** tickets created before that moment are **not** swept up. On
  2026-12-20 about 900 tickets created since Dec 3 had never passed through triage (most filed straight into
  Ready, including those filed between 2026-12-18 and 2026-12-20 while Ready tickets skipped triage). Only their
  `needs_spec` ones are triaged, as before. To send an older ticket through triage, move it to `needs_spec`
  (Kevin by hand, or Leon's `update_ticket` demotion of a Ready ticket); a ticket with no creation time counts as
  old. Any wider backfill is a new decision for Kevin and a change of this rule, not a one-off run; even then each
  run takes at most `TRIAGE_BATCH_SIZE` tickets, so it can never be swept up in one run.
- **What she does:** every 30 minutes (job `backlog-triage`, kind `triage`) she takes the oldest
  candidates (above) across **every** active Workbench project (not only managed ones), at most 25
  per run (`TRIAGE_BATCH_SIZE`). For each ticket one decision:
  - `ready`: status `ready`, `blocker: null`. The normal answer, with the acceptance Tess wrote when the ticket
    had none; the coordinator settles small questions.
    A ticket whose labels cannot be read is not moved to Ready and its labels are not rewritten (BULLPEN-457): it
    stays in `needs_spec`, the event says `held`, and Tess looks again once its text changes or its labels read.
  - `duplicate`: status `cancelled`, `cancellation: {resolution: duplicate, reason: "Duplicate of <id> (triage)"}`.
    The original must be another open (not done, not cancelled) ticket in the same project, **older**
    than the duplicate, without external provenance, and not one cancelled earlier in the same run.
  - `blocked`: only for a real question only Kevin can answer that changes what gets built. Status
    `blocked`, blocker `{cause: user_input, reason: <question>, resolution: {owner: user, action: "Answer the triage question", user_action: <question>}}`.
  - Ready and blocked tickets may also get: acceptance criteria (only when the ticket has none; they
    start with the line `Added by triage (Tess):`), `work_type` (when missing; BULLPEN-282: also
    `experimental` or `research` over Workbench's default `planned`, on a ticket without external provenance) and dependencies
    (only open, non-external tickets of the same project; the ticket's existing dependencies are kept).
  - **Complexity (BULLPEN-233):** Tess scores every ready or blocked ticket 1-10 with the anchored rubric in
    `docs/complexity-rubric.md` (prompt text `COMPLEXITY_RUBRIC` in `src/triage/complexity.ts`). Bullpen writes it
    as Workbench `complexity` only when the ticket has none, and says so in the triage comment. A ticket from
    outside gets no score (the provenance rule drops all model fields).
  - Model text written to Workbench is redacted and capped. The question and options are also
    flattened to one line with double quotes made single; acceptance keeps its lines (at most 4000
    characters).
  - **Priority is never changed.** Workbench gives every ticket a priority (P2 when filed without one),
    so there is never an unset priority to fill. Kevin steers through priorities alone. `work_type` is
    always set by Workbench (`planned` by default). BULLPEN-282 (Kevin's decisions DOC-C512F0F6DDB7 and
    DOC-97E90CDF5245): Tess classifies by the ticket's own intent, so her `experimental` or `research` replaces that
    default on a ticket whose content is Kevin's; a work type a person chose (anything but `planned`) is never
    replaced, her `proposal` never replaces `planned` (an idea is decided by the ticket's own signals, BULLPEN-230),
    and no work type changes a start gate.
  - `model_selection` is accepted in the decision but not acted on yet (the coordinator reads the ticket's own
    Workbench `model_selection.implementation_model`; see "Coordinator model").
- **Provenance rule (code, not the model):** a ticket whose content came from outside Kevin never
  goes to Ready through triage. A ticket has external provenance when its Workbench `source` has
  `external: true`; or `source: "github"`, whatever the repository and flags, the idea inbox included
  (BENCH-440: an inbox ticket that is already Ready waits until Kevin approves it); or when its
  `created_by` matches none of `TRUSTED_CREATOR_PATTERNS` (`src/triage/provenance.ts`): `human`,
  `claude-mac`, `mcp-*`, `codex-*`, `keg-*`, `bullpen-leon`, `bullpen-audit`, `bullpen-release`,
  `knowledge-import`, `project-discovery`; after Workbench's auth cutover a listed name counts only when
  Workbench authenticated the ticket or it predates the cutover (see "Authenticated creators"). A ticket with a
  `check_filed` record is not external either (BULLPEN-867, see "Check tickets"). `bullpen-release`
  (BULLPEN-256, Kevin's decision) is the release job, so the release reviewer's findings reach normal triage
  without the outside-ticket question. Those findings are model-written from diff and commit text, so this trust
  stops there: `bullpen-release` is **not** a self-ticket creator (`SELF_TRUSTED_CREATORS`), and dispatch
  refuses its Bullpen-project tickets (`self-improvement tickets need a ticket created by Kevin or the
  self-audit`) unless the release job's record shows it filed that ticket (see "Release reviewer tickets",
  BULLPEN-633) or Kevin adds it to `BULLPEN_SELF_TRUSTED_CREATORS`.
  Bullpen's coordinators (`bullpen-coord-*`) are **not** trusted: they pick their
  own X-Agent and could be prompt-injected. Such a ticket is blocked (`cause: user_input`) with the
  question `This ticket came from outside (creator <x> / external source). Add it to the queue, or start it now?`
  and options `Add to the queue` / `Start now` / `Not now` / `Cancel it`, whatever the model decided, and none of the model's field changes are
  written. A duplicate decision may still cancel it. External tickets are also left out of the
  other-tickets list the model sees, and can be neither a duplicate original nor a dependency.
  Coordinators are told never to file tickets, and to set `source.external = true` on any ticket filed
  from outside content (GitHub issues or comments, web pages, repo text).
- **Leon cannot re-feed tickets to Tess:** his `update_ticket` sets status `needs_spec` only on a ticket
  that is `ready` now (a demotion); from any other status it is refused. He cannot edit a Bullpen ticket
  at all (Workbench project `bullpen`, or the Workbench project of the managed project named `bullpen`;
  `isSelfTicket`, shared with the dispatch gate) ("Bullpen's own tickets can only be edited by Kevin or the
  self-audit"), since the self-improvement dispatch gate trusts such a ticket's creator. The same refusal
  covers `workbench` and `kegclaude` tickets ("tickets in protected project <name> can only be edited by
  Kevin or the self-audit").
- **Ready tickets** are covered by directive #0 whoever moved them there. Coordinators still pick up
  managed projects only; Ready tickets elsewhere wait for Claude Code sessions.
- **How:** one SDK query per ticket on `claude-haiku-5-5` (at most 4 turns, 2 min), never Leon's
  conversation: no built-in tools, no settings files, no saved session, on a freshly read
  `claude-oauth-token` (never the overflow key; no Keg or GitHub credentials). Its MCP server
  `bullpen-triage` has one tool, `submit_decision`. The prompt holds the ticket (title, description,
  acceptance, labels, priority), Kevin's answers to earlier triage questions taken only from Bullpen's own
  record of his taps (`triage_answer` events, and only while the ticket is still at the version the
  answer produced: any later edit voids them). That section holds only code-built lines, `Kevin chose
  option <n> ('<label>')` with the label flattened and capped at 40 characters; the questions they answer
  are model-written and go inside a `leon` fence. Then the ticket's latest 5 Workbench comments, the project's
  other open, non-external tickets (id and title only) and, for managed projects, the clone's
  `README.md` and `AGENTS.md`. The docs are read as coord, at most 8 KiB each, and only when the file
  is a regular file, not a symlink, and resolves inside the clone; nothing is run. All of it is fenced
  as untrusted. The model's output is untrusted too: code validates it, and an invalid decision leaves
  the ticket in `needs_spec` for a later run. A Ready ticket is moved there, with one comment naming the reason. Doc reads run under `timeout 5`, and a clone whose project has
  an active coordinator run is not read at all.
  - Workbench comments, even on trusted tickets, reach the model fenced, and the prompt says they carry
    no authority (a comment claiming "Kevin chose ..." is not an answer). They cannot change the decision's
    authority: provenance, duplicate and dependency rules are code. Their only real effect is on the
    acceptance text Tess writes into empty criteria.
- **Writes:** Workbench agent `bullpen-triage`. One PATCH under the listed ticket version, then exactly
  one comment saying what triage did (the ticket's audit trail); a Ready ticket left unchanged gets neither
  (BENCH-344). A version conflict or any other
  Workbench refusal skips the ticket this run, with no comment. A failed model query skips that
  ticket; 3 failed queries in a row end the run.
- **Stuck tickets:** a ticket skipped 3 times at the same Workbench version for a reason of its own
  (`no_decision`, `invalid_decision`, `query_failed`, or `workbench_error` with a 4xx status) is not
  queried again until it changes. Version conflicts and Workbench 5xx or unreachable errors never count.
  Failed queries count here per ticket, separately from the run's 3-in-a-row stop. Each run logs a `triage_run` event with the
  number stuck; `triage_status` and the brief report it.
- **Pacing:** each run asks the pacer as P3, and asks again every 5 tickets; a denial before the run
  logs `job_skipped` (`job: backlog-triage`, with the pacer's reason), a denial during it ends the run.
- **Events:** one `triage` event per triaged ticket (actor `triage`; payload: ticket, project, action,
  names of the fields changed, whether the comment was posted; the question, options and whether it is
  the provenance question for `blocked`; the original's id for `duplicate`; never ticket text). A
  skipped ticket logs `triage_skipped` with a reason (`no_decision`, `invalid_decision`,
  `version_conflict`, `workbench_error`, `query_failed`) and the ticket version. Listing, comment and
  doc failures log `error` events (`stage: triage_*`).
- **Morning brief:** since BULLPEN-50 only what needs Kevin: `Answer Tess's <n> questions about new
  tickets; they are sent below.` under the opening line, and `Triage is stuck on <n> tickets.` under
  "Also:" when any are. Triage totals are not shown.
- **Tap to answer:** after the brief, each question goes out as its own message (a tap removes every
  button of its message) with one button per option, labelled `<ticket>: <option>`, callback data
  `triage:<triage event id>:<option index>`. Only Kevin's taps are accepted (the Telegram owner gate).
  A tap is handled in code, never by Leon, resolved against the stored `triage` event, and written with
  the triage Workbench client as Kevin's authority:
  - provenance question: `Add to the queue` moves the ticket to ready (`blocker: null`), approved for the
    heartbeat's normal cycle; `Start now` does the same, then starts it at once in code as Kevin's own start
    (`src/triage/start-now.ts`; no Leon turn) only when the heartbeat's own candidate check for that project
    (`readyCandidates`, which re-reads the ticket) admits it, so every usual limit applies and an edit since the tap
    voids the approval; only the autonomous cap does not hold it back. A refusal or error is told to Kevin and leaves
    it queued. `Not now` leaves it blocked with its other buttons still live (a second `Not now` writes nothing); `Cancel it` cancels it (`resolution: cancelled`).
    A tap on an old `Work it` button counts as `Add to the queue`. Each writes a comment
    `Kevin chose: <option> (via Telegram, on Kevin's tap)`;
  - any other question: the ticket goes back to `needs_spec`, then the same comment is posted; Tess
    re-triages it with the recorded answer.
  - BULLPEN-421, typed yes (`src/triage/typed-start.ts`): Kevin's own plain yes in his private chat ("yes", "ok",
    "go ahead"; never "yes?", a voice message or a forward) is his `Start now` tap on a provenance question when that
    question was delivered to his chat (notice ref `triage:<event id>`) in the last 7 days, is still open, and is the
    only Tess question shown since his last reply with nothing shown or said after it, or when the yes names its
    ticket ("yes POUR-9"). BULLPEN-801: it starts only when nothing at all was sent to him since the question and
    the question was sent within the last 30 minutes; otherwise Bullpen sends the question and its buttons again. It goes through the same tap code and rules; the comment says `(via Telegram, Kevin typed
    yes)`. A bare yes while Tess questions are the last thing shown but no single start question is applied to
    nothing: Kevin gets one line pointing to the buttons, and there is no Leon turn. Otherwise the yes is an ordinary
    Leon turn.
    BULLPEN-452: every new outside question recommends `Not now`, and a typed yes never starts against a
    recommendation, so it now starts only a question stored without one; for new ones Kevin taps the button.
  Every tap path applies the answer only while the ticket is still at the version triage blocked (stored in the
  `triage` event, the version right after its PATCH), using that version, and while its current blocker
  is still `cause: user_input` with `reason` equal to the stored question. An applied answer's `triage_answer` event
  stores the version its PATCH produced and a fingerprint of the ticket's text. Otherwise (BULLPEN-742):
  - still blocked on that question, but at a newer version (an edit or a claim raises it; a comment does not): the
    answer is not applied. The ticket goes back to `needs_spec` with no blocker, so the next triage run looks at it
    again and can ask a fresh question; a comment and the reply to Kevin say so, and the `triage_answer` result is
    `requeued`. An edit that lands while the answer is being written is read again once and handled the same way;
  - blocked on something else, or a question stored without a version: no PATCH at all (the ticket keeps its status
    and blocker), only a comment saying so, Kevin is told, and the result is `refused`. A refused tap does not count
    as an answer, so the question stays open.
  A tap on an unknown, already answered or superseded question is ignored (an `error` event,
  `stage: triage_tap`); a ticket no longer blocked is left alone. Each applied answer logs a
  `triage_answer` event (actor `kevin`).
- **Pause and resume:** Kevin sends exactly `/triage off` or `/triage on` (job `active` flag; logged as
  an `answer` event). Leon has `triage_status` (24 h counts by action, stuck count, last 10 decisions
  as ids) and `pause_triage` (pause only; logs `triage_paused`). Leon never triages and never moves
  tickets to Ready himself.
- **Capability check (BULLPEN-203):** before an autonomous start, the dispatcher and Leon's start check the
  ticket's text against what a run for its project can do (`src/triage/preflight.ts`: code in a docs-only
  project, Kevin's Mac or local skills, a bigger model or max effort, a deploy the project lacks, Bullpen's
  own database, another repository). A mismatch refuses the start with `capability_mismatch: <reason>
  ("<evidence>"): <remedy>`; Kevin's own start goes ahead. In a turn he typed, Leon's dispatch is his own start only when the message orders a start, and orders it for that ticket when it names any (BULLPEN-798). A start that carries a refusal signal (letters of a non-Latin script, a refusal or warning sign such as ❌ 🛑 👎, or a listed foreign word for no, don't or stop, `src/leon/refusal-signal.ts`) is not his start: Leon's dispatch then starts nothing and Kevin gets a Start button (BULLPEN-812). Other extra words and emoji change nothing. Every triage fire (also one the pacer denies)
  recomputes every open ticket in every Workbench project from the same listing and stores the verdict
  with the ticket version and a fingerprint of the project config (`capability_verdicts`,
  `src/triage/capability-ledger.ts`). A ticket in a Workbench project no Bullpen project runs is
  `unavailable` (`no_bullpen_project`); a verdict older than two hours or from before a config change
  reads `unknown` (`stale_evidence`); a ticket never assessed is `unknown` (`not_assessed`). Repeated and
  older-version updates change nothing; a ticket that leaves the listing is closed and reopens when it
  comes back. `GET /api/capability` (optionally `?project=<workbench id>` or `?ticket=<id>`) is the
  read-only result for Workbench's milestone list and detail: revision, freshness, verdict, stable reason,
  remedy and owner, plus the ticket words behind a gap. It needs a sign-in (BULLPEN-377): without a
  session it is a JSON `401 {"error":"login_required"}`. It covers capability only, not
  dependencies, approvals, release gates or capacity, and never starts a run, changes a permission or
  asks for an approval. The weekly digest's detail carries a "Capability check" line: open tickets by
  verdict, coverage, runs blocked on a capability this week, the ones the check missed and flagged
  tickets that finished anyway, for the routing follow-up.
- **Preflight results in Workbench (BULLPEN-700):** after each of those checks Bullpen posts every open ticket's result
  to Workbench's `POST /api/preflight` (`src/triage/preflight-post.ts`): ticket, revision, `executable`, `refused` or
  `unsupported`, and fixed reason texts, never the ticket's words or a config value. A ticket on hold in Bullpen is sent
  as `refused` (`held`). Before a check, Bullpen compares the project config and each ticket's text, dependencies and
  hold with the last check; if any changed it first posts `POST /api/preflight/invalidate` for all results (always with
  cause `permission`), then the check sends new ones. So a change reaches Workbench with the next check, up to 30
  minutes later. A failed post is logged as a `warn` event with stage `preflight_post` and is not marked sent: results
  go again with the next Workbench post or check while they are under two hours old, an invalidation before the next
  check. Neither delays a start.
- **Assumption check (BULLPEN-266):** after a run claims its ticket, and before its first paid attempt, Bullpen compares
  the ticket's text with Workbench and main (rules in `src/triage/assumptions.ts`, reads in
  `src/coordinator/assumption-check.ts`; no model call). It looks for commits on main that name the ticket or read like
  it, open tickets with a similar title, cited tickets that were cancelled or do not exist, files not on main,
  Workbench documents a run cannot open, and empty or vague acceptance. Listing Ready tickets does none of this, so
  the dispatcher is no slower; the Workbench reads run beside the worktree setup, at most six cited tickets, each
  given up after 10 seconds.
  - *Uncertain* matches go into the run's prompt with their evidence, fenced ("Check these before you build"). They never
    close, block or change a ticket.
  - *Concrete* blockers stop the run before any attempt: only a sentence that says nothing but "depends on / blocked by /
    waits for <ticket>". If that ticket is open, this one is blocked on it (`depends_on` is added) and returns to
    Ready by itself when it is done; if it was cancelled or does not exist, the block goes to Leon. A prerequisite
    merged and waiting for its release, or one that waits on this ticket, is only flagged.
  - Never held: a P0 (which also skips the Workbench reads), a run Kevin started himself, and a ticket already held
    once with the same text. To overrule a hold, move the ticket back to Ready (remove the added dependency if it is
    still open).
  - Each check that found something or could not read a source logs an `assumption_check` event (`held`, `findings`,
    `unread`). A source that cannot be read never stops a run.

## Captures from Telegram (BULLPEN-95)

On by default since BULLPEN-163: set `BULLPEN_CAPTURE=off` (exactly `off`) in bullpen's `env` in jonas-config's `catalog.json` to turn it off. While off, every message goes to Leon as before and no capture is made.

A picture, a forwarded message (a forwarded voice note is never downloaded), a message that is just a link, or one starting with
"capture" or "file this" followed by a pause or "for <project>", or "task", "note" or "idea" followed by a pause or "for" (typed or spoken; never when it
names a ticket id) is filed as one ticket by code, with an
Undo button; no Leon turn runs on it. If Kevin's own words do not name exactly one project, Bullpen asks with
buttons. The ticket is `needs_spec` with `source.external`, so Tess asks "Add it to the queue, or start it now?" before any work. Captures never
go into a protected project. Links are not opened. Pictures (JPEG, PNG, WebP, up to 5 MB) are held in memory and
attached to the ticket. Albums become one capture per picture; files and videos are ignored.
Tess's read-only triage does read capture tickets; she can only ask that question, never mark one a duplicate. Undo cancels the ticket but keeps its attached
picture (marked external) in Workbench.
A ticket Leon files while handling a forwarded message follows the same route (BULLPEN-810): `needs_spec`,
`source.external`, the `capture` label, and refused in a protected project. In such a turn Leon cannot rewrite the text of a
ticket that is not already external, or set P0.
A ticket Leon files from Kevin's own voice note is not parked (BULLPEN-814). The words are his, not outside text: a
forwarded voice note is dropped before it is downloaded, so it never becomes a turn. Parking would also protect nothing,
because his voice can already start a trusted ticket in an unprotected project. Voice still cannot approve an outside
ticket, start protected work that is not approved, close a ticket, release a hold or set P0.
A picture accepted from Telegram but not finished when Bullpen restarts is not processed again (BULLPEN-628): like a
typed or voice message, it is named in the "I restarted before I finished answering" notice, so Kevin can send it again.

## Leon's project group (BULLPEN-122)

One Telegram supergroup with forum topics: one topic per project plus General, and Leon as the only bot. Questions and
notices about one project go to that project's topic; anything about several projects or the whole system (cause-based
exceptions, briefs, Bullpen's own approvals such as rules, blog drafts and clean-ups, self-deploy notices) stays in Kevin's private chat. Without a group everything stays in
the private chat, as before.

**Setting it up (Kevin, about 2 minutes).** Create a group, turn on Topics, add Leon and make him an admin with
"Manage topics" (an admin bot also sees plain messages, not only commands), then type `/usegroup` in the group.
Bullpen reads the chat id from that message itself (no ids or keys are pasted) and answers in General. Typing
`/usegroup` in another group moves Leon there and clears the old topic map.

**Topic map.** Kept in the database (`telegram_group`, `telegram_topics`). A project's topic is created with
`createForumTopic`, named after the project, the first time Bullpen has something for it. To use an existing topic
instead, type `/topic <project>` inside it (the project's Bullpen name, for example `/topic overpour`); that also
re-binds a project. **Adding a project** needs nothing more: its topic appears with its first question or notice, or
bind one by hand with `/topic`. If a topic cannot be created (Leon lacks "Manage topics") or Kevin deleted or closed it,
that message goes to the private chat instead; a deleted or closed topic is forgotten and the next message for the
project creates a new one.

**Boardroom topic (BULLPEN-221).** Open Boardroom Asks are posted only in the group's "Boardroom" topic, by the same bot,
each with an Approve button. The topic is created with the first Ask; to use an existing one, type `/boardroom` inside
it. Only Kevin's own tap approves (the owner gate drops everyone else's), and text written in the topic approves
nothing. Rejecting stays on the Workbench Boardroom page. Asks never fall back to the private chat: with no group, or
when the topic cannot be created, they wait and are tried again every 5 minutes, and Kevin is told in his private chat
at most once a day. A deleted or closed topic is created again on the next try. When Workbench fails on an Approve tap,
the reply says it was not recorded, and an Ask that is still open is posted again with its button within about 5 minutes
(BULLPEN-733). Asks posted in the private chat before
this change keep a working button there.

**What goes where.**
- Leon's `ask_kevin` about a ticket, and `notify_kevin` about tickets of one project, go to that project's topic.
- A design ticket's screenshots (below) go to its project's topic.
- Kevin's message in a project topic goes to the message router (below): it answers in the topic, gives the
  status, files a ticket in that project (the capture flow: `needs_spec`, external, with an Undo button; protected
  projects refuse captures), or asks its one-line question first with a "File in <project>" button. A forwarded
  message is filed as a capture without routing. A Telegram reply to a question Bullpen asked in the topic answers
  that question instead and is recorded on its ticket. Taps and replies to a question that is not about a blocked
  ticket (such as "Start now") go to Leon, who answers in the private chat.
- A message in General (or a topic not bound to a project) is a normal conversation with Leon; he answers in Kevin's
  private chat, never in the group, since the group may have other members.

**Message router (BULLPEN-179).** Each message Kevin sends a prototype's own bot (through botkit) or a project topic
is read by one small model, Haiku 5.5 at low effort (`src/message-router.ts`), which picks exactly one action:
`answer` (a question about the app), `status` (what is happening), `file` (a clear change: filed at once, with a
one-line summary of what will change) or `confirm` (unclear: a one-line question, nothing filed until Kevin says
yes). It answers only from facts Bullpen gathers (`src/router-facts.ts`): the link and health, a prototype's brief,
the project's open tickets, its last five runs, and the start of the README for Kevin's own projects. In a
project topic, asked to see the app, it answers with a fresh screenshot of the live home page: only with
`BULLPEN_SCREENSHOTS=on`, only for Keg and push projects with a `health_url`, at the address in the project's
config, under the page guards and sandbox of the live check ("Independent live check", step 4; `live_check_proofs`
does not limit it, since Kevin asked). A prototype project's topic gets a picture of its registered address the same
way ("Independent live check", step 4). A prototype's own bot cannot send pictures, and its facts say so. When none
can be taken it says so. Its only tool is `decide`; the
project comes from the bot or topic, never from the text; the facts, the last eight turns of the conversation (six
hours, table `router_turns`) and the message are fenced as untrusted data. Each call asks the usage pacer first at
priority 1 (not the overall run ceiling, since no run starts); a refusal, a failure or a timeout (60 s)
gives a confirm question instead, so nothing is filed without the model or Kevin's yes. Every choice is a `route`
event. For a prototype bot, keep, drop and thanks are still handled in code; a confirm is queued with `buttons`
(`[{label, reply}]`) in botkit's outbox (botkit sends a tap back as a reply whose text is `reply`) and a typed yes or
no works the same (table `router_pending`, one per bot, forgotten after a day, and cleared only once the yes has
filed it). A reply may name its sender in
`from`; a reply from anyone but `TELEGRAM_OWNER_ID` is ignored with no answer (`telegram_rejected`, stage
`prototype_reply_sender`). A reply without `from` is refused (HTTP 422) and logged the same way (BULLPEN-799). `drop` asks yes or no first and drops only on the yes. While Keg
reports the prototype as `stopped`, a change or a yes to an earlier change files nothing and the answer says it is
stopped; keep and drop still work, and botkit's outbox still lists it as `active` so its bot stays (BULLPEN-847).
What a released bot never collected goes through Leon's chat at the next prototype sync, within about a minute; a yes or
no question stays behind, because only that bot could take the answer (BULLPEN-848). A ticket's title is always Kevin's own
words, never the model's (it has read untrusted facts and a title is not fenced). Any message that is not a yes or no
clears a waiting confirm. A bare yes or no with no question open never reaches the router: nothing is filed and the
answer asks for the change again, in a prototype's bot and in a project topic, where a question is answered only by its
button or a reply to it (BULLPEN-850). In a topic, a router or reply failure is logged (`topic_route`) and the message takes the
capture path as before.

**Owner gate.** Unchanged: only Kevin's Telegram user id counts, in his private chat or in a supergroup. Other
members, other bots and anonymous admins (who post as the group) are rejected and logged as `telegram_rejected`.
Messages and taps in any group other than the adopted one are ignored. Voice notes and pictures in the group are
ignored (send them in the private chat).

**Screenshot questions (design choices).** A coordinator on a ticket that asks Kevin to choose between designs (work
type experimental, or acceptance that says to show Kevin screenshots) saves 2 to 10 PNG or JPEG screenshots in its
worktree and ends with a `blocked` result carrying `choice: {question, options, images}`. Bullpen reads each image
itself while the worktree exists: the path must stay inside the worktree after symlinks are resolved (and the opened
file is checked again), the file must be a regular file with no other hard links, a PNG or JPEG by its first bytes, at most 5 MB each. Once the ticket is
blocked, the images go to the project's topic as one album (`sendMediaGroup`), then the question with one button per
option and "None of these". A tap is recorded on the ticket in code as a comment (and, when it resolves the blocker,
the ticket moves to Ready with the decision in its acceptance, as for any ticket question). In the group, "None of these" asks
Kevin to reply to the question in his own words; his reply is recorded the same way. Without a group the question
comes to the private chat, where "None of these" is recorded as a no (the ticket stays blocked) and Leon follows up. Outcomes are `choice_ask` events. The
question and labels pass the same redaction and plain-words rules as any notice.

## Web access

Bullpen's HTTP server (port `8410`) serves a read-only web UI beside `/healthz` and `/readyz`. Since
BULLPEN-89 (Kevin's decision, 2026-12-07) the page, its assets, every `GET /api/*` read and the
`/api/stream` WebSocket are open with no login: `https://bullpen.example.test` opens straight to the live page.
Kevin's chat with Leon is the exception (Kevin's directive #23, 2026-12-08): it stays behind a login even on
the home network and Tailscale. So do `/api/release-blocks`, `/api/history`, `/api/capability` (BULLPEN-377) and `/api/traces` (BULLPEN-562).
The UI is read-only (Plan C): nothing in it changes state or sends to Telegram.

- **Read-only:** only `GET` is served (any other method is a JSON 404), apart from `POST /login`, which only
  turns a login link into a chat session. No open web route writes anything else. (botkit's internal routes,
  `/internal/botkit/*`, are not part of the page: they need botkit's own bearer secret and come before the
  web checks.) Anything added later that changes
  state or speaks to Leon as Kevin needs its own login; it must not be added to the open routes.
- **Chat login** (`src/web/chat-privacy.ts`, `auth.ts`, `sessions.ts`): chat history always needs a login. Without
  a session `/api/events` and the stream serve only the event kinds listed in `PUBLIC_FIELDS`, with only the payload
  fields listed there, so a new kind or field starts private. Never served: `message`, `ask`, `answer` (Leon's words
  to a run), `prototype_reply`, `triage_answer`, anything by actor `kevin`, triage questions and options, and hold
  reasons. For a prototype's run free text (commands, summaries, reasons) is left out too, because its tickets are
  Kevin's replies to its bot. `/api/directives` omits `text` (except built-in rule 0), `/api/jobs` omits `prompt`,
  `/api/holds` omits `reason`, `/api/queue` blanks prototype titles and `/api/runs` omits prototype reasons.
  Without a session `/api/chat` is a JSON `401 {"error":"login_required"}`,
  ids and `lastId` paging of `/api/events` are unchanged;
  the page shows "The chat needs a sign-in" in the chat panel. `/web` in Telegram sends the address and a
  one-time link `<BULLPEN_PUBLIC_URL>/login?t=<token>` (valid 10 minutes, sent with link previews off, stored
  as `[web address and chat login link sent]`, never seen by Leon). `GET /login` shows a "Sign in" button and
  never uses up the token (a link preview cannot burn it); `POST /login` uses it up and sets a 12-hour
  `bullpen_session` cookie (`HttpOnly; Secure; SameSite=Strict`) that opens the chat. Only SHA-256 hashes of
  tokens and sessions are stored (`web_sessions`). `/login` sits behind the same Host check and client gate as
  every other web path. A stream opened with a session carries the chat; when the session expires or its row is
  deleted, it gets only the public view from then on.
- **Host check:** every web request (everything but `/healthz` and `/readyz`, which stay open to any `Host`
  for Keg) must carry `BULLPEN_PUBLIC_URL`'s host as `Host` (case-insensitive), else a plain `403 Wrong host.`
  before routing. This stops DNS rebinding: a hostile website that points its own name at Jonas makes the
  browser send that name. No CORS headers are sent, so other sites cannot read responses either, except `/api/model-stats`
  (see below).
- **Who can reach it:** the web UI is meant for a private network behind the deployment's reverse proxy. The read-only page needs no login; the chat with Leon always needs the sign-in link. Connection and client checks live in `src/web/`.
- **What it shows:** events and chat are redacted when written, and every API and stream body goes through
  the redactor again, then through a credential-shape filter (`src/web/client-json.ts`): text shaped like
  an Anthropic key or token (`sk-ant-`), a GitHub token (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`,
  `github_pat_`), a Telegram bot token, a `tskey-` or `AKIA` key, a Vault token (`hvs.`, `hvb.`, `hvr.`), a `Bearer` header value or a `/login?t=` link
  becomes `[redacted]`. Unapproved prompt jobs show no prompt.
- **`/web`:** Bullpen (code, not Leon) replies `Bullpen is at <BULLPEN_PUBLIC_URL>` and the chat login link.
- **Read API** (BULLPEN-6): `GET` only, JSON (`application/json`, `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`). An unknown `/api/` path is
  a JSON 404, a bad query parameter a JSON 400, and a failure a JSON 500 plus an `error` event
  (stage `web_api <path>`). Every body passes through the redactor again before it is sent. No route makes a
  network call: all data is what Bullpen already holds.
  - `/api/events?after=<id>&limit=<n>`: events in id order. `limit` is clamped to 1..500 (default 500).
    Without `after`, the newest `limit` events (replay on load); with `after`, the next `limit` events after
    that id (page forward with the returned `lastId` until `events` is empty). A row whose payload does not
    parse is skipped, and `lastId` moves past it. A response carries at most 1 MB of rows; when cut it says
    `truncated: true` (paging forward keeps the oldest rows, the replay the newest).
    Each tool call is a `tool_use` event (`subagent_start` for a subagent) with a `callId`, then one `tool_end` event with
    the same `callId`: `finished`, `durationMs` and `failed` (the tool reported an error; a refusal Leon's tool returns as
    text is not one). A call still open when its attempt, run or Leon turn ended has `finished: false` and `null` for the
    other two. A command moved to the background ends when it is moved. In a run, times are when Bullpen received the
    lines. No `tool_end` means the call is still open, or it has no `callId` because it is older than BULLPEN-684.
  - `/api/runs`: `active` (the supervisor's running runs) and `ended` (the latest 50 ended runs, with reasons,
    read in one query). Cached for 5 s.
  - `/api/queue`: the Ready candidates, stuck and ended-badly runs from the last stored heartbeat snapshot,
    with its time `at` (`null` before the first heartbeat). No Workbench call.
  - `/api/services`: per health-checked service (each project with a `health_url`), `ok`, `unhealthy` (the
    heartbeat saw it not running), `check_failing` (its check failed 3 times in a row) or `unknown` (no
    heartbeat yet), from the heartbeat state. No Keg call.
  - `/api/traces` (BULLPEN-562, needs a session): the newest 3 live releases step by step, from the first wait to live,
    and the last day of scheduling passes. The page shows it under "Where release time goes". A step is `computing` when
    the processor time of its processes is at least half its length, `waiting` when it is less or when the work is
    elsewhere (the reviewer, Keg, running agents), and `unmeasured` when the time was not recorded. Releases from before
    this shipped have only the stages in the event log, so their tests, review and build are one `unmeasured` step. A
    command's processor time is read from `/proc` every 2 s (in a worker thread, see "Command limits"), so it is slightly
    low; a scheduling step's is the whole Bullpen process's, so it is an upper bound. Spans are in
    `trace_spans`, kept 14 days. A trace that cannot be written is an `error` event (stage `trace`) and never stops
    a release or a heartbeat.
  - `/api/directives`: every directive, active or not. An inactive standing directive (Leon's proposal, or a
    revoked rule) has `untrusted: true`: its text is Leon's, shown (with a chat session) so Kevin can approve it.
    Without a session there is no `text`, except built-in rule 0.
  - `/api/jobs`: every job. A prompt job whose directive is not active (unapproved or revoked) has no
    `prompt` field; built-in and approved jobs show theirs. Without a chat session no job has a `prompt`.
  - `/api/usage`: the pacer status (band, latest window readings, pause). `claudeUsageBySource` lists the last 7 days
    of Claude usage by source, highest cost first: `source`, `sessions`, `estimatedCostUsd` and `unmeasuredRows`
    (rows with no cost).
  - `/api/model-stats` (BULLPEN-640): `days` (14), `minSample` (20) and one row per first `model` and `size`
    (`small` complexity 1-3, `medium` 4-5, `large` 6 and up, `unrated`). It counts tickets first tried in the window
    that have no run still open. Each of `newTokens` (input, output and cache write), `minutes` (run wall time),
    `costUsd` (list price), `finishedShare` (of tickets tried) and `retryShare` (of finished tickets: a model retry, or
    a run after a done one) has `value`, its sample count `n` and `smallSample` (`n` under 20). Tokens and cost are
    split by model (BULLPEN-682): over finished tickets, `newTokens` is what this model itself used and `costUsd` is
    the attempts started on it, helper models included. So a retry or helper model can have a row with `finished` 0. A
    usage row without that detail counts under the ticket's first model. Tokens and cost skip
    tickets with unmeasured usage. No ticket or project is named. When `BULLPEN_PUBLIC_URL`'s host starts with
    `bullpen.`, this one route sends `Access-Control-Allow-Origin` with the same origin under `boardroom.`, so the
    Boardroom models page can read it; with any other host it sends none.
  - `/api/holds`: the ticket holds in force (`reason` only with a chat session).
  - `/api/chat?limit=<n>`: the newest `message` events by `kevin` and `leon`, oldest first (default 100,
    clamped to 1..500; at most 1 MB, then `truncated: true`). Needs a chat session (else JSON `401`).
    Read-only: nothing in the UI sends to Telegram.
- **Event stream:** WebSocket `/api/stream`. On the HTTP upgrade the `Host` must be `BULLPEN_PUBLIC_URL`'s host
  and the `Origin` header must equal its origin exactly, and the client must pass the client gate (else a bare
  `403`; this blocks DNS rebinding, cross-site WebSocket hijacking and containers), then the path is checked (else a bare `404`). Either way the socket is closed
  before any frame is sent. A direct client (curl, a script) must send that `Origin` too. At most 10 streams
  are open in total and 5 per client; one more gets a bare `503`. A client is the browser's address as the
  client gate reads it (the last `X-Forwarded-For` entry, which Caddy sets), so each phone or Mac counts
  separately (BULLPEN-89; it replaced the per-session cap). Only streams opened with a chat session get events
  whole; the rest get the public view (see "Chat login"). On connect
  the client gets `{"type":"hello","lastId":<id>}`, then `{"type":"event","event":{...}}` for each new event
  row after that id. One server-side loop polls the events table every second for all clients (at most 500
  rows per tick, so a burst drains over several ticks). It starts with the first client and stops when the
  last one leaves and at shutdown (before the database closes). A client with more than 1 MB of unsent data
  is dropped (it can reconnect and catch up with `/api/events?after=`). The server pings every 30 s and drops
  a client that did not answer the previous ping.
  Messages from clients are ignored (1 KB max frame). A corrupt event row is skipped and logged once with its
  id (`error` event, stage `web_stream bad_event`). If the event log cannot be read when the loop starts, no
  hello is sent and the client is closed with `1011`; the next client retries. Nothing in the loop can throw
  out of its timer: a failure is logged once as an `error` event (stage `web_stream`).
- **UI** (BULLPEN-14): `GET /` is the page, `GET /assets/<name>` its script and stylesheet; no login (BULLPEN-89),
  except for the chat panel, which needs a chat session.
  - **Layout** (BULLPEN-292): one centred column. First the day's summary (`/api/overview`) as four cards: what is
    happening now, done today, waiting on you, stuck. The last two list every ticket whose last run ended badly and that
    Workbench still shows open: the 50 tickets that ran last are read one by one, older ones from Workbench's list of
    blocked tickets, so just after a restart the older ones appear with the next refresh (BULLPEN-663). Below it three sections, closed until clicked: Scoreboard
    (`/api/history`, last 4 weeks), Who is working (`#office`, see below) and Chat with Leon (a read-only mirror of
    `/api/chat`, oldest at the top, newest at the bottom, Kevin's messages right-aligned in blue and Leon's
    left-aligned with a gold edge). "Details: on" in the header adds Recent events (the newest 50, newest first, live
    from the stream) and the tabs: Coordinators (`/api/runs`), Queue, Directives, Jobs, Usage, Services, Holds, each
    read from its API when opened and every 15 s while open. Clicking a coordinator's ticket opens a side panel with
    the run and that ticket's last 10 events (from the events the page holds: the 500 replayed on load plus
    everything live since, at most 1,000). An inactive standing directive (`untrusted: true`) is shown with an amber
    `untrusted: Leon's text` label and a marked, italic text; an unapproved job's prompt shows as withheld. At 800 px
    wide or less the cards stack and each table row becomes a list of labelled values.
  - **Who is working** (BULLPEN-15, BULLPEN-292): a text list of Leon, Tess, the coordinators and their subagents with
    what each is doing, plus the Ready count from the last `heartbeat`. It is built from the events the page already
    holds and makes no request of its own; there is no animation and no render loop. `web/office/state.ts` is the pure
    reducer, `visibleMotion` adds the time rules and `web/office/summary.ts` the words. A coordinator stays listed
    after its run ends until the next run starts in that project; a late working event never revives an ended one.
    `usage_pause` shows everyone as paused until `usage_resume`, the next `dispatch`, or the pause's own end.
  - **Live updates:** on load the page reads `/api/events?limit=500` and `/api/chat`, then opens
    `/api/stream`. After each `hello` it pages `/api/events?after=<newest id held>` (at most 5 pages; a `hello` during a
    catch-up runs one more pass after it) so a reconnect leaves no gap; events are de-duplicated by id. If the
    first history load fails it is retried after 2 s, doubling to at most 60 s. A dropped stream reconnects after 1 s, doubling to
    at most 30 s, reset by the next `hello`. The status pill in the header reads connecting, live or
    reconnecting.
  - **Text only:** every value from the API or stream is put on the page with `textContent` or text nodes
    through one helper (`web/escape.ts`); no markup-parsing DOM API (`innerHTML` and the like) appears in `web/`,
    and a test fails the build if one does.
  - **Headers:** every `/` and `/assets/*` response carries
    `Content-Security-Policy: default-src 'self'; connect-src 'self' wss://<host of BULLPEN_PUBLIC_URL>; img-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
    (the `wss://` host is built once at startup from `BULLPEN_PUBLIC_URL`; no other WebSocket host is allowed),
    `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`.
    `index.html` is `Cache-Control: private, no-cache`; assets carry a content hash in their name and are
    `private, max-age=31536000, immutable` (private: no shared cache keeps them).
  - **Build:** `npm run build` runs `tsc`, type-checks `web/` (`web/tsconfig.json`, DOM types) and bundles it
    with esbuild (`scripts/build-web.mjs`) into `dist/web/index.html` and `dist/web/assets/` (no source maps).
    The image's build stage runs it, so the UI ships in `/app/dist/web`. At startup Bullpen reads
    `index.html` and the `.js`/`.css` files directly in `assets/` into memory; only those exact names are
    served, so any other `/assets/` path (including `..` and encoded forms) is a plain 404, never the page.
    If `index.html` is missing, startup logs an `error` event (stage `web_static`) and `/` answers 503
    `The web UI is not built`.

## Leon's blog

Opt-in (`BULLPEN_BLOG_SCHEDULE`). A separate drafting agent writes posts for Leon's own section of
kgeng.dev from Bullpen's records. Nothing is published without Kevin's exact `/publish <id>`, and
publishing is code, not an agent.

- **Drafting** (`blog-draft`, kind `blog`, a P2 pacer job; a denial logs `job_skipped` with the pacer's reason):
  its own SDK query (`claude-sonnet-5-6`, at most 30 turns, 15 min), never Leon's conversation, on a
  freshly read `claude-oauth-token`. Its MCP server `bullpen-blog` has exactly `blog_sources` (recent
  posts and slugs, recent runs), the self-audit's five read tools and `submit_draft { title ≤ 100 one
  line, slug /^[a-z0-9-]{3,80}$/ unused, markdown ≤ 20000 }`, once per run. All reads are fenced and
  redacted. Leon has no blog tool, and no tool can approve or publish.
- **checkDraft** runs on the title, slug and markdown. It rejects registered secrets, IPv4 and IPv6
  addresses, private hostnames and project names, `sk-ant-`, `ghp_`,
  `github_pat_`, `hvs.`, email addresses and `BULLPEN_BLOG_PRIVATE_TERMS`, in the text and in an
  NFKC-normalised copy with invisible format characters (zero-width, soft hyphen, bidi) removed. A failing draft logs
  `blog_rejected` with rule categories only (never the matched text) and nothing is stored.
- A passing draft is stored in `blog_posts` (status `draft`, `body_sha256`), filed as a Workbench
  proposal document in project `bullpen` (agent `bullpen-blog`) and submitted for review, and Kevin
  gets an `approval_request`:
  `Blog draft #<id> "<title>" is ready: <doc id>. Reply /publish <id> to publish it on kgeng.dev.`
  It logs `blog_draft`. A draft whose document could not be filed can never be approved.
- **`/publish <id>`** (exact):
  - On a `draft` with a filed document it approves: status `approved`, `approved_sha256 = body_sha256`,
    an `answer` event. It then publishes when publishing is configured.
  - On an `approved` post it only publishes (retry, or after the URL is set). It never re-approves or
    changes `approved_sha256`, and the hash and content checks below still apply.
  - `published` and `rejected` posts get a short refusal and nothing changes.
  - `BULLPEN_BLOG_PUBLISH_URL` unset: nothing is sent anywhere. The reply says the post is approved and
    that publishing will be possible once the kgeng.dev CMS endpoint (SITE-31) exists, so send
    `/publish <id>` again then.
  - Set: Bullpen publishes and replies with the outcome (`published`, `refused`, `failed`). After a
    failure, the same `/publish <id>` retries.
- **Publishing** refuses (event `refused`) unless the status is `approved`, the current body hashes
  to `approved_sha256` and checkDraft passes again (after the CMS secret is read). It then sends
  `PUT <origin>/api/cms/posts/<slug>` with `Authorization: Bearer <kgeng-cms-admin-secret>` and
  `{ title, markdown, source: "bullpen", published: true }`, and an unauthenticated
  `GET <origin>/api/posts/<slug>` must answer 200 (redirects are errors, 30 s timeout each). Only then
  is the post `published` (event `blog_published`). Any failure logs an `error` event
  (`stage: blog_publish`, status codes only; `putLanded: true` when the PUT succeeded) and the post
  stays `approved` (retry with `/publish <id>`).
- Kevin's posts stay in Notion; Leon's never go there. The CMS endpoint, the `source` column and the
  separate listing are kgeng.dev's side (SITE-31). kgeng.dev answers 401 for a wrong secret and 503
  when its `BULLPEN_PUBLISH_SECRET` is unset.
- **Publish check** (operator, on Jonas): `docker exec bullpen node dist/blog/publish-check-cli.js`.
  It reads the secret as the app does and PUTs a fixed post `bullpen-publish-check` with
  `published: false`, then requires the public read to answer 404. Prints status codes only.
  Exit 0 pass, 1 fail, 3 the check post is public. The unpublished check post stays in the CMS.

## Public office snapshot

Feeds the `/bullpen` map on kgeng.dev (BULLPEN-29). Pushed only when `BULLPEN_BLOG_PUBLISH_URL` is set (it
is the base URL); unset, nothing is built or sent.

- **When**: after each heartbeat beat (`heartbeat` and `overnight_kickoff` jobs) and after each run ends.
  A push never delays either. Pushes do not overlap (one already in flight makes the next a no-op).
- **Request**: `PUT <origin>/api/cms/bullpen-snapshot`, `Authorization: Bearer <kgeng-cms-admin-secret>`
  (the same secret as blog publishing; registered with the redactor, never logged), redirects are errors,
  30 s timeout. kgeng.dev answers 200, 400 invalid, 401, 413 (> 16 KB), 429 (> 60/min) or 503 (its secret is unset).
- **Body (v1)**: `{version, generated_at, agents[], projects[], totals}`. Only enums, counts, timestamps and
  allowlisted project keys and labels. No ticket ids, titles, run ids, commit messages, hostnames, IPs or error text.
  - `agents` (at most 12): `leon` (`working` while a Leon turn is open, else `idle`), `tess` (`paused` when the
    `backlog-triage` job is inactive, `working` during a triage pass, else `idle`), and `coord-1`..`coord-10`,
    one per running coordinator in start order (`working`). `since` is when the state began where Bullpen
    records it (coordinator start, Tess's last pause or triage run) and the snapshot time otherwise. `blocked`
    is allowed by the schema but not used.
  - `projects` (at most 20): only projects named in `BULLPEN_PUBLIC_PROJECTS` that are also in `projects.json`.
    `key` is the name lowercased with other characters turned into hyphens; `label` is a title-case form (letters,
    digits, spaces, `.` and `-`). `ready` is the number of Ready tickets in the last heartbeat's stored state (a
    project with a run in progress is not checked by the heartbeat, so it reads 0); `running` is whether a
    coordinator is running on it; `last_shipped_at` is when its newest shipped change
    (the ticket history behind the world feed) finished.
  - A coordinator on a project that is not allowlisted has `project: null`.
  - `totals` (last 24 h, capped at 9999): shipped changes (one per ticket, from any agent, in the 24 h before the
    history was last read; it refreshes hourly), runs started, tickets triaged by Tess. Nothing is sent until
    the history has been read once.
- **Validation**: the body is checked locally against the same strict rules the site applies (unknown keys,
  duplicate ids and keys, `agents[].project` must be null or a listed key, every length and range). An invalid
  body is never sent; it logs an `error` event `{stage: "office_snapshot", step: "validate", problems: <count>}`.
- **De-duplication**: a body identical to the last one the site accepted (ignoring `generated_at` and any
  `since` equal to it) is skipped for 25 minutes, so the site hears from Bullpen at least that often while it is
  up (the map treats a snapshot older than 90 minutes as stale).
- **Rate limit**: triggers are never dropped. One that arrives while a push is running is coalesced into a
  single trailing push that reads the state at send time. PUT attempts are at least 5 s apart, and after a 429,
  503 or network failure nothing is sent for 60 s (still coalesced).
- **Failure**: an `error` event `{stage: "office_snapshot", step: "put"|"secret"|"validate"|"build", status?}`, a
  status code or step name only (never response or exception text). The same failure is logged once, again when it
  changes, and at most hourly while it repeats. It never throws and never notifies Kevin.

## Private shipped-change details (BULLPEN-605)

The sender half of the private view of kgeng.dev/world (SITE-46). The public feed (`POST /api/cms/output-world`,
`{project, day}` pairs) is unchanged. Details travel only in this second request, under the same
`BULLPEN_BLOG_PUBLISH_URL` and the same bearer secret (`BULLPEN_PUBLISH_SECRET` on the site), so nothing new has to
be configured. Code: `src/office/world-details.ts`, `src/office/world-details-push.ts`.

`POST /api/cms/output-world/details`, `Authorization: Bearer <BULLPEN_PUBLISH_SECRET>`, at most 100 changes a request:

```json
{ "version": 1, "generated_at": "2026-12-28T10:00:00.000Z", "changes": [{
  "ref": "BULLPEN-605",
  "tile": { "project": "bullpen", "day": "2026-12-28", "n": 0 },
  "project": "bullpen",
  "title": "Ticket title", "why": "so the reason reads plainly", "who": "claude-mac",
  "usage": { "claude_cost_usd": 1.23 }
}] }
```

- `ref` is the Workbench ticket id and never changes: upsert by it.
- `tile` finds the public tile. `project` and `day` are the public feed's values (`project` is `null` for unlisted
  projects); `n` counts from 0 among changes with the same pair, in shipped order. The change belongs to the `n`th
  tile of that pair ordered by tile `id`. A later history can move `n`; the moved change is sent again, and where two
  rows claim one tile the newer `generated_at` wins.
- `project` is the Workbench project id, also for unlisted projects.
- `title`, `why`, `who` and `usage.claude_cost_usd` are `null` when Bullpen does not have them. `why` comes from the
  run's plain summary, `who` is the last agent to claim the ticket before it was done, and the cost is the shipped
  history's (`null` unless every run of the ticket reported it).
- Text is redacted of known secrets and is private: serve it only behind Kevin's login.
- The receiving route answers 200 with a JSON body once the batch is stored. 404, 405 or a non-JSON 200 means it does
  not exist yet: Bullpen says nothing and tries again after an hour. Any other failure logs one `error` event
  (`stage: world_details`, step and status only) and tries again after an hour; it never counts as a feed outage.
- Each change is sent when first seen and when its details change. After a restart everything is sent once more.

## First boot

1. Provide the env vars and mount the secret-id file (root-owned, mode 0400).
2. No manual `jonas-config` clone: Bullpen maintains `/data/repos/jonas-config` itself as a fetch
   cache (created with `git init` if missing, else only updated; never reset, because concurrent runs may be using
   copies of it) and, before every coordinator run, adds that run's own detached worktree of
   `origin/main` at `<run work dir>/jonas-config`. Like project clones, it is updated as coord with no
   credential, from a bundle of main Bullpen fetched itself (see denied_paths above). A failure blocks the ticket as a setup failure.
3. Start the container. `GET /healthz` is 200 once the DB opens; `GET /readyz` is 200 after
   a successful Telegram poll within the last 120 s and a scheduler tick within the last 180 s
   (the scheduler starts after startup reconciliation and ticks every 60 s).
4. Directive #0 ("work the Ready queue") and the built-in jobs are seeded automatically at first start.

## Stopping coordinators

- Everything: send SIGTERM to the container (or SIGINT). Bullpen stops Telegram polling and the
  scheduler (no new job starts), stops each active coordinator with reason `shutdown`, closes the server and DB, exits 0.
  Run rows stay `running` so the next start reconciles them (claims released, runs marked interrupted).
  Exception: a run waiting about two minutes to take back a claim whose answer was lost ends at once and has no token to
  release, so its ticket can stay In progress with no run (BULLPEN-248); move it back to Ready.
- A run whose delivery had already begun is not released: the next start finishes it. A guarded push is repeated only if
  it never began or main has not moved; otherwise the ticket is blocked. The live check runs again (in the background)
  if it had not finished, and an open pull request is watched again.
- One run: ask Leon on Telegram to stop it (the `stop_coordinator` tool). The coordinator's
  process group gets SIGTERM, then SIGKILL after 10 s; the ticket is blocked with
  `Run stopped: <reason>` and stays there until someone moves it back to Ready. Once the coordinator has ended, a stop
  still halts a run whose push Bullpen makes itself until that push starts, also across a restart (BULLPEN-708);
  otherwise it is refused as too late and nothing changes (BULLPEN-669). A shutdown still stops delivery, which resumes at the next start.
  If Bullpen restarts before the coordinator has ended, the next start still blocks the ticket, as it does for a run the
  self-check was blocking (BULLPEN-670). Commits a container run left are still saved on its `bullpen-saved/` branch.
- A work folder that is kept because its unpushed commits could not be saved loses its installed packages (ignored
  `node_modules`) when the run whose coordinator worked in it ends; everything else stays. Folders kept by earlier
  runs, including ones the startup sweep or a later run's setup finds, are not stripped (BULLPEN-699). A folder that
  cannot be deleted is a warn event.
- Runs are cut off after 2 h wall-clock; the ticket is blocked with "timed out after 2h".
- The self-check (see "Self-healing") may stop a command, restart a run's coordinator once, end a run and return its
  ticket to Ready, or end it blocked with the cause. Every one of those is a `healing` event and one Telegram line.

## Models and effort (BULLPEN-71, BULLPEN-173)

Kevin lifted the no-Sonnet rule on 2026-12-24: each part picks its model by Anthropic's model guide. Opus 5.6 for
complex agentic work, reviews and judging; Sonnet 5.6 for well-scoped coding and writing; Haiku 5.5 for
classification and routing. Each part's setting lives next to its code. Leon's `runtime_settings` tool shows these
rows except the shadow ones.

| Part | Model | Effort | Why |
| --- | --- | --- | --- |
| Leon | Opus 5.6 | medium | Kevin's chat and decisions |
| Coordinators | Opus 5.6, or Sonnet 5.6 | medium | Sonnet for a ticket of complexity 1-3 with a description or acceptance, or one that asks; Haiku at high only when a ticket asks |
| Self-deploy reviewer | Opus 5.6 | medium | reviewer |
| Live check | Opus 5.6 | medium | reviewer of the live site |
| Audit | Opus 5.6 | medium | reads and judges many runs |
| Blog drafts | Sonnet 5.6 | medium | writing |
| Tess (triage) | Haiku 5.5 | medium | a short classification that still moves tickets |
| Shadow candidate / advisor / judge | Haiku 5.5 / Opus 5.6 / Opus 5.6 | high / the SDK's default / medium | the candidate stands in for Leon |
| Leon with `BULLPEN_LEON_ADVISOR=on` (trial, off) | Haiku 5.5 + Opus 5.6 advisor | high / the SDK's default | the same pair as the shadow candidate, run live |

**New models.** Nothing looks for them: Kevin says when to move. A move raises the CLI in the Dockerfile and the Agent SDK
in `package.json` together, to the same CLI version, if the new ID needs them (a Dockerfile change needs Kevin's tap), and
sets the ID in `src/models.ts`. For Opus and Sonnet it also sets the price row in `src/usage/token-cost.ts` and moves the old
ID to `OPUS_PREVIOUS` or `SONNET_PREVIOUS`. Coordinators, Leon and the SDK queries fall back to those when the CLI reports
the model unavailable, and the self-deploy reviewer does too. A run that fell back keeps the model it was chosen with in
`runs.model`; its usage row's `model_usage` names the model that answered.

The usage probe sends no turn, so it names no model. `seven_day_sonnet` in the usage readings is the name of an
Anthropic usage window, not a model choice.

Each coordinator run picks its model once, at its first attempt (`src/coordinator/model.ts`), and passes `--model`
and `--effort` to `claude`:

1. A protected project (Bullpen, Workbench, kegclaude): Opus, whatever the ticket says.
2. Visual work (BULLPEN-307, Kevin: the cheaper tiers' visual work is too poor): Opus, reason `visual`, whatever the
   ticket asks for (an Opus id it names is kept). A ticket is visual when a label is one of `visual`, `ui`, `ux`,
   `design`, `frontend`, `css`, `styling`, `style`, `layout` (any case), or its title, description or acceptance
   names a component, template, stylesheet or image file (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.html`,
   `.hbs`, `.ejs`, `.njk`, `.liquid`, `.mustache`, `.css`, `.scss`, `.sass`, `.less`, `.svg`, `.png`, `.jpg`, `.gif`,
   `.webp`, `.avif`, `.ico`, ...), or a visual thing (button, layout, colour, page, chart, dashboard, dark mode, mobile,
   screen, icon, image and the like). Both lists are in `src/coordinator/model.ts`; the label `user-interface` counts too.
3. The ticket's Workbench `model_selection.implementation_model`, when it names an Opus, Sonnet or Haiku model (the
   alias, or an id listed in `src/models.ts`). Free text, other ids and other families are ignored. Sonnet or Haiku on an unclear ticket (no
   description and no acceptance, or unreadable labels) runs on Opus, reason `unclear`.
4. Otherwise Sonnet for a ticket of complexity 1-3 that has a description or acceptance (reason `well_scoped`), else Opus.

A ticket whose earlier run had to move to Opus starts on Opus (reason `earlier_retry`). On an Opus run every subagent
runs on Opus, whatever model it or its definition asks for (`CLAUDE_CODE_SUBAGENT_MODEL` with
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`), and the `sonnet` alias means Opus (`ANTHROPIC_DEFAULT_SONNET_MODEL`).

Kevin's approval of a ticket (see "Directives and approvals") also records the model the ticket led to then. If its
complexity, labels, `model_selection` or text later lead to a cheaper model than Opus that differs from the recorded
one, the run uses Opus (reason `changed_since_approval`); the approval stays valid. Approvals recorded before
BULLPEN-454 have no model, so such a ticket runs on Opus.

Accepted (BULLPEN-454): these fields are not part of the approval fingerprint, because Bullpen writes complexity and
labels itself (triage, rerouting, healing), which would void Kevin's approvals, and Keg computes the same fingerprint.
Changes to them that do not move the model keep the approval. First-version prototype tickets rest on an approved brief, not on an
approval of the ticket, so this rule does not reach them.

While the `seven_day_sonnet` usage window is warned, rejected or at 80%, a run that would use Sonnet uses Opus (reason
`sonnet_limit`; not for runs on the API credit or OpenRouter). A warned or rejected window still holds back all
dispatch as any weekly window does.

A run on Sonnet or Haiku is told it must not make visual changes. When it edits a visual file anyway (an Edit, MultiEdit,
Write or NotebookEdit tool call on one), Bullpen stops the attempt at once, records a `model_choice` event with reason
`visual_midrun`, `from` and `path`, and reruns the ticket on Opus in the same worktree (the Opus retry below). A
visual change it makes through a shell command is not seen; the prompt asks it to refuse such a change with a
blocked result starting "This needs a visual change", which is retried on Opus too.

A run that did not start on Opus and ends blocked by its own result (or with no valid result) is retried once on
Opus in the same worktree, with the earlier blocker reason in the prompt. A block with `blocker_cause: user_input`,
a usage limit, a stop, a timeout or repeated crashes is not retried.

The run row records `model`, `retry_model` (NULL when not retried) and `cost_usd` (the sum of the attempts' reported
`total_cost_usd`; NULL when none reported one). Events `model_choice` and `model_retry` carry the reason. The audit's
run list includes the three columns. Runs before BULLPEN-173 record Opus as `opus`, later ones as `claude-opus-5-5` (BULLPEN-173 to this release) and `claude-opus-5-6` (from this release on). To compare models:

```sql
SELECT model, COUNT(*) AS runs, SUM(status = 'blocked') AS blocked, COUNT(retry_model) AS retried,
       ROUND(AVG(cost_usd), 2) AS avg_cost, ROUND(SUM(cost_usd), 2) AS total_cost
FROM runs WHERE model IS NOT NULL AND ended_at IS NOT NULL GROUP BY model;
```

## Command limits (BULLPEN-70)

Incident 2026-12-06: one coordinator command (`vitest run --root / ...`) held about 1.7 GB for 57 minutes. The container
sat at 99% of its limit and Bullpen itself was stuck in disk wait. Since then Bullpen limits the commands coordinators start,
so one command cannot starve the container.

- **Mechanism.** The container's cgroup is mounted read-only, so Bullpen cannot give coordinators their own cgroup.
  `RLIMIT_AS` would break Node/V8, which reserves far more address space than it uses. Instead Bullpen itself (root)
  reads `/proc` every 2 s (`src/coordinator/resource-guard.ts`). Every `/proc` access runs in worker threads that read
  synchronously on their own threads (`src/coordinator/proc-worker.ts`). They never run on the event loop or in
  libuv's shared thread pool, so a blocked read cannot stall Bullpen's own file I/O. The poll has its own worker. A
  stopped command's `cmdline` (which takes the target's memory lock, so a hog in reclaim can stall it) and the
  `oom_score_adj` writes use a second one, so their stalls never hold up the poll. The processor-time
  samples of release commands (`src/trace/process-cpu.ts`) use a third one; a sample that fails or times out leaves
  its step `unmeasured` and records no event. Each call has a timeout: 5 s for the poll and the samples, 1 s for the
  others. On a timeout the worker is abandoned once, however many of its calls timed out, and the next call starts a
  fresh worker. While 3 abandoned threads of one kind are still blocked in the kernel, its calls fail at
  once instead of starting more threads. They work again as soon as one of those threads exits, so the guard is never
  switched off for good. Each guard failure is one `error` event (`stage: resource_limit`), and the heartbeat reports it to
  Leon.
  The poll reads only `status` and `stat`, which do not take the process's memory lock.
  Processes are identified by pid plus start time, so a reused pid is never taken for a run's `claude`. A *command* is one child subtree of a run's `claude` process. That covers each Bash
  tool call, background ones included, and the CLI's own helpers such as a search. A process of a coordinator uid
  (coord or coordg) outside every run's tree also counts as a command: an orphan, or one of Bullpen's own short
  coordinator-user commands (git, kill-all), which are not exempt. The `claude` processes themselves are never stopped.
  Each listed one is pinned by run, pid and start time, so a run's next attempt (a new pid) is pinned afresh. A
  coordinator-uid process named `claude` that Bullpen spawned (its direct child) but no run lists yet, or any more, is
  a root too, never a command. This exemption is off if Bullpen itself is PID 1, because Bullpen would then adopt
  every orphan. The image runs tini as PID 1.
- **Time.** Any command older than `BULLPEN_COMMAND_MAX_MINUTES` (default 45) is stopped, whatever its top process
  is: a shell, a process that exec'd in place, or an orphan that outlived its shell. Coordinators are started with
  `--strict-mcp-config` and no `--mcp-config` (`buildClaudeArgs` in `src/coordinator/attempt.ts`). No MCP server from a
  repo's `.mcp.json` or any settings file is started, so `claude` has no long-lived children that the limit would stop
  by mistake.
- **Memory.** All coordinator process trees together (the `claude` processes and orphans included) are summed by
  resident memory. When the total exceeds the cap, the command using the most memory is stopped, but only if it holds
  at least 256 MiB. Only one command is stopped per pass, and a command that is already being stopped no longer counts
  against the others. If the total is over the cap and no command is that big, the `claude` processes themselves fill
  it: too many coordinators at once for the container, or a cap set too low. Stopping small commands over and over
  would not help, so nothing is stopped. Instead one `resource_limit` event with `action` `none` is recorded per
  episode, until the total drops under the cap again. The cap defaults
  to the container limit minus 512 MiB of headroom for Bullpen (`BULLPEN_COORD_MEMORY_MB` overrides it). With the
  container at 2 GiB that is 1.5 GiB. Resident memory is summed per process, so pages shared between processes
  (libraries, forked workers) are counted more than once. That errs towards stopping early, and the measurement below
  uses the same sum. Each concurrent coordinator takes about 250 MB, and Bullpen's own `npm test` peaks
  at about 1.45 GiB for its whole tree (measured 2026-12-31, this guard's own real-process tests included). One coordinator
  running Bullpen's suite therefore needs a 3 GiB container; the 1.5 GiB cap of a 2 GiB one is too small. Run more at
  once only with a bigger container (it was 6 GiB on 2026-12-07, a cap of 5.5 GiB).
- **`npm test` in a 3 GiB agent container (BULLPEN-831, BULLPEN-836).** Measured 2026-12-31 in a container with a 3 GiB
  limit, on Node 24, as the highest summed resident memory of the step's process tree. The first three rows are the
  highest of three runs, the last is one run. Every run passed and the container recorded no out-of-memory event.

  | Step | Peak | What keeps it there |
  |---|---|---|
  | `npm run lint` | 1350 MiB | six ESLint batches one after another, each with a 1024 MiB heap (`scripts/lint-batches.mjs`) |
  | `npm run knip` | 370 MiB | no limit set; it also passes with a 256 MiB heap |
  | `node scripts/compile.mjs` | 1323 MiB | a 1536 MiB heap for each type check (`scripts/compile.mjs`) and `skipLibCheck` in `tsconfig.json` |
  | the whole `npm test` | 1462 MiB | the steps run one after another, with at most four test files at once |

  A lint batch or type check that outgrows its heap fails `npm test` on every machine, not only in the small container.
- **Heavy commands take turns.** Every run still starts; test, build, lint and install commands wait until there is
  memory for them. A `PreToolUse` hook on `Bash` (`command-gate-hook.js`, given to local Claude coordinators through
  `--settings`) asks Bullpen over loopback, with a per-run token, before the command starts, so the wait counts neither
  against the Bash timeout nor `BULLPEN_COMMAND_MAX_MINUTES`; it does count against the run's own time limit. A command
  goes at once when no heavy one is going, its own run's included, unless memory is short and would be enough once a release's
  tests or another run's unqueued commands end: then it waits for them (BULLPEN-690). An unqueued command that has run for
  10 minutes counts as long-lived, such as a dev server, and is not waited for (BULLPEN-861). With a heavy one going it needs room under the cap for the 90th-percentile peak of
  the last 20 heavy commands (`command_memory` events, with `waitedMs`), counting what the running ones may still grow;
  until one is recorded, only one run at a time has heavy commands going. A slot ends when the command's processes are gone (or 30 s
  after the grant if none holding 128 MiB appeared), so a crash frees it. No command waits longer than
  `BULLPEN_COMMAND_MAX_MINUTES`, then it runs anyway. Eight runs that each start a 7-minute suite need about 21 minutes of
  waiting for the last one; the earlier limit, a third of that setting (15 minutes), let it start into full memory. If Bullpen does not answer, the command runs. Container runs,
  ChatGPT coordinators and `BULLPEN_RUNTIME_SETTINGS=off` are not gated. Commands are recognised by the program at each
  command position in the first 8 KiB, including inside `sh -c "..."`, and by the name of a script run with node, python or a
  shell (`build`, `test`, `compile`, `shot` and the like); other quoted text and heredoc bodies are not read. A run holds at most 4 slots and queues
  at most 4 more; anything past that runs untracked.
- **Starts are not spaced out (BULLPEN-690).** A new run takes about 250 MiB until its first heavy command, and that command
  waits its turn whenever the run started. Spacing starts would leave slots empty and would not help later, when runs that
  started apart reach their tests together. The test "heavy commands queue instead of being stopped for memory" starts eight
  runs in the same second with no memory stop. The self-check can still hold new runs when container memory stays high.
- **Stopping.** First a line `[bullpen] Bullpen stopped this command (SIGTERM, then SIGKILL): <why>. <advice>` (for memory: the
  cap is shared, run it again so it waits for room) is appended to the command's stderr through `/proc/<pid>/fd/2`, falling back to fd 1. The line is
  written as the command's own user, never as root, so Bullpen never opens a path a coordinator chose. Claude Code
  sends command output to a file, so the coordinator sees the line in the tool result, along with exit status 143 or
  137. Then every process of the subtree gets SIGTERM, and whatever is still alive after 10 s gets SIGKILL (in the
  incident, the process survived SIGTERM). Every signal goes only to processes re-listed just before it with
  the same pid and start time, so a reused pid is never killed. The helper that writes the line runs under
  `timeout -s KILL 2`, so a stderr nobody reads (a FIFO) cannot leave it blocked. Processes of a command being stopped, including ones still
  listed after SIGKILL (stuck in disk wait until the kernel lets them die) and children reparented when their parent died
  first, are not stopped or recorded again, and their memory is not counted against the others. The
  coordinator itself keeps running and can try a narrower command.
- **Limits event.** At the first pass, and whenever they change, the limits in force are recorded as a `resource_limit`
  event with `action` `limits`: `capMiB`, `limitMin` and `memorySource`. The source is `cgroup` (the container's
  `memory.max`), `explicit` (`BULLPEN_COORD_MEMORY_MB`) or `host`. `host` means `memory.max` was missing, unlimited or
  not below the host's memory, which makes the cap loose. Check this event after a deploy.
- **Events.** Each stop is a `resource_limit` event (actor: the run's coordinator, or `bullpen` for an orphan). Its
  payload holds `runId`, `orphan`, `reason` (`memory`/`time`), `action` `sigterm`, `pid`, `command` (the first 300
  characters, redacted), `commandRssMiB`, `totalRssMiB`, `capMiB`, `ageMin`, `limitMin` and `notified` (whether the
  line was written). A second event with `action` `sigkill` follows when SIGKILL was needed. The heartbeat reports each
  stop, and each over-cap episode with nothing to stop (`action` `none`), to Leon once, as the `resource_limit` change
  (fenced as coordinator text). The weekly self-audit reads it from
  `audit_events`. A failed pass is an `error` event with `stage: resource_limit`, once per distinct message until a pass succeeds.
- **OOM killer.** Memory can spike between two passes. As a backstop, at its first pass the guard gives each command's
  top process `oom_score_adj` 1000 (written only after re-checking the start time), which everything it starts later inherits, and each `claude` 500. If the kernel runs
  out of memory it then kills a coordinator command first, then a coordinator, and Bullpen (0) last. A command started
  less than one pass (2 s) ago has not been adjusted yet.
- `claude` is spawned directly with the coordinator uid/gid (`claudeSpawnOptions` in `src/coordinator/attempt.ts`, no
  sudo or other forking wrapper), so the run's child pid is the `claude` process itself.
- A process of a uid with no coordinator user (for example root through a setuid binary) is stopped without the
  `[bullpen]` line (`notified: false`): the line is never written as root. Without isolation (local dev) the line is
  written as Bullpen's own user, unless that user is root.
- The coordinator prompt says: run tests from the worktree; never point a test runner, watcher or search at `/`.

## Self-healing (BULLPEN-73)

Kevin asked on 2026-12-06 for Bullpen to save itself from cases like that day's stuck-memory incident (one test process
held the container at 99% memory for nearly an hour until a person killed it). The self-check fills the gap between the
hard limits (2 h per run, BULLPEN-70's 45 min per command and memory cap, startup reconcile): it notices trouble and acts.

- **Mechanism.** `src/healing/healer.ts`, wired in `src/app.ts` (`src/healing/build.ts` holds the thresholds). Every
  minute, in code with no model calls, each condition's detector runs. A condition has an ordered list of fixes and
  each fix is one attempt, so the list is the attempt limit. A finding must be seen on enough checks in a row before
  the first fix; after a fix the next one waits out a cooldown (a fix that found nothing to do does not wait). When the
  trouble is still there after the last fix, healing gives up: one `gave_up` event, one alert to Kevin, and nothing is
  tried again until the condition clears (then a `recovered` event). A detector or fix that hangs is abandoned after
  30 s, so one condition cannot stall the others. Healing cannot loop: attempts are limited per episode; across episodes,
  a run is restarted at most once, and the memory retry (24 h) and the process exit (1 h) are limited through the
  events table, which survives a restart.
- **What it may touch.** Only processes of the coordinator users (through the resource guard: pid + start time,
  SIGTERM then SIGKILL, the `[bullpen]` line in the command's stderr; never a `claude` process, never Bullpen) and files
  Bullpen created (run work dirs under `repos/` and `guarded-repos/` named `<project>--<ticket>`, transcripts). Never a
  project clone. It never dispatches, never moves a ticket to Ready on its own (only a run it ended goes back, through
  the claim release), and never bypasses Keg, approvals, holds, usage limits or protected-project rules.
- **Unpushed work.** Before the work dir of any run that did not end `done` is removed (healing ends, stops, timeouts,
  blocks, startup reconcile, leftover cleanup), every commit no remote-tracking ref contains is kept: those of the
  worktree's own HEAD (whatever branch or detached HEAD the coordinator left it on) with a snapshot commit of its
  uncommitted changes on top, and those of `bullpen/<ticket>` when the worktree is not on it. They go to branch
  `bullpen-saved/<ticket>-<run id>` (a second tip to `...-2`) in the project's clone (`warn` event, stage
  `unpushed_saved`, naming the `branches`; leftover cleanup uses `leftover-<uuid>` as the run id). A saved branch is
  never overwritten: a name clash takes the next `-2`, `-3`... suffix.
  The snapshot covers tracked changes (staged or not) and untracked files (`.gitignore` respected), made through a
  temporary index so the worktree is untouched. It is bounded: at most 500 files, 2 MiB per file and 10 MiB in total,
  and no present file whose name looks like a credential (`.env*`, `*.pem`, `*.key`, `id_rsa`, `.netrc`, `.npmrc`,
  `credentials*`, `secret(s)*`, `token*`, `*.token`), except that a source-code file already committed, such as
  `src/secrets.ts`, is saved like any other (BULLPEN-485). Otherwise, or if anything cannot be counted or saved, the work
  dir is kept (`error` event, stage `unpushed_save`).
  A work dir still there is handled at the next run of its ticket, with healing on or off: the save is tried again
  and the dir removed only if it succeeds (the run then goes on normally). When the save is refused because of what
  the uncommitted files are (a secret-looking name, or over the limits above), the dir is moved to
  `<project>--<ticket>.kept-<run id>` beside it, its unpushed commits go to `bullpen-saved/<ticket>-<run id>`, one `warn`
  event (stage `work_dir_set_aside`) names both and the commit it was on (`head`), and the run goes on (BULLPEN-744).
  Bullpen never removes that folder or mentions it again. Its `.git` link is removed, so compare it with
  `git --git-dir=/data/repos/<project>/.git --work-tree=<folder>/<project> diff <head>`, and delete it once recovered.
  When git itself fails, the run fails setup before touching it and the ticket is blocked in Workbench naming the dir ("save or remove it, then move the ticket back to
  Ready"), so no new run reuses it or resets its branch. With healing on, the leftovers check also alerts Kevin. While the self-check is removing a
  leftover work dir, a dispatch of its ticket is refused (`repo_busy`). The save's git runs as the coordinator (or guarded) user,
  never as root. A restart keeps the worktree as it is.
  A run with its own user (BULLPEN-717) saves a bundle instead: see "One user per run" under "Coordinator isolation".
  To recover saved work: `git -C /data/repos/<project> log bullpen-saved/<ticket>-<run>` (`/data/guarded-repos/<project>`
  for a `denied_paths` project), then push or cherry-pick it. Saved branches are not pruned automatically: delete one
  with `git branch -D` once it is recovered.
- **Dispatch hold.** While memory, disk or an unreachable service holds dispatch, every dispatch (Kevin's, Leon's and
  the heartbeat's) is refused with reason `healing_hold` (a `refused` event naming the condition; repeats are
  counted, not logged, as "Usage pacer" says). The hold lifts by
  itself when the condition clears. A memory or disk reading that fails is not a clear: the hold stays and an `error`
  event says "could not check memory" or "could not check disk" (BULLPEN-737). A `memory.stat` that cannot be read or has
  no usable `inactive_file` is such a failed reading too, so it never counts as high memory (BULLPEN-852).

| Condition (`BULLPEN_HEALING_DISABLE` name) | Detected when | Fixes, in order (attempt limit) | Then |
|---|---|---|---|
| Container memory high (`memory`) | cgroup `memory.current` minus `inactive_file` at 90% or more of `memory.max`, on 3 checks in a row (3 min); recovered only below 80%. Never without a container limit | 1. stop the coordinator-owned command using the most memory (if it holds at least 128 MiB); 2 min later, still high: 2. stop the run that owned it (else the run using the most memory) and return its ticket to Ready, or block it with the cause if memory already returned it within 24 h; dispatch held until memory recovers | gave up: alert Kevin, dispatch stays held until memory recovers |
| Run with no output and no progress (`stalled_run`) | No coordinator stream line for 45 min AND its commands used less than 1 s of CPU over the same 45 min (the self-check's own samples, so it needs a full 45-minute window after a start or restart). A long test run uses CPU; a self-deploy (tests, then at most 15 min of reviewer and 15 min of Keg wait, both nearly silent) fits inside the window with its tests' CPU at the start. BULLPEN-70 still stops any single command at 45 min | 1. stop the run's current commands; 5 min later, still stalled: 2. restart the coordinator once in the same worktree (a fresh attempt, not one of the 2 attempts, with a prompt note saying why); a run that stalls again after its restart is ended and its ticket blocked with the cause | gave up: alert Kevin |
| Leftover processes or work dirs (`leftovers`) | Coordinator-uid processes 10 min or older outside every run tree (only while no run is active: coordinators share a uid), or run work dirs no active, running or awaiting-deploy run uses; seen on 2 checks in a row | 1. stop those processes and remove those work dirs (unpushed commits saved first) | still there 10 min later (or nothing could be removed): alert Kevin |
| Data disk nearly full (`disk`) | The data volume (`statfs` of `BULLPEN_DATA_DIR`) 90% or more used; room again only below 85% | 1. prune transcripts under their retention rules (30 days, 500 MiB in total) and remove leftover work dirs | still 90% 10 min later: hold dispatch and alert Kevin; the hold lifts when there is room |
| Workbench, Keg or GitHub unreachable (`unreachable`) | 2 failed probes in a row (a GET of `WORKBENCH_URL`, `KEG_URL`, `https://github.com/` with no credentials; any status below 500 is up, 10 s timeout). While down, probes back off: 1, 2, 4, 8, then every 10 min | 1. hold dispatch and keep retrying | still down 10 min later: alert Kevin once; once more when it recovers. Services that went down within 5 min of each other share one alert, and one recovery message once all of them are back (BULLPEN-268) |
| Telegram polling or scheduler loop stalled (`loop_stalled`) | No good Telegram poll, or no scheduler tick, for 5 min (`/readyz` already fails after 2 and 3 min). A Telegram API outage looks the same: a restart cannot fix it, and the exit is limited to once an hour. Polling itself retries a failed `getUpdates` after 5 s, doubling up to 1 min (BULLPEN-215); messages sent meanwhile wait at Telegram and are handled once it answers again, and the alert names the last failure (e.g. `getUpdates failed: TypeError`) | 1. restart that loop (the old loop is aborted and the new one starts only once it has ended, so two never overlap; one that ignores the abort stays stalled); 3 min later, still stalled: 2. only with `BULLPEN_HEALING_EXIT_ON_STALL=1` and no such exit in the last hour: shut down cleanly and exit with code 75 so the container restarts | gave up: alert Kevin |
| Same ticket keeps failing the same way (`repeat_failure`) | The ticket's last 3 ended runs within 7 days (and since this process started, and since the self-check last blocked it) all failed (blocked, setup failure, timeout, requeued, healing block) with the same failure (outcome plus reason with numbers, hashes and ids blurred) and no run of it is active | 1. mark the ticket blocked in Workbench with cause `resource` and the repeated failure, so nothing retries it; a closed or already blocked ticket is left alone (its blocker is kept) | could not write Workbench: alert Kevin |

- **Events.** Every detection and fix is a `healing` event: payload `condition`, `key`, `summary`, `action`
  (`detected`, `fix`, `gave_up`, `recovered`), and for a fix `fix`, `attempt`, `maxAttempts`, `ok`, `detail`, `hold`
  and `retried` (the ticket got its one retry). A failed detector or notice is an `error` event (stage `healing_detect`
  or `healing_notify`), once per distinct message. Run ends: `requeued` (row status `released`, claim released to
  Ready) and `healing_blocked` (row status `blocked`, ticket blocked with cause `resource` and "Bullpen's self-check
  stopped retrying: ..."). A restart is a `warn` event with stage `healing_restart`.
- **Telegram.** One short line (`Self-check (<condition>): <project> <ticket>: <what it did>`) for a fix that stopped,
  restarted or ended a run, and an alert (`Self-check gave up on <condition> ...`) only when healing gave up; for an
  unreachable service, once more on recovery. They are `exception` notices: deduped by ref for 24 h and inside the
  daily alert cap.
- **Turning it off.** `BULLPEN_HEALING=off` and redeploy: nothing is checked, nothing held. One condition:
  `BULLPEN_HEALING_DISABLE=stalled_run` (comma-separated). A hold in force lifts at once when Bullpen restarts with
  healing off. BULLPEN-70's command limits are separate and stay on.
- **Limits.** Bullpen cannot rescue itself when the whole container is starved (its own event loop or disk is stuck);
  an outside watcher is tracked as a separate jonas-config ticket. The restart policy for `BULLPEN_HEALING_EXIT_ON_STALL`
  is not visible from inside the container (`keg.json` does not set one), so that fix is off by default.

## Deploy-time isolation checks

On the host first: `sysctl fs.protected_hardlinks fs.protected_symlinks` must print `1` for both.

Then run inside the container after deploying the isolated image (`docker exec -u 1001 bullpen ...`
via Keg's exec/log tooling or the runbook route). Each of these must **fail** as coord:

- `cat /proc/1/environ`, and `cat /proc/<node pid>/environ` (find it with `ps -o pid,uid,cmd -e`)
- `cat /data/bullpen.db` and `sqlite3 /data/bullpen.db "INSERT INTO directives ..."` (or `node -e` with `node:sqlite`)
- `cat "$BAO_SECRET_ID_FILE"` (path from the container config)
- `ls /data/claude-leon`, `ls /data/run`

And these must **work** during a real run:

- `ps -o uid,gid,cmd -e` shows `claude` (and its git/npm children) under a slot uid (1101-1116) with gid 1001, node under 0
- `id` from the coordinator shows uid/gid 1001 with no root supplementary groups
- the coordinator commits and pushes to `main`, runs the test command, deploys through Keg, and writes its result file
- `ls -l /data/run/<run-id>/` shows `keg-token` owned 1001 mode 0600 during the run, gone afterwards
- `stat -c '%U %a' /data /data/bullpen.db /data/claude-leon /data/claude-leon/tmp /data/run /data/repos` matches the table above
- during a run, `/data/run/<run-id>/home/.claude` exists, owned by coord (Claude Code created it)
- after the run ends: `ps -o pid,uid,cmd -e | awk '$2 == 1001'` prints nothing (no uid-1001 process survives), and `/data/run/<run-id>` is gone
- as coord, `ls -la /tmp`: no world-readable root-owned files from Leon's Claude Code process
- the event log has no `error` event with `stage: data_layout`
- the event log has no `isolation_disabled` event since the deploy
- `stat -c '%U %a' /data/memory /data/memory/leon /data/memory/projects /data/memory/projects/* /data/memory/shared`
  prints `root 711`, `root 700`, `root 711`, then `coord 700` for each project area and the shared area
- as coord: `ls /data/memory/leon` and `ls /data/memory/projects` **fail**; `touch "$BULLPEN_MEMORY_SHARED/check.md"`
  and `touch /data/memory/projects/<project>/check.md` work (remove the files afterwards)
- after a run that left a subdirectory in `memory/shared`, it is gone and the event log has a `memory_pruned` event

## Prototype coordinators

Prototype runs read the web and start by themselves, so they run as their own user (`coordp`, uid and gid 1003,
set in the image as `BULLPEN_PROTOTYPE_COORD_UID/GID`): own clones and tool cache (`${data}/proto-repos`), own
memory areas (`memory/proto-projects`, `memory/proto-shared`), and, like a denied_paths run, no other run beside
them, with every coordinator user's processes killed before and after. Without the two variables every prototype
run is refused.

## Factory phase (BULLPEN-130)

`FACTORY_PHASE` is the one setting for how often the self-audit runs. Set it in the Keg catalog env; unset means `mature`.

- `early`: `self-audit` runs daily at 03:00 (BULLPEN_TZ) over the last 24 hours with twice the weekly run's cost cap, and `self-audit-weekly` (Saturday 01:00, with the Sunday and Monday retries) rolls up the last 7 days. A denied daily audit gives up; tomorrow's is the next one.
- `mature` (default): `self-audit` is the single weekly audit (Saturday 01:00); the `self-audit-weekly` row is removed.

Bullpen rewrites those two job rows from this setting on every start, so changing it is one env change and a redeploy. Each audit event records its cadence and token use, and the morning brief shows a "Learned / changed" line.

Coordinators may add a `retro` object to their result (`slowed_by`, `wrong_or_missing`, `repeated_correction`). Bullpen stores it as a `retro` event (no model call) for the audit, and files one `needs_spec` check ticket in the ticket's own project when the same gap is reported twice within 7 days.

A run that ends without a usable result has no retro, so Bullpen writes its own diagnostic (BULLPEN-263): a crash, a timeout, a malformed or missing result file, a setup failure or a self-check stop. It is one `run_diagnostic` event and `run_diagnostics` row per run id (the BULLPEN-222 agent-run key), written during cleanup however often finalization repeats, holding the stage (setup or coordinator attempt, and the last commit, push, test or deploy seen), the last tool call (first line only, values of `NAME=` and token flags dropped, redacted), the reason, elapsed seconds, the reported cost and the unpushed work kept. A fact Bullpen could not read is stored as `{"known": false, "why": ...}`, never as zero or none. A coordinator's own blocked result records none. When the same cause (kind plus the reason with ids and numbers taken out) recurs in 3 runs within 7 days, Bullpen files one `needs_spec` check ticket naming every run, and not again for that cause in the window.

## Shadow mode (BULLPEN-129)

An experiment: a candidate model (Haiku with the SDK's advisor tool set to Opus) answers a copy of each live Leon chat turn, and the two outputs are compared afterwards. Opus stays Leon's live model and Kevin only ever sees the live reply.

| Variable | Meaning |
| --- | --- |
| `BULLPEN_SHADOW` | Comma-separated functions to shadow. Only `leon_chat` exists. Unset or empty: shadow mode is off and no `shadow-judge` job exists. An unknown name refuses to start. |
| `BULLPEN_SHADOW_DAILY_TOKENS` | Input plus output tokens the shadow runs may use per UTC day (default 300000). Past it, turns are not shadowed until the next day. |
| `BULLPEN_LEON_ADVISOR` | Exactly `on`: Leon's live turns run on Haiku 5.5 with the Opus 5.6 advisor (the shadow candidate's setup) instead of Opus. Off by default; switch it on only with Kevin's go. Refused together with `BULLPEN_SHADOW=leon_chat`. |

- The shadow run starts after the live reply is ready, one at a time, and asks the usage guard at the lowest priority first. A failure is stored as a failed row and dropped.
- Its tools are stubs: a call the live turn also made with the same input gets the live result, anything else gets "not executed". No live handler is reachable, so Telegram, Workbench writes, Keg and dispatch cannot happen from a shadow run.
- Turns, both tool-call lists, tokens, latency, each side's list-price cost (the SDK's `total_cost_usd`) and the candidate's advisor calls, tokens and cost (the advisor model's `modelUsage` row) are stored in `shadow_turns` for 30 days.
- The advisor is the API's native advisor tool (`advisor_20260301`), switched on through the SDK setting `advisorModel`; Haiku 5.5 decides when to consult Opus 5.6. Opus 5.6's advice is encrypted, so it is never stored. Every turn that consulted it (shadow or the live trial) writes one `advisor` event: each call's reason (the executor's text just before it, clipped) and step latency (time since the previous SDK message, an upper bound), and the turn's advisor tokens, advisor cost and whole-turn cost.
- The eval report is Leon's `report_details` tool with kind `shadow`: the last 30 days' judge verdicts, how often the actions differed, mean cost per turn (live, candidate, advisor share), p50 and p90 latency of each side, and the advisor call rate. The recommendation is in `docs/haiku-advisor-trial.md`.
- The nightly `shadow-judge` job (04:00) has Opus compare each reply pair blind (A/B order fixed per turn, never labelled live or candidate) and store same, better or worse, whether the actions differed, and a reason. The morning brief's "Learned / changed" line summarises the last day.
- Leon is the only function wired so far; triage, audit, blog and botkit bots are not shadowed yet (botkit lives in another repository).

## Act, then tell (BULLPEN-127)

**On by default since BULLPEN-163 (`BULLPEN_ACT_THEN_TELL`, exactly `off` disables).** It matches Kevin's standing "act, then tell" preference; the security core and the other ask-first labels are still asked. While off, Leon's system prompt is the unchanged base prompt, `act_and_tell` is not one of his tools, `ask_kevin` is never refused for a reviewer deadlock, and the coordinator prompt has no deadlock note.

To turn it off, add `"BULLPEN_ACT_THEN_TELL": "off"` to bullpen's `env` in `services/keg-config/catalog.json` (jonas-config, next to `BULLPEN_SELF_TRUSTED_CREATORS`) and let Keg apply the config.

With it on:

- **Act, then tell.** `act_and_tell` does a reversible step Leon recommends and sends one line (kind `command_reply`, a plain message) with an Undo button that works for 24 hours, once (`src/act-undo.ts`; the button is `undo:<event id>`, handled in code in `onButton`). Only a hold exists (Undo lifts only the hold its own step placed, BULLPEN-800; never one set later), and only in a turn Kevin started and not from a voice message, the same gates as `hold_ticket`. Muting push alerts is not offered: it suppresses security detection, so it stays Kevin's `/mute-pushes`. It refuses, and Leon asks as before, for a ticket labelled `security`, `security-core`, `design-choice`, `decision`, `human`, `human-only` or `human-step`, and for a ticket that is already on hold. The persona still lists what Leon asks first: anything irreversible or destructive, the security core, money or anything public, and a choice only Kevin can make. Closing, retrying, filing follow-ups, starting work, choosing between equivalent options and splitting a release use Leon's existing tools and are announced in one line; they have no Undo button yet. When Kevin asks what Bullpen did, Leon's `recent_steps` sends the steps of the last 24 hours (at most 10) in one message, with an `Undo <number>` button for each one not undone yet; tapping one of these leaves the other buttons on the message.
- **Reviewer deadlock.** After 2 `blocked` rounds on the same reviewer finding for one ticket (same normalised first line, reason names the reviewer), `ask_kevin` for that ticket is refused and the coordinator prompt gets a note to split the change or narrow the scope (`src/coordinator/reviewer-deadlock.ts`). The check ticket is the existing recurring-blocker loop (BULLPEN-115, `fileCheckTicketIfRecurring`), not a new filer; blocks with cause `user_input`, `release` or `dependency` (waiting on the release job or other work) never count towards it. A finding that mentions the security core (approvals, auth, secrets, vault, tokens, release gate, instruction files) is still asked.
- **Digest batching (not built).** Remaining questions are not yet batched into one digest every few hours; P2/P3 ticket questions already wait for the morning brief.

**Measuring it.** Count Leon's questions per day from the events table, for the 7 days before and the 7 days after the day the flag was turned on (note that date): `SELECT date(ts, 'localtime') AS day, COUNT(*) FROM events WHERE kind = 'ask' AND actor = 'leon' GROUP BY day ORDER BY day;`. Steps taken without a question are the `warn` events with `stage = 'act_and_tell'`; Undo taps are `stage = 'act_and_tell_undone'`.

## Trusted-creator starts (BULLPEN-126)

Keg decides every start approval. Since INFRA-123 (live) Keg approves a protected project's ticket by rule, with no tap, when Workbench shows an authenticated creator `human` or `claude-mac` and no label that keeps it with a human, and records it with `decided_by=auto` and the rule. Bullpen already reads that approval like a tap (`ticketStarts.status`), except in `bullpen` and `bench` (see "Ordinary Bullpen and Workbench tickets"), so the start itself needed no change. What this flag changes is Bullpen's queue and voice.

**Outside Workbench, off by default (`BULLPEN_TRUSTED_STARTS`, exactly `on` enables).** It stays off after BULLPEN-163 turned the other new flags on: it starts trusted-creator tickets without Kevin's tap, loosening an approval gate, so only Kevin turns it on. Off: the heartbeat asks about one start at a time per project, and Leon's prompt is the unchanged base prompt. To turn it on, add `"BULLPEN_TRUSTED_STARTS": "on"` to bullpen's `env` in `services/keg-config/catalog.json` (jonas-config) and let Keg apply the config; remove the line to turn it off.

On:

- A ticket that matches Keg's rule (`src/trusted-start.ts`, kept equal to `auto_approval_rule`) is asked for even while another ticket of the project waits for Kevin's tap, unless an approved start is due to run. If Keg would not auto-approve it, Keg answers 409 `start_pending` and nothing changes. A ticket created by Leon, a coordinator or triage, with a human-held label, or not authenticated, is never asked for out of turn.
- Leon's prompt gains a short section: he no longer announces such a start as needing Kevin.

**Factory 2 allowlist (BULLPEN-91, BULLPEN-117).** The narrow allowlist (`src/factory/allowlist.ts`, `src/factory/switch.ts`, `/factory`) is superseded by this policy but left in place: it is off and unwired, and deleting it would delete tests. Kevin cancels those two tickets; remove the code in a later ticket once this flag has proved out.

### Ticket priority for Leon (BULLPEN-150)

`BULLPEN_TICKET_PRIORITY` (on by default since BULLPEN-163; exactly `off` disables) lets Leon's `create_ticket` and `update_ticket` take an optional `priority` (0-3). Off: a given priority is refused and nothing else changes. P0 is accepted only when Kevin's own typed message (no tap, no voice, no negation) asks for P0, and, to change an existing ticket, names it; anything else is refused, so untrusted text cannot escalate a ticket. Turn it off in bullpen's `env` in `services/keg-config/catalog.json` (jonas-config).

### Five-hour usage target (BULLPEN-146)

Outside sprint mode the five-hour window has a per-band ceiling (daytime 50%, morning 70%, overnight 90%); past it, starts are refused with `daytime_reserve`. Sprint mode (BULLPEN-81) lifts these ceilings to 98% and ignores a five-hour usage warning, as well as lifting the weekly pace. `BULLPEN_USAGE_TARGET=on` (exactly `on`) gives Leon `set_usage_target`, which takes no input: it reads the percent and the end time from Kevin's own typed message this turn (not a button tap, not voice, no negation), which must say "usage target", a percent and "until HH:MM" local time and be worded as the instruction itself (a remark that only mentions a target gets a confirm button, BULLPEN-803), for example "set a usage target of 90% until 17:00". The target (50-98%) replaces the band ceiling until that time, then normal pacing returns on its own. The hard ceiling (98%), pauses and the stale-usage rule still apply, so 99% is capped at 98%. `usage_status` shows `fiveHourTarget`. Off by default; turn on in bullpen's `env` in jonas-config's `catalog.json`.

### Setup timing (BULLPEN-94)

`BULLPEN_SETUP_TIMING` (on by default since BULLPEN-163; exactly `off` disables) makes each run log a `setup_timing` event: `prepareMs` (Bullpen's own workspace setup: secrets, fetch, worktree, run dir) and `sinceDispatchMs` (dispatch to coordinator start). Compare per project with `SELECT project, avg(json_extract(payload,'$.prepareMs')) FROM events WHERE kind='setup_timing' GROUP BY project`. The event also carries `depsMs` and `deps`, how the run's `node_modules` was readied (below): compare a project's cold install with its copy by `SELECT project, json_extract(payload,'$.deps') AS deps, count(*), avg(json_extract(payload,'$.depsMs')) FROM events WHERE kind='setup_timing' GROUP BY 1, 2`.

### Ready-made dependencies (BULLPEN-94, Factory 7)

`BULLPEN_DEP_CACHE` (on by default; exactly `off` disables) with `BULLPEN_DEPS_UID/GID` set (the image sets 1005, user `coorddeps`) gives each plain coord run whose worktree has a root `package-lock.json` and no `node_modules` a ready `node_modules` before the coordinator starts, and its prompt says so. Measured 2026-12-16 with the real module and npm (three runs each, `npm ls --all` clean after each): bullpen's lockfile (305 packages, 966 MB) went from a cold `npm ci` of 19.7-32.7 s to 1.3-1.7 s for a copy plus `npm rebuild`; the prototype template's (4 packages) from 0.85 s to 0.015 s. Building a snapshot costs about one cold install, once per lockfile.

Before/after evidence (Kevin accepted two measured projects, 2026-12-18): `npm run build && node scripts/bench-dep-cache.mjs <dir> [runs]` times a cold `npm ci` with a fresh HOME against the real module (one build, then hits), and fails unless `npm ls --all` passes after each. Re-run 2026-12-18, same host:

| Project | Before: cold `npm ci` | After: first run (`built`) | After: later runs (`hit`) |
|---|---|---|---|
| bullpen (194 top-level, 4 runs) | 24.0, 32.2, 32.7, 35.5 s | 38.0, 40.5 s | 1.43, 1.46, 1.52, 1.69 s |
| prototype template stand-in (TypeScript + Node types, 3 packages; the template repo is private to coordinators) | 0.88-1.00 s | 0.90-1.03 s | 0.01-0.02 s |

Live prototype runs keep their own install (prototype runs never use the snapshots): there the saving is under a second, not worth sharing a cache across prototype users. The live, per-project number is the `setup_timing` query above (`deps: built` against `deps: hit`).

- One snapshot per project and lockfile under `${data}/dep-cache/<project>/<sha256>/node_modules`, built on the first run that needs it (`deps: built`), then copied (`deps: hit`).
- Built by `coorddeps` with `npm ci --ignore-scripts` from a copy of the lockfile, so no package code runs; only lockfiles whose every package comes from `registry.npmjs.org` with a sha512 integrity are used (`deps: refused` otherwise, e.g. git or file dependencies, workspaces, private registries), so a snapshot holds exactly what its lockfile pins. Then chowned to root and made read-only to everyone else before it moves into place.
- No run can write to a snapshot or a build dir, and no download cache is shared: each build has its own, removed with it. Each run gets its own full copy (no hard links or symlinks) and runs install scripts only in that copy (`npm rebuild`), as `npm ci` would have.
- Guarded and prototype runs never use it. A failed build, copy or rebuild (`deps: failed`; `depsReason` holds npm's first error lines) removes the run's copy and the coordinator installs as before.
- Refused (the run installs on its own, with no "dependencies ready" note) when the project's own package.json has install scripts (`npm rebuild` would not run them), or when the run waited 2 minutes behind other runs' cache work (BULLPEN-236, release reviewer findings).
- Disk (Jonas's Docker space, INFRA-78): the two most recently used snapshots per project are kept (bullpen's is about 1 GB) and nothing else. To reclaim space, delete `${data}/dep-cache`; it is rebuilt on demand.

## GitHub credential probe (BULLPEN-153)

`/readyz` and `/readyz?deep=1` carry `github_credential`: `ok` (the last probe was accepted), `rejected` (the credential pause is on) or `unknown`
(not probed yet, probe off, or GitHub could not be reached). It never changes the readiness verdict.

On by default since BULLPEN-163: set `BULLPEN_CREDENTIAL_PROBE=off` (exactly `off`) in bullpen's `env` in jonas-config's `catalog.json` to turn it off. On, Bullpen sends one
`GET https://api.github.com/user` per distinct GitHub credential (`github-token`, each project's `github_token_secret`, and `github-keg-cli-token`
when it exists) at boot and every 30 minutes. A 401 sets the same credential pause as a rejected run and tells Leon once per 6 hours
(naming the vault secret, never its value); an accepted probe lifts the pause. Other statuses and network errors change nothing.

The pause is per secret (BULLPEN-162). A rejection met at setup names the secret that fetch used: the project clone its
project's token (a prototype: its Keg-minted repo token), the Keg CLI clone `github-keg-cli-token` (or the project's token while that is not stored). The
`github_auth` warn and error events carry it in `secret` (`kv/projects/bullpen/<name>`), Leon's notice is sent once per 6
hours per secret, and auto-starts wait only for projects whose runs use a rejected secret.

BULLPEN-151: every start waits during the pause, not only auto-starts: Leon's and Kevin's dispatches (override_usage
included) are refused as `github_auth_paused` (a `refused` event whose `detail` names the secret) instead of claiming,
failing setup in seconds and going back to Ready as `requeued`. Kevin's own start first re-probes every credential
(probe on), so a token he just replaced does not keep it waiting. These instant requeues were what BULLPEN-151 saw on
2026-12-10: the pause (BULLPEN-133) held only the heartbeat, and requeues recorded no reason before BULLPEN-152.

### Easier usage overrides (BULLPEN-149)

`BULLPEN_USAGE_OVERRIDE` (on by default since BULLPEN-163; exactly `off` disables, set in bullpen's `env` in jonas-config's `catalog.json`) adds three ways for Kevin to override the daytime usage limit without typing ticket codes. Every one comes from Kevin's own action, decided in code from the turn or the Telegram callback, never from tool input:

- **Button.** Leon's `offer_usage_override` takes ticket ids, builds the message from their Workbench titles and sends it with "Start despite limit" and "Not now" buttons. The ids are stored with the `ask` event. Kevin's tap on the first button (handled in the Telegram callback) records a grant for exactly those ids; in the tapped turn `dispatch` with `override_usage` passes for them for 30 minutes. Sending the offer allows nothing; "Not now" and any other ask grant nothing.
- **"Those".** A message Kevin types that says "those", "these" or "all of them" and plainly says to go past the limit ("start those despite the usage limit") counts as naming the ids of the newest offer sent in the last 30 minutes, and only those. Voice transcripts, button taps, negation ("don't ...") and Leon's own turns never count.
- **Sprint.** With the flag on, `set_usage_target` also accepts Kevin's typed "sprint until 17:00" (a slash is fine): the five-hour target is set to the 98% hard ceiling until then, through the same code as BULLPEN-146's usage target (`setFiveHourTarget`), and ends on its own. Pauses, the stale-usage rule and the hard ceiling still apply.

### Runtime settings (BULLPEN-145)

`BULLPEN_RUNTIME_SETTINGS` (on by default since BULLPEN-163; exactly `off` disables, set in bullpen's `env` in jonas-config's `catalog.json`) does three things. Step 0 finding: the Claude Code setting is `fastMode` (boolean; absent or false means off), the Agent SDK carries it in `Options.settings`, and the CLI takes `--settings '<json>'`.

- Fast mode is pinned off at every Claude spawn: Leon, the usage probe, the shadow judge, the live check and the isolated queries (Tess, audit, blog, shadow) through SDK `settings: { fastMode: false }`; coordinators and the self-deploy reviewer through `--settings '{"fastMode":false}'`. The flag reaches coordinators through the run env allowlist.
- Leon gets the read-only `runtime_settings` tool: each part's model, fast mode (off, pinned) and effort, from `src/runtime-parts.ts`, which imports the same model constants the code runs on.
- The weekly digest gets one line: "Models: fast mode is off everywhere; ask Leon which model each part uses."

There is no Kevin toggle: ask him first if he wants fast mode available.

## Secret store check (BULLPEN-217)

Leon's read-only `secret_store_status` asks OpenBao's `/v1/sys/health` now, with no login and no secret read. It returns `reachable`, `state`
(`up`; `sealed`, `not_initialized` or `error`: it answers but cannot serve secrets; `no_answer`: a network failure or timeout), `checkedAt` and
`lastReachedAt`: the last good health check or answered secret request since Bullpen started (kept in memory; `null` when none). It does not test
whether a credential is valid. Tickets that failed only on `vault_unavailable` go back to Ready by themselves once the store answers (BULLPEN-193).

## Dependency health (BULLPEN-268)

Every 2 min Bullpen checks Workbench, the vault, Keg, GitHub, Claude, container memory and the data disk
(`src/dependencies/monitor.ts`) and keeps one row per check (time, passed or not, latency; no URL, error text or
secret) in `dependency_samples` for 14 days. The network checks are GETs with no credentials: any status below 500
is up; the vault must also be unsealed. Memory and disk fail at 90% full. "Claude" means that `api.anthropic.com` answers, not that a model
call would succeed; usage limits and missing usage readings stay with the usage pacer.

The morning brief's details cover the last 24 h and the weekly digest's the last 7 days (reply "details"):

- **State now.** `healthy`: the latest check passed. `down`: at least 2 checks in a row failed. `unknown`: no check in the last 6 min,
  no check at all, one unconfirmed failure, or a value the host does not report (memory without a container limit).
  Unknown is never shown as healthy, and a gap over 6 min is reported as "no data for ...".
- **Counts.** Share of checks answered, failures, median and slowest latency of the checks that passed.
- **Outages.** 2 or more failed checks in a row, with the time to the first good check. "Recovery not seen" means the checks stopped first.
  Outages that start within 5 min of each other and overlap are shown as one shared outage. This is a guess from timing.
  An outage whose start fell in a gap is never joined to another.
- **Runs.** "Open" counts every run open during the outage. "Failed on it" counts only runs that did not finish and whose recorded reason
  names that dependency as unreachable, from one check before the outage to 10 min after it.

This section sends no message of its own. Alerts stay with the self-check ("Self-healing").

## API-credit spend accuracy (BULLPEN-172)

A run's charge to the monthly API-credit cap is its `result` line's `total_cost_usd`. A run killed by a restart or
stopped early has no result line. Before BULLPEN-172 it was charged its whole $10 grant, which counted December's
spend as $99.99 over 33 runs while the Console showed $29.75: eight such runs were charged $80 for about $3 of usage.
Now such an attempt is charged the price of its streamed token usage (`src/usage/token-cost.ts`: list prices incl. cache
reads and 5m/1h cache writes, and a floor of 600 output tokens per message because the stream's own count is a
placeholder), capped at the grant, with a $0.10 floor when no message arrived. At startup,
`reconcileUnreportedOverflowCharges` re-prices older such charges from their transcripts (it only lowers a charge and
marks it `reconciled`).

The estimate is still an estimate (thinking tokens are not visible). **Admin API check (optional):** create an Admin API
key (Console organization required; individual accounts cannot), store it in the vault as `anthropic-admin-key`, set
`BULLPEN_API_CREDIT_KEY_ID`, and Bullpen logs `api_spend_reconcile` once a day: its ledger against Anthropic's usage
report for the key over this month's completed UTC days (an `error` event when they differ by more than 10%). It reports only;
it never edits the ledger or the cap.

## Model-call meter (BULLPEN-161)

Every finished SDK query of Tess's triage, the self-audit, the blog drafter, the live check, the message router, the
shadow judge, the usage probe's fallback turn and Leon's own turns logs one `model_call` event (`src/usage/model-calls.ts`): `workload`, `models`,
`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd` (the result line's
`total_cost_usd`, list price, also on the subscription), `ms` and `ok`. Numbers only: no prompt or reply text. A
failure to write the event never fails the query. Ask Leon for the model calls report (`report_details` kind
`model_calls`): per workload over the last 30 days, calls a day, median and 90th-percentile tokens, cost per call and
a month's cost at that rate. It feeds the proposal in `docs/api-credit-routing.md`; nothing changes which credential a
call uses. Not metered: coordinator runs (they have `runs.cost_usd`), the self-deploy reviewer (runs in the
coordinator's worktree), the shadow candidate (`shadow_turns`) and botkit (another repository).

## Decision queue (BULLPEN-174)

Kevin deals with things one at a time. Outside his conversation with Leon, `question` and `exception` notices go
through the queue (src/messaging/decision-queue.ts, tables `decision_queue` and `decision_summary`):

- By day, with nothing waiting and no queued question open, a question goes out as before and counts as open until
  he taps one of its buttons (or types, for a question without buttons). What comes after waits.
- Overnight (the 23:00-07:00 band) everything waits, even a single item.
- BULLPEN (Kevin, 24 Dec 2026): exception notices go to the log, except a stop that holds all dispatch until it recovers
  (memory, Workbench, GitHub, Keg, the data disk), which rings once per outage (BULLPEN-420: a second outage after its recovery rings again). The `/ship` status and scheduled-job replies are
  plain messages (`command_reply`): they are never queued and never hold a question back.
- With the daily newsletter (BULLPEN-491, how Bullpen runs) no question is sent on its own, by day or night: each waits, and the 08:00 morning brief is the one daily message that shows them, with the summary line and buttons (below) on it. A brief Telegram refused is kept and retried every minute. Only the named emergencies and replies to something Kevin typed or tapped send at once. Kevin is asked only about money or player data; logins, access and approval rules; deleting data; publishing something public for the first time; hands-on steps only he can do; product direction. A ticket he has answered twice is not put to him again, except a new question about money, deleting data or first-time publishing (BULLPEN-492). Picture questions in a project topic and Boardroom Asks still send at once.
- Waiting items are shown by one summary message in his private chat: "5 decisions waiting." with a Ready button and a Log button. It is edited in place as the queue changes; when the edit fails or the
  message is past Telegram's 48 h edit window, it is deleted and sent again. Never two. With the newsletter the
  summary is that line under the morning brief: the brief's text is never deleted, the next brief only takes the old
  one's buttons away. On Sunday the weekly digest carries the line, and a separate summary message is posted only when
  that day's brief or digest job failed.
- Ready starts a walk through everything waiting, questions and notices he must act on alike (BULLPEN-235). Each item is
  its own message at the bottom of the chat with its own buttons plus "Next →" ("Done" on a last notice). A tapped answer
  brings the next item by itself. After a typed answer, Leon's reply carries the Next button (for 12 hours). Next past an
  unanswered question leaves its answer buttons working.
- The walk ends with the last decision. Log entries are never sent after it (BULLPEN-575): they stay in the log, which
  the Log button opens (the last 7 days). That button is on the summary, including once the queue is clear, and on the
  morning brief. The summary's count is edited in place all along.
- Questions about the same ticket, with the same `decision` name (ask_kevin), or with nearly the same content words
  collapse into one item, the newest kept. A waiting ticket question whose ticket moved on is dropped unseen.
- Every 5 minutes dead entries leave the queue (BULLPEN-570): a triage question whose ticket is no longer blocked, a
  self-deploy that ended, a start list on which no ticket still waits, and a start offered again whose ticket started or
  closed. An entry whose ticket cannot be read stays. Typed starts are one item for each project.
- Second-agent check (BULLPEN-578, src/question-check.ts): before a question from Leon (`ask_kevin`,
  `ask_kevin_series`) or Tess is recorded or queued, a second model reads it and may send secretary work back to the
  agent that asked. It never answers or approves anything. Leon gets a "not sent" reply; Tess's recommendation is taken,
  under the same outside-ticket and protected-project rules as any decision of hers. Never checked: Leon's money, access, deletion and first-time-public questions, tickets already waiting on Kevin,
  protected projects' Tess questions, questions while
  Kevin is in the conversation, outside-ticket start questions, provenance questions, tickets labelled security or
  decision or otherwise held for a person, and Bullpen's own code-built notices. A failed or unsure check sends the question. Events: `question_check`.
- Past the queue: `urgent` (ask_kevin or notify_kevin, or a P0 ticket; rings even overnight), questions asked in
  Kevin's conversation, and image questions (their pictures are already out). Conversation replies never queue.
- Leon sees the queue in his status preface and with the `decision_queue` tool. Events: kind `decision_queue`.
- BULLPEN-615: the container log has `bullpen: decisions waiting on Kevin: N` (waiting plus open, the number only) at
  startup, within a minute of a change and at least hourly.

## Question check (BULLPEN-507)

This is separate from the second-agent check above. It reads the unchecked questions agents raise on Workbench's
Boardroom and confirms or declines each, as agent `gatekeeper`. It runs after each `boardroom-asks` job (every 5 min).

- It needs the secret `workbench-question-token`. Without it the step is skipped, with no event.
- At most 3 questions a run. A question whose check failed 3 times in the last hour (`warn` events,
  `stage: question_check`) waits until one of them is an hour old.
- The model (Sonnet, medium effort, no tools) reads the question, the ticket and its last 10 comments as untrusted
  data. A `product_direction` question on a ticket that may hold security work is declined without a model call.
- Each check is admitted by the pacer as P1 and skips the weekly pace and the run limit. The hard ceiling, the
  five-hour ceilings and the release headroom rule still apply. A refused check waits for a later run.

## Protected docs-only tickets (BULLPEN-175, reverted)

Runs in a protected docs-only project (kegclaude) may change documentation only, and Bullpen never moves such tickets
to Ready. A one-tap code-run grant was built under BULLPEN-175 and then reverted (Kevin, 2026-12-18): no tap grants code
changes, no grant approves a start, and no run takes grant paths. Re-enabling needs a gated design and Kevin's approval.

## Hand-offs to other agents (BULLPEN-288)

When the capability check (BULLPEN-203) says a run cannot do a Ready ticket, the router in `src/reroute/` decides after
each triage sweep (every 30 minutes) whether another agent may take it.

- **What can move.** Only `needs_bigger_model` and `no_bullpen_project`. A ticket with any other reason is never handed
  off: a step on Kevin's Mac, code in a docs-only project or a missing deploy (policy), another repository, Bullpen's own
  data, and every protected project. It gets an explanation with the next step instead.
- **Who may take it.** Only an agent in `BULLPEN_REROUTE_AGENTS`, for example
  `[{"name": "codex-mac", "handles": ["needs_bigger_model"], "workbench_projects": ["site"], "workbench_write": true}]`.
  `name` is the agent's Workbench name (what it claims as), `workbench_projects` the Workbench project ids it may work in,
  and `workbench_write` Kevin's explicit statement that Workbench lets it write. Bullpen has no Workbench call that reads
  another agent's trust, so set it to `false` (or remove the agent) as soon as that trust ends.
- **Shadow (default).** Nothing is written to Workbench. Each suggestion is stored (`reroute_recommendations`) and later
  compared with what happened: `confirmed` (the named agent claimed it, or a run blocked for the missing capability),
  `false_block` (a run finished it), `misroute` (another agent claimed it), `superseded` (the text changed) or
  `unverified` (it closed unseen).
- **Before the first live hand-off.** `on` still hands nothing off until: the first suggestion naming an agent is a week
  old, at least 10 such suggestions from the last 28 days have a known outcome, at most 10% of those were wrong, and the
  week's capability check covers at least 90% of open tickets with at most 10% of flagged tickets finished anyway. If
  accuracy drops later, new hand-offs stop by themselves. With `on`, explanations are commented on tickets (once per text)
  even while this check is not met.
- **A hand-off.** Bullpen re-reads the ticket, claims it, checks everything again under the claim (text, project, fresh
  capability evidence, agent and trust, labels, holds, dependencies, subtickets, outside approval, `/pause`, directive,
  start cap), adds the label `handoff:<agent>`, comments, and releases it to Ready. Status, priority and dependencies are
  unchanged. While the label is there, no Bullpen start takes the ticket, Kevin's own included. Anything that fails undoes
  the label. If the undo fails too, the transfer stays `returning` and every sweep retries it.
- **When it ends.** `completed` (the agent was seen holding the claim and the ticket is done), `closed` (closed without
  that), `returned` (not claimed within a day, given back, blocked, or a check no longer passes), `misrouted` (another
  agent claimed it), `failed`, or `rolled_back`. The same text is never offered to the same agent twice, and a ticket gets at
  most 3 tries in 7 days.
- **Roll back.** Set `BULLPEN_REROUTE=shadow` (or `off`): the next sweep takes back every unclaimed offer. A ticket its
  agent already claimed stays with it until the agent finishes or releases it. To take one ticket back, remove its label.
- **Where to look.** `GET /api/reroutes` (last 7 days: mode, accuracy check, suggestions, transfers; hold reasons and errors
  only with a session), `reroute` events, and the "Hand-offs to other agents" part of the weekly digest's capability line.
  A wasted run counts as avoided when a hand-off completed and no Bullpen run started on the ticket after it.
- **Not known.** Whether an agent notices a hand-off: Bullpen has no channel to wake one, only the label and the comment.

## Hand-offs to Kevin's laptop agent (BULLPEN-176)

Some work cannot or should not run in Bullpen: code in a docs-only project, or design work Kevin wants to drive himself.
Such a ticket is marked for his own laptop agent instead of being held or blocked with steps (`src/handoffs.ts`).

- **The mark.** The Workbench label `handoff:foreground` and a comment headed "Foreground hand-off" with the brief. The
  label is what keeps Bullpen off: no start takes the ticket, Kevin's own included, Tess does not triage it, no answer or
  finished dependency moves it to Ready, and Leon cannot ask Kevin about it. The ticket's status does not change. The label
  alone, added by hand in Workbench, also keeps Bullpen off, but the ticket is then not on Kevin's list and has no brief.
- **Who sets it.** Leon with `hand_off_ticket`, only while handling Kevin's message; this lifts a hold Leon set, never one
  Kevin set. A coordinator with `handoff` in a blocked result; if Workbench refuses the label, the ticket is blocked as
  usual, steps included. Kevin with the "Hand off to my laptop agent" button, which code adds to every blocked-ticket
  question that has options. A ticket another agent holds a claim on is refused.
- **The brief.** Bullpen's own constraints come first. The ticket's text, the blocker and the setter's notes follow, each in
  an `<untrusted>` fence, because the brief goes to an agent that can run code. Long text is cut and points to the ticket.
- **Kevin's list.** `/handoffs` lists the tickets, and `/handoffs SITE-1` sends that brief word for word. Leon has
  `list_handoffs`. The morning brief has one line with the count. Nothing is sent per ticket.
- **When it ends.** Each full heartbeat reads every listed ticket. One that is closed, lost the label, or got a comment
  from anyone but Bullpen after the brief leaves the list, and Leon is woken (`handoff_ended`). After a comment the label
  stays, so Bullpen still does not start the ticket. Remove the label in Workbench to give it back to Bullpen.
- `foreground` cannot be used as an agent name in `BULLPEN_REROUTE_AGENTS`.
