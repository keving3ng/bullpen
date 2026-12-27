# Complexity rubric (BULLPEN-233)

Tess (triage) scores each ticket's complexity from 1 to 10 with this rubric and Bullpen writes the score to
Workbench only when the ticket has none. The prompt text is `COMPLEXITY_RUBRIC` in `src/triage/complexity.ts`;
change it and this page together.

**Kevin approves every change to the rubric or to Tess's prompt first.** The weekly complexity report (BULLPEN-234, see
"Weekly reports" in `docs/OPERATIONS.md`) shows how scores compare with outcomes and whether they drift. It never
edits the prompt: write a proposal that cites the report, and change the text only once Kevin has approved it.

A score describes the work the change needs (what the factory touches to ship it), not how long the ticket text
is. Estimate what the change touches, pick the lowest level whose definition fits, then apply the bumps.

## Levels

Footprints are from `git log --numstat` on Bullpen's main, summed over every commit naming the ticket (reverts
left out): files changed and lines added plus deleted, tests and docs included.

| Level | Definition | Real examples (files, lines) |
| --- | --- | --- |
| 1 Trivial | Wording, a doc line or one config value. 1-2 files, under ~20 changed lines, no new behaviour to test. | BULLPEN-40 README section on self-deploy and triage (1, 14); BULLPEN-47 note that retroactive done closes share the blocker patch (2, 11) |
| 2 Small fix | One behaviour in one function, with its test. 2-4 files, under ~60 lines. No schema, config or deploy change. | BULLPEN-46 health probe cancels the response body (2, 36); BULLPEN-81 no weekly reserve during Kevin's sprint (3, 35); BULLPEN-167 null rate_limits is a transient miss (3, 35) |
| 3 Contained change | One rule in one module, with its test and a docs line. 3-6 files, ~50-150 lines. | BULLPEN-230 idea tickets go ready as proposals (3, 68); BULLPEN-184 a locked database no longer crashes the scheduler (5, 67); BULLPEN-215 Telegram polling backs off (7, 69) |
| 4 Feature in one area | A new option, flag, event, command or small page; may touch one shared module (scheduler, database) lightly. 5-12 files, ~100-300 lines. | BULLPEN-140 record_dispatch rows (7, 225); BULLPEN-39 Telegram typing indicator (7, 277); BULLPEN-133 keep the first setup failure, pause on a rejected token (8, 134) |
| 5 Feature across areas | Several modules plus a new table or column, a new setting or a new job, and docs. 8-20 files, ~300-600 lines. One repo, a normal deploy. | BULLPEN-127 act then tell behind a flag (17, 427); BULLPEN-161 API-credit proposal and meter (8, 357); BULLPEN-126 trusted-creator starts (13, 171: level 4 plus the trust bump) |
| 6 Core-path change | Dispatch, supervisor, release, deploy or another path every run goes through, or a new subsystem module, often behind a flag. 15-30 files, ~600-1200 lines. | BULLPEN-174 Kevin's decision queue (19, 748); BULLPEN-201 release main as a whole (23, 910); BULLPEN-96 scoreboard and world feed (25, 1030) |
| 7 Large change | Over 30 files or over ~1200 lines, or expect several review rounds before it can ship. | BULLPEN-159 usage failover chain (38, 1341); BULLPEN-129 Leon's turns priced one by one (24, 1500, 3 commits); BULLPEN-49 auth cutover reading (26, 859, 4 commits: level 6 plus the trust bump) |
| 8 New runtime or infrastructure | A new OS user, container, network, build or CI setup together with the code that uses it, or a step only Kevin can do on the host. Usually over ~2000 lines. | BULLPEN-62 guarded coordinator user for denied paths (27, 2712, 7 commits); BULLPEN-104 lint, knip, CI and test timeouts (23, 3468); BULLPEN-70 resource guard worker (18, 2322, 7 commits) |
| 9 Architecture across services | Changes how Bullpen, Workbench, Keg and the host work together, a migration with a staged rollout, or a new service. Too big for one run: acceptance says how to split it. | BULLPEN-82/83 prototype runs with their own user, clones, memory and per-run tokens from Keg's list (48, 1863); BULLPEN-163 ship continuously: release job, Keg and Workbench review states (35, 2588) |
| 10 Beyond one architecture change | More work than a level 9 covers, such as several level-9 efforts that must ship together. Split it into tickets before scoring; score 10 only when no sensible split exists. | None yet. Level 10 is a new level; add an example when a ticket is scored there. |

**Bumps**, one level each, never past 9:

- the change decides a trust, auth, owner or security gate, or how untrusted content is handled;
- it needs a matching change in another repo.

## How the anchors were derived

Coordinator runs may not read Workbench, so this run could not read the 526 existing scores on done tickets. The
anchors come instead from what the done Bullpen tickets actually changed: 142 tickets with commits on main, sorted
by lines changed. The size bands were cut at the natural gaps in that list, then each level's examples were checked
against their commit bodies for the traits in the definition (shared modules, schema, flags, other repos, host
work). The trust and other-repo bumps were added because size alone put small gate changes (BULLPEN-65,
BULLPEN-126) among cosmetic fixes.

## Held-out check (before and after)

16 done Bullpen tickets that are not examples above. "Reference" is the rubric applied to the ticket's real
footprint. "Before" and "after" are a blind scorer (Haiku 5.5, no tools) given only each ticket's one-line title,
without and then with the rubric: the closest stand-in for Tess, who also sees ticket text but not the diff.

| Ticket | Footprint (files, lines) | Reference | Before | After |
| --- | --- | --- | --- | --- |
| BULLPEN-164 dependencies_resolved is not a blocker | 4, 22 | 2 | 3 | 3 |
| BULLPEN-170 code runs get the work method | 2, 32 | 2 | 4 | 3 |
| BULLPEN-185 release_failed carries findings | 3, 51 | 2 | 3 | 4 |
| BULLPEN-167 null rate_limits is transient | 3, 35 | 2 | 3 | 2 |
| BULLPEN-65 heartbeat never auto-starts bench tickets | 6, 85 | 4 (3 + trust) | 4 | 4 |
| BULLPEN-231 triage honours cancel comments | 5, 91 | 4 (3 + untrusted) | 4 | 4 |
| BULLPEN-131 skip paused projects | 9, 81 | 4 | 3 | 4 |
| BULLPEN-57 poll failure warnings | 6, 62 | 3 | 3 | 2 |
| BULLPEN-98 live check photographs named pages | 4, 103 | 3 | 6 | 4 |
| BULLPEN-186 claim heartbeat until the final write | 4, 114 | 3 | 5 | 5 |
| BULLPEN-219 usage rows for Workbench | 18, 531 | 6 (5 + other repo) | 5 | 5 |
| BULLPEN-80 Workbench title beside the run's words | 18, 868 | 6 | 3 | 3 |
| BULLPEN-29 office snapshot to kgeng.dev | 15, 1162 | 7 (6 + other repo) | 6 | 6 |
| BULLPEN-37 Kevin's holds | 31, 1149 | 8 (7 + owner gate) | 6 | 5 |
| BULLPEN-14 web UI hardening | 38, 2692 | 8 (7 + security) | 5 | 4 |
| BULLPEN-73 self-healing work dirs | 22, 3504 | 7 | 5 | 4 |

| | Before | After |
| --- | --- | --- |
| Mean absolute error vs reference | 1.44 | 1.44 |
| Exact | 3 of 16 | 4 of 16 |
| Within one level | 9 of 16 | 10 of 16 |
| Range used | 3-6 | 2-6 |

What this shows: with only a title to go on, the rubric helps a little at the small end (scores of 2 now appear,
and small fixes are no longer scored 4-6) but does not fix the large end. Both scorers squeeze big tickets into
4-6, because a one-line title does not show that the work is large. Tess sees the full description, acceptance
and repo docs, so she should do better than this lower bound, but that has not been measured.

Still to do (needs Workbench reads, which coordinator runs do not have): compare the rubric with the existing
scores on held-out done tickets in every project, and compare Tess's scores with each ticket's footprint once she
has scored a few weeks of new tickets.
