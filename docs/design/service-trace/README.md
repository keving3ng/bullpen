# Where release and scheduling time goes (BULLPEN-562)

**Result: the largest step is waiting for running agents to finish. A CPU profile is not justified, so there is no flame
graph. Trace Manta next, not Workbench.**

The trace is on Bullpen's private page under "Where release time goes" (`/api/traces`, signed-in browser only). Waiting,
computing and unmeasured time are separate groups of bars.

![The page at desktop width](after-desktop.png)

![The page at phone width](after-phone.png)

The pictures show the real page code with the release below loaded into a local copy of the database. They are not
pictures of the live site.

## The release: 7c4658b7, 30 December 2026

| Step | From (UTC) | Time | Share | Kind |
| --- | --- | --- | --- | --- |
| Waiting for running agents to finish | 08:00 | 88 min | 79% | waiting |
| Tests, review and Keg's build | 09:28 | 17 min 40 s | 16% | not measured apart |
| Starting, health watch, closing tickets | 09:45:40 | 5 min 18 s | 5% | waiting |
| Live | 09:50:58 | 111 min in all | | |

These times were recorded before this change, so they are coarser than what the page will collect:

- 08:00 and 09:28 are known to the minute, from the record on BULLPEN-675.
- 09:45:40 is inferred from when the release job filed a finding.
- The count of 7 tickets comes from the commits since the previous release found on record.

**Why no CPU profile:** a profile shows where a processor is busy. The largest step is waiting. Even if all of the
unmeasured 17 min 40 s were computing, it would be a fifth of the wait.

## A rehearsal of the release steps

The real release code ran on this branch in a container with two processors, a stand-in Keg and a stand-in reviewer. One
test failed (a list that did not yet name the new table, since fixed), so the rehearsal stopped before the swap.

| Step | Time | Processor time | Kind |
| --- | --- | --- | --- |
| Install packages | 8 s | 10 s | computing |
| Lint, build and tests | 8 min | 10 min 9 s | computing |

The tests are therefore the largest computing step known so far. If the wait for agents shrinks below them, the page will
name them as the largest step and say that a profile is worth taking. BULLPEN-675 may cause that: it lets tests run beside
agents more often. It was merged but not live when this was written.

## Scheduling

Twelve passes against real Workbench data, read-only, outside production: 27 projects, 402 Ready tickets, 74 reads each.

| Measure | Value |
| --- | --- |
| Typical pass | 650 ms |
| Longest pass | 695 ms |
| Processor time per pass | about 230 ms (35%) |

A pass mostly waits for Workbench's answers, so it needs no profile either. Starting agents, Keg and ordering were
stand-ins here, so their times are missing. The pictures show a second run, taken during the rehearsal, which was slower
(861 ms typical).

## What to trace next

- **Manta: yes.** Its build and deploy sit inside every release, in the part that is not measured. Start with the time of
  each build and deploy step, not with a CPU profile. Any change to Manta needs Kevin's approval first.
- **Workbench: no.** Fifteen reads of each page tried had medians of 2 to 21 ms and a worst case of 113 ms.
- **Vivisualizer: no.** VIVI-109 already fixed its slow queries.

## What the page does not show

- Releases from before this change show only the stages recorded at the time. Step-by-step times start with the first
  release after this one ships.
- "Computing" means processor time was at least half of the elapsed time. Processor time is sampled every 2 seconds, so
  a step shorter than that shows as not measured.
- Review, Keg and waiting for the swap run elsewhere or wait on others, so they always count as waiting.
- Timings are kept for 14 days.
