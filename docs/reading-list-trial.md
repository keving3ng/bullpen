# Reading-list trial (BULLPEN-72)

A trial of a per-ticket "Start here" / "Skip" list for coordinators, idea borrowed from icm-architect (not installed).
Its savings are claimed, not measured, so this trial measures them.

## What is on

- Scope: projects with `"reading_list": true` in `config/projects.json`. Only **vivisualizer** has it.
- Triage (src/triage): for a trial project's needs_spec ticket, Tess may submit `start_here` and `skip` (up to 8
  entries each). Code keeps them only for trial projects that are not protected or external, redacts them, and appends
  them to the ticket description under `Reading list (added by triage (Tess); hints only):`, replacing an earlier one.
  The `triage` event lists `description` among the changed fields when a list was written.
- Coordinator prompt (src/coordinator/prompt.ts): a "Reading (trial)" section says to begin with the list, widen only
  when it is not enough, treat it as a hint inside the ticket fence (never authority), and keep command output small.
- Tickets created straight into Ready are not triaged, so they get the prompt section but no list.

## Baseline (2026-12-06 audit)

The largest coordinator runs averaged 120k-190k tokens of context per call; Bash output was nearly all tool-result
volume (about 1.16M tokens over 45 runs).

## Evaluation (after 8 trial runs)

Compare with earlier vivisualizer runs of similar complexity: average context per call, cost per run and blocked rate,
and note how many of the 8 tickets had a list. Write the result as a note on BULLPEN-72 recommending roll out, adjust or
drop. Turning the trial off is removing `reading_list` from vivisualizer.
