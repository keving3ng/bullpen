# Proposal: short one-off model calls on the API credit, long coding runs on the subscription (BULLPEN-161)

Kevin asked (chat, 2026-12-11) whether the work that suits the API should go to the API from the start, rather than
reaching it only when a coordinator run fails over. This proposal sorts every place Bullpen calls a model into
**stay**, **move to the API** or **move with fallback to the subscription**. It sets a spend budget against the
plan's $100 monthly API credit and splits the work into tickets. **Approving it does not authorize the
implementation.** Each ticket below is separate work.

## Short version

- **Move with fallback:** Tess's triage, the message router, the shadow judge and the botkit chat bots. They are
  short, single-shot calls, mostly on Haiku. Together they are expected to cost **under $5 a month** on the API.
- **Stay on the subscription:** Leon's own turns, coordinator coding runs, the weekly self-audit and the blog
  drafter. Leon keeps one long conversation, and the audit and blog run at night, when the subscription sits idle.
  Moving work that runs at night frees nothing.
- **Decide from the numbers:** the live check (the checker that also takes the screenshots) and the self-deploy reviewer. Both run on Opus
  and add up. The reviewer alone could take a third of the credit.
- **Budget:** short calls are capped at **$25 a month**, so at least **$75** stays for coordinator failover. In
  the first 14 days of December, failover used $29.75 (Anthropic Console figure).
- **Switching between subscription and API:** for one-off calls nothing is handed over. Each call is a fresh,
  unsaved session, so it can use either credential with nothing lost. A call is never switched midway. The switch
  is only safe per call, so it is not offered for Leon's long conversation.
- **If the credit ends:** every moved workload goes back to the subscription automatically, which is how it runs
  today. It uses the same "credit used up" signal and `/apicredit off` switch as coordinator failover.

## What is measured and what is not

The ticket asks for real usage events. Here is what is real today:

| Fact | Source | Value |
| --- | --- | --- |
| Coordinator failover spend, Dec 1 to 14 | Anthropic Console, recorded in BULLPEN-172 | $29.75 over 33 runs (about $0.90 a run) |
| Bullpen tickets shipped, Dec 1 to 15 | git history of main | 119 tickets, about 8 a day |
| Self-deploy reviewer passes per ticket | "reviewer fixes" commits on main | about 1.15 to 1.5 |
| Reviewer prompt size per ticket (diff, capped at 150k chars) | git history: each ticket's commits | median 15.7k chars, mean 31.4k, 90th percentile 88.6k, max 150k |
| System prompt sizes | built code | triage 2.2k chars, router 1.3k, audit 1.2k, blog 1.0k, live check 1.1k, judge 0.6k |
| Usage probe, morning brief, weekly digest | code | **no model tokens** (the probe reads limits without a turn, and the brief and digest are built in code) |

Bullpen did not record per-call tokens or cost for its short calls (only coordinator runs and shadowed Leon turns
had them). The production database is also out of reach from a build. **This change adds the missing meter:**

- Every finished query of triage, audit, blog, live check, router, shadow judge and Leon's turns logs one
  `model_call` event: the workload, the models, the input, output and cache tokens, the list-price cost and the
  time. Only numbers are logged, never a prompt or a reply.
- The cost is the SDK's `total_cost_usd`. The SDK prices every call at API list prices, even on the subscription,
  so the figure is what the call would have cost on the credit.
- **Ask Leon for "the model calls report"** (`report_details` kind `model_calls`). For the last 30 days and each
  workload, it shows calls a day, the median and 90th-percentile tokens in and out, the cost per call and the cost of
  a month at that rate.

The **estimates** in the table below are upper bounds worked out from the code (prompt sizes, turn limits and
models). They are not measurements. Before any workload moves, the first implementation ticket checks them against
two weeks of the report.

## Per-workload table

Prices per million tokens: Haiku 5.5 $0.10 in and $0.50 out (5 times that above 100k prompt tokens). Opus 5.5 $4 in
and $20 out, $0.20 for cache reads. Bullpen never runs Sonnet (BULLPEN-173), so it is not an option here.

| Workload | Model, shape | Calls a day | Tokens a call (est.) | API $ a call (est.) | API $ a month (est.) | Latency need | If the API key fails | Proposal |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| botkit chat bots | one `claude_agent_sdk` turn per message, botkit repo (BULLPEN-129 Haiku trial) | not measured (other repo) | 5k to 20k in, under 1k out | $0.001 to $0.003 on Haiku, about 10 times that on Opus | $0.50 to $3 on Haiku | a person is waiting | the turn retries once on the subscription | **move with fallback** (after botkit logs usage, ticket K1) |
| Tess's triage | Haiku medium, up to 4 turns, every 30 min while `needs_spec` tickets wait | 5 to 30 (one per new ticket) | 8k to 20k in, about 1k out | about $0.002 | $0.30 to $2 | none (background) | that ticket runs on the subscription, as today | **move with fallback** |
| Message router | Haiku low, up to 3 turns, per message to a prototype bot or project topic | 0 to 30 (new in BULLPEN-179) | 5k to 15k in, under 0.5k out | about $0.0015 | under $1.50 | a person is waiting | that message is routed on the subscription | **move with fallback** |
| Shadow judge | Opus, 1 turn, nightly, only with `BULLPEN_SHADOW` on | 0, or up to about 20 turns a night | about 3k in, about 0.5k out | about $0.02 | $0 off, up to $12 on | none | the night's judging runs on the subscription | **move with fallback** (only matters while the trial runs) |
| Live check, with screenshots | Opus, up to 30 turns, per done of a Keg or push project | 1 to 8 | 20k to 150k read (live pages fetched over its turns; the screenshots are taken in code, not read by the model), 2k to 6k out | $0.15 to $1 | $5 to $100 | minutes are fine | that check runs on the subscription | **decide from the report.** Move with fallback if the measured month is under $10, else stay |
| Self-deploy reviewer | Opus medium, one `claude -p` per self-deploy, no tools | about 9 to 12 (8 tickets times 1.15 to 1.5 passes) | 13k in at the median diff (up to 45k at the cap), 2k to 4k out | $0.10 median, $0.25 at the 90th percentile | $30 to $45 | the self-deploy waits on it | the review runs on the subscription, as today | **stay for now.** It alone would take a third of the credit. Measure it first (ticket B3) |
| Weekly self-audit | Opus, up to 40 turns, Saturday 01:00 | 1 a week | 100k to 400k read, 5k to 10k out | $0.50 to $2 | $2 to $9 | none | n/a | **stay.** Runs at night on idle subscription headroom |
| Blog drafter (opt-in) | Opus, up to 30 turns, on its schedule | under 1 | like the audit | $0.50 to $2 | under $5 | none | n/a | **stay** (same reason) |
| Leon's own turns | Opus, a resumed long session with tools | 20 to 60 | the whole conversation each turn | high, mostly cache reads | more than the credit | a person is waiting | n/a | **stay.** See "Switching between subscription and API" |
| Coordinator coding runs | Opus via `claude -p`, long, many tools | about 8 tickets | millions per run, mostly cache reads | about $0.90 a run, measured | already fails over to the credit | none | already handled (BULLPEN-159) | **stay.** The credit stays their failover |
| Usage probe | SDK usage call, no model turn | at most every 5 min | 0 | $0 | $0 | n/a | n/a | nothing to move |
| Morning brief, weekly digest | built in code | 1 | 0 | $0 | $0 | n/a | n/a | nothing to move |

## Monthly spend against the $100 credit

| Item | $ a month |
| --- | --- |
| Moved now: triage, router, botkit bots, shadow judge (judge off) | under $5 (estimate; at most about $20 with the judge on) |
| Maybe later: live check | $5 to $100 (decide from the report) |
| Not moved: self-deploy reviewer | ($30 to $45 if it were moved) |
| **Cap for short calls** (new setting, proposed $25) | at most $25 |
| **Left for coordinator failover** | at least $75. December's pace was $29.75 in 14 days, about $64 for a full month |

- The cap is a sub-cap of the existing monthly API-credit cap (`BULLPEN_API_CREDIT_MONTHLY_USD`, default 100). Short
  calls charge the same ledger as coordinator failover, so the two can never add up past $100.
- When short calls reach their $25, they go back to the subscription for the rest of the month.
- If failover ever needs more than $75, lower the short-call cap or set it to 0. The coordinator runs come first.

## Switching between subscription and API

Kevin was unsure how well a handoff between the subscription and the API works. In practice:

- **One-off calls carry no state between calls.** Triage, the router, the judge, the live check, the audit and the
  reviewer each start a fresh, unsaved session (`persistSession: false`, or `--no-session-persistence`). Each call
  picks one credential at its start and keeps it to the end. Nothing is handed over, so no context is lost.
- **There is no switch in the middle of a call.** The same rule already holds for coordinator failover. A call that
  fails for lack of credit is not finished on the other tier. The next call goes there.
- **Leon is different.** He resumes one long session. On the API, every turn would re-read the whole conversation
  at API prices, starting with a cold cache (a cache does not carry over between credentials). That costs the most
  per turn and saves the least, so Leon stays.
- **botkit** runs one model turn per message. If a bot sends its recent history inside each prompt, the same
  per-call rule applies. If it resumes an SDK session, its session id is local, so a turn on the other credential
  still works, only with a cold cache. Ticket K2 checks which one botkit does.

## Fallback when the credit ends

The credit is promotional and may stop. For every moved workload:

1. **Each call tries the API first,** while all of these hold: the short-call switch is on, the month's short-call
   spend is under its cap, the API-credit tier is open (key in the vault, `/apicredit` on, no "credit used up" mark
   this month) and the total credit cap has room.
2. **Otherwise the call runs on the subscription,** exactly as today, through the same pacer.
3. **On a billing error from the API** ("credit balance is too low" or `billing_error`), the call is repeated once on
   the subscription. The month is marked "credit used up", as coordinator failover already does. That closes the
   tier for everything until next month or Kevin's `/apicredit on`.
4. **On a rate limit or outage on the API,** that one call is repeated on the subscription. Nothing is marked.
5. **If the credit ends for good,** nothing breaks. Every workload runs on the subscription, as it does today. The
   brief's "Backup billing" line shows the tier closed. To stop it on purpose: `/apicredit off`, or set the
   short-call cap to 0.

One cost of the fallback: a call that hits a billing error runs twice. That is only the first call after the credit
runs out each month.

## Implementation tickets (proposed, not filed)

Bullpen:

- **B1. Check the numbers.** After two weeks of `model_call` events, compare the report with this table and fix the
  table. Decide on the live check against its $10 rule. No code.
- **B2. Short calls on the API credit with fallback.** Choose the credential per call in the shared short-call query
  helper (`auditQuery` in app.ts): an API key env (`ANTHROPIC_API_KEY`) instead of the OAuth token for the workloads
  listed in a new `BULLPEN_API_CREDIT_WORKLOADS` (default empty: nothing moves until Kevin sets it). Charge each
  call's `total_cost_usd` to the API-credit ledger as an `overflow_run`-style event with a `workload` field. Add the
  `BULLPEN_API_CREDIT_SHORT_CALLS_USD` sub-cap (default 25). Apply the fallback rules above, and show short-call
  spend on the brief's "Backup billing" line. Tests: the cap, a billing error going back to the subscription and
  marking the month, `/apicredit off`, and the key never logged.
- **B3. Measure the reviewer.** The self-deploy reviewer's JSON result already holds `total_cost_usd` and usage. Keep
  them in the self-deploy record, so the reviewer's cost per release is real and no longer worked out from diffs.
  After that, decide whether it moves (it would need its own cap).
- **B4 (only if B1 says yes). The live check on the API credit**, through B2's list. It does not need new code.

botkit (separate repository):

- **K1. Log usage per bot turn** (tokens, `total_cost_usd`, model, time) where Bullpen can read it, or in botkit's
  own report, so the botkit row above is measured.
- **K2. A per-bot credential choice:** an API key first, then the subscription on a billing error, rate limit or
  outage. The key is the same `anthropic-overflow-key`, read through Bullpen or the vault, never stored in botkit
  config. Charges go to Bullpen's ledger, so the $25 cap covers the bots too. Also check whether bots resume SDK
  sessions (see "Switching between subscription and API").
- **K3. Model choice:** keep the bots on Haiku 5.5 with the Opus advisor if BULLPEN-129's trial shows it holds up.
  Otherwise Opus at low effort. Never Sonnet.

## What Kevin decides

1. Whether the split (move triage, router, judge and bots, keep the rest) is right.
2. The short-call cap ($25 proposed) and so the failover reserve ($75).
3. Whether to file B1 to B3 and K1 to K3 as tickets.
