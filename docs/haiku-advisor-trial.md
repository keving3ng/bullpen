# Haiku with an Opus advisor for the chat bots: trial and recommendation (BULLPEN-129)

Kevin asked (2026-12-09) to try running the chat bots on Haiku, with Opus on call as an advisor that Haiku consults
whenever it wants a second opinion. This doc covers what is built, how it is measured, what the numbers have to show,
and the recommendation. **Nothing about production changes until Kevin says so:** Leon stays on Opus 5.6.

## Short version

- The API has a native advisor tool, so Bullpen uses it instead of a homemade `ask_advisor` tool. Haiku 5.5 runs the
  turn and decides when to consult Opus 5.6. Both setups are switched off by default.
- **No real-conversation numbers yet.** The conversations live in the production database, which the build cannot
  reach. The measuring is built in, so the numbers come from production once Kevin turns it on.
- **Recommendation:** turn on shadow mode for Leon for two weeks (step 1 below). It costs nothing Kevin can see and
  at most 300k Haiku tokens a day. Then decide using the criteria in "What has to be true to switch". Leave Leon on
  Opus until then.

## What is built

| Piece | Switch | What it does |
| --- | --- | --- |
| Shadow mode | `BULLPEN_SHADOW=leon_chat` | After each live Opus reply, Haiku with the Opus advisor answers a copy of the same turn. Its tools are stubs, so it never acts. Both answers are stored. |
| Nightly judge | on with shadow mode | Each night, Opus compares the two replies blind and stores better, same or worse, whether they would have acted differently, and a reason. |
| Live trial | `BULLPEN_LEON_ADVISOR=on` | Leon himself runs on Haiku 5.5 with the Opus 5.6 advisor. It can't run at the same time as Leon's shadow mode. |
| Advisor log | always, when an advisor is in use | One `advisor` event per turn: why Haiku asked (its text just before the call), how long each step took, and the advisor's tokens and cost. |
| Eval report | ask Leon for "the shadow report" | `report_details` kind `shadow`: the last 30 days of verdicts, cost per turn (live, candidate, advisor share), p50/p90 latency and advisor call rate. |

### Why the native advisor tool

- The Claude API has an advisor server tool (`advisor_20260301`, beta `advisor-tool-2026-03-01`). Haiku 5.5 can use
  Opus 5.6 as its advisor.
- The advisor sees the whole conversation, so Haiku doesn't have to pick what context to pass along. That is the
  weak point of a homemade tool.
- The Agent SDK that Leon runs on turns it on with one setting (`advisorModel`). Nothing else changes: the same
  tools, the same prompt and the same safety gates.
- Downside: Opus 5.6 returns its advice encrypted. We can see that Haiku asked, why, and what it cost, but not
  what Opus said.
- Per-call latency isn't reported separately. The log records the step the call ran in, which is an upper bound.

## Cost in theory (list prices, per million tokens)

| Model | Input | Output |
| --- | --- | --- |
| Opus 5.6 | $4.00 | $20.00 |
| Haiku 5.5 | $0.10 ($0.50 above 100k prompt tokens) | $0.50 ($2.50 above 100k) |

- Haiku is about 40 times cheaper per token, so the advisor calls decide the real saving.
- Each advisor call has Opus read the whole conversation. Leon resumes one long session, so a call late in the
  session costs about what a full Opus turn would.
- Haiku's price also goes up five times once a prompt passes 100k tokens, which Leon's long session can do.
- **What this means:** Haiku plus advisor comes out clearly cheaper only if Haiku consults Opus on a minority of
  turns. The report measures exactly that rate.
- Leon runs on Kevin's Claude subscription, so "cost" here means list-price dollars, standing in for usage-limit
  headroom.

## How to run the evaluation

1. **Shadow (recommended now).** Set `BULLPEN_SHADOW=leon_chat` and run it for two weeks, or until at least 100
   turns are judged. Kevin sees nothing different.
   - The morning brief's "Learned / changed" line gives a daily count.
   - Ask Leon for the shadow report to see the full numbers.
2. **Live trial (only if step 1 passes).** Turn shadow off and set `BULLPEN_LEON_ADVISOR=on` for one week.
   - Kevin is talking to Haiku plus Opus during this week, so he judges the replies himself.
   - The `advisor` events show the call rate and cost on real traffic.
3. **Decide.** Keep the live trial setup as the default, or turn the flag off to go back to Opus.

### What has to be true to switch

| Measure | Bar |
| --- | --- |
| Judged "worse" | under 10% of judged turns |
| Acted differently | under 10% of turns (a different action is worse than a different wording) |
| Cost per turn | candidate under 40% of live, advisor included |
| Latency | candidate p90 no slower than live p90 |
| Failures | under 2% of shadow runs |

If quality passes but cost doesn't (Haiku asks Opus too often), the next thing to try is a prompt line telling Leon
when to consult the advisor, not more advisor.

## botkit

botkit (the `bots/*` chat bots) lives in its own repository, which this ticket's run could not change. Its bots
already default to Haiku 5.5, with Sonnet 5.5 in a `deep` slot.

- Kevin's rule since 2026-12-14 is that nothing runs Sonnet, which already rules out the `deep` slot as it stands.
- Proposed follow-up in that repository:
  1. Swap `deep` for the advisor setting (Haiku executor, Opus 5.6 advisor), using the same API tool.
  2. Widen the ModelName literal to allow Opus.
  3. Run `evals/run.py` with each setup on its saved conversations to compare against haiku-plus-sonnet.
