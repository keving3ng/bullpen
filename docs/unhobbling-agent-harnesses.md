# Unhobbling agent harnesses: what it says, and how Bullpen measures up

BULLPEN-180, directive 42. Source: Lance Martin, "Unhobbling agent harnesses", Claude blog, 8 Dec 2026,
<https://claude.dev/blog/unhobbling-agent-harnesses/> (read 17 Dec 2026). The page was read as data. This summary
says only what the post says; the audit and the changes are ours.

## The post in short

Harnesses add structure (rules, fixed steps, narrow tools) to patch model limits. As Claude gets more capable, some of
that structure stops helping and starts costing. The post names three groups of anti-patterns, with numbers from the
authors' own toy support-desk benchmark (they call the audit result illustrative and ask you to run your own evals):

1. **Patching a gap Claude no longer has.**
   - *Verification rituals* ("double-check your work"): telling Claude Opus 5.5 to look an order up again after any
     refund or escalation raised cost about 23% with no performance gain.
   - *Redundant review steps*: a reviewer checking every tool call raised cost about 89% with no accuracy gain. The
     post moved its evaluator from every build stage to a single completion check of the finished work.
   - *Reasoning scaffolds* (`<brainstorm>` tags, "think" tools): interleaved thinking made them unnecessary in most
     cases; with Opus 5.5, asking Claude to write out its reasoning may even get a request declined.
2. **Telling Claude how to solve problems.**
   - *Fixed process guidance*: Claude Code removed over 80% of its system prompt, including many fixed rules, with no
     measurable loss on coding evaluations. Example: "avoid comments" became "match the surrounding code's comment
     density, naming, and idiom".
   - *Narrow tools* become a ceiling. In the Fermat's Last Theorem formalization, a shared SQL database replaced a
     messaging tool; the team finished faster and used one-third of the output tokens.
   - *Mis-calibrated sub-agents*: requiring Claude to send fact-finding to a specialist (instead of just offering
     one) raised cost about 55%. A single agent using skills often beat a pre-defined team of specialists.
3. **Hiding or distorting resource signals.**
   - *Undersized token budgets*: with a 6,000-token budget and a visible countdown, Claude stopped early and resolved
     41% of late-shift tickets, against 100% with 40,000 tokens.
   - *No sense of time*: without elapsed time against a timeout, Claude may start work it cannot finish, or stop when
     it still has time to check its work. Opus 5.5 is highly responsive to elapsed time when shown it.
   - *Boosters* (IMPORTANT, MUST, CRITICAL, "be extra careful"): now a secondary, uncalibrated effort signal; "be
     extra careful on every ticket" raised cost about 11%. Use the effort parameter instead.

### The post's guidance (its own list, lightly condensed)

| Area | Do | Avoid |
| --- | --- | --- |
| Verification | Check finished work against clear completion criteria; send specific failures back and limit retries. | Redundant verification instructions, intermediate review steps. |
| Effort | Control effort with the effort parameter; if work looks shallow, raise effort before adding instructions. | Boosters, scripted reasoning. |
| Process | Give the goal, the reasons and completion criteria; for rules you keep, say when they apply and why. | Prescribed steps unless order or completeness matters; outdated rules. |
| Tools | General tools with simple interfaces (shell, SQL); keep narrow tools that enforce a boundary or that testing shows are useful. | Overlapping single-purpose tools. |
| Multi-agent | Say when delegation is worthwhile; divide work by the context each part needs. | Mandatory delegation; fixed roles that mirror an org chart. |
| Resources | Show the real time and token limits; say whether to finish fast or use what is available; name the kinds of early stop to avoid, but keep required approvals. | Limits too small for the task (but keep hard limits as backstops). |

It also suggests, for unattended runs, a tool for the agent to report problems with its task or environment (a
missing file, a failing credential, a silent tool failure), and commands to find these patterns: `/doctor prompt-audit`
in Claude Code, `/claude-api prompt-audit` for custom harnesses and `/claude-api harness-audit` for harness code. In the
authors' test with eight planted anti-patterns, the audits cut cost per ticket about 23% and raised accuracy from 99.1%
to 99.9%.

## Bullpen's harnesses

- **Coordinator**: one `claude -p` per ticket (Opus 5.5, medium effort; Haiku at high effort only when a ticket asks),
  full Claude Code tools, `src/coordinator/prompt.ts` plus notes from `supervisor.ts`. 2 h run limit, 45 min per
  command (resource guard), 2 attempts plus one self-check restart, `--max-budget-usd` on API-credit runs only.
- **Leon**: Agent SDK session, Opus 5.5 medium, about 40 narrow MCP tools, persona in `src/leon/persona.ts`.
  10 min per Kevin turn, 5 min per heartbeat or job turn.
- **Tess** (triage): Haiku 5.5 medium, one tool (`submit_decision`), 4 turns, 2 min (`src/triage/`).
- **Self-deploy reviewer**: one `claude -p` with no tools on the whole diff before deploy (`src/selfdeploy/reviewer.ts`).
- **Audit**: daily (24 h) or weekly (7 d), Opus 5.5 medium, five read tools and `submit_findings`, 40 turns, 20 min and
  a dollar cap (`src/audit/agent.ts`).
- **Shadow**: a Haiku candidate replays Leon's turns; an Opus judge compares them blind (`src/shadow/`).

## Audit

Legend: **ok** we already follow it · **gap** we hobble the model or leave out context · **fixed** changed in this
ticket · **follow-up** proposed below · **n/a** does not apply.

| Recommendation | Coordinator | Leon | Tess | Reviewer | Audit / shadow |
| --- | --- | --- | --- | --- | --- |
| No verification rituals | ok: no "double-check" text; tests are the completion check | ok | ok | ok | ok |
| Check finished work once, send specific failures back, limit retries | ok: tests + one reviewer pass on the final diff; a retry gets the earlier attempt's effects (BULLPEN-187) and blocker (BULLPEN-71); 2 attempts | ok | ok: code validates the one decision | ok: one pass on finished work, not per step; deadlock rule after two identical blocks | ok: code drops findings without evidence |
| No reasoning scaffolds | ok | ok | ok | ok | ok |
| Effort parameter, not boosters | ok: `--effort` set; no IMPORTANT/MUST/CRITICAL in any prompt | ok | ok | ok | ok |
| Raise effort before adding rules | follow-up 4 | — | — | — | — |
| Goal, reasons, completion criteria | ok: ticket acceptance is the criterion; rules carry their reason | gap: long persona, follow-up 1 | ok | ok | ok |
| Steps only where order matters | ok: lifecycle order matters (push before deploy); follow-up 5 for "How to work" | gap: follow-up 1 | ok | ok | ok |
| General tools over narrow ones | ok: full shell and git | gap: many overlapping narrow tools, follow-up 2 (most also enforce Kevin-only authority, which the post says to keep) | ok: narrow by design (no code, no reads) | ok: no tools by design | gap: fixed readers, follow-up 3 |
| No mandated delegation or fixed roles | ok: sub-agents allowed, never required | ok | n/a | n/a | n/a |
| Show real time limits | **fixed**: prompt now shows now, the run deadline and the 45 min command limit | **fixed**: every turn opens with local time and the turn limit (Leon sets holds "until 17:00" with no clock) | ok: one call, 2 min | n/a: no tools | **fixed**: audit sees its minutes, turns and dollars |
| Show real budget limits | **fixed**: an API-credit attempt sees its dollar cap | n/a | n/a | n/a | **fixed** |
| Say whether to use the resources | **fixed**: "use the time you have; if what is left cannot fit, report blocked instead of starting a push or deploy the limit would cut off" | — | — | — | — |
| Tool descriptions accurate | ok | ok | ok | n/a | **fixed**: the daily audit's `audit_events` and `audit_runs` said "last 7 days" while reading 24 h |
| Limits not too small, hard limits kept | ok: 2 h run, 45 min command, both backstops | ok | ok | ok | ok |
| Problem-report tool in unattended runs | ok: the result's `retro` field, read by the daily audit | gap: heartbeat and job turns have none, follow-up 6 | gap: follow-up 6 | n/a | n/a |

## Changed in this ticket

1. Coordinator prompt: a "Time and limits" section with the current local time, when Bullpen stops the run, the
   per-command limit, the attempt's dollar cap when it has one, and when to stop and report rather than start work
   the limit would cut off. The limits themselves are unchanged.
2. Leon: each turn opens with one line, the local time and that turn's limit, when a time zone is configured (it
   always is in production).
3. Audit: the read tools' descriptions name the window they actually read, and the prompt states its limits.

No security boundary changed: untrusted-content fences, Kevin-only authority, secret handling, protected-project rules,
dispatch gates and every hard limit are as they were.

## Proposed follow-ups (not filed: coordinators never file tickets; for Leon or Kevin to file under directive 42)

Each needs a before-and-after measurement. Bullpen's shadow mode (BULLPEN-129) already compares Leon variants blind.

1. **Trim Leon's persona.** It restates every tool in one long "Tools:" paragraph and carries rules whose reasons
   live elsewhere. Why: the post's 80% cut in Claude Code cost nothing measurable, and Leon pays for this text every
   turn. Move per-tool guidance into tool descriptions; keep every authority and untrusted-content rule word for word.
2. **Merge Leon's overlapping read tools** (for example `list_runs` and `recent_runs`, `list_queue` and `get_ticket`,
   `triage_status` and `report_details`). Why: overlapping narrow tools are an anti-pattern the post names. Keep
   every write tool that enforces a boundary (holds, approvals, dispatch). Coordinate with the priority tool
   (BULLPEN-150) so it extends `update_ticket` rather than adding another tool, and with the decision queue
   (BULLPEN-174).
3. **A read-only SQL tool for the audit** over a redacted view of events and runs, in place of fixed readers. Why:
   the post's database example. This touches redaction (runs carry claim tokens, worktrees and pids that the
   readers leave out), so it is a security decision for Kevin, not a low-risk change.
4. **Try high effort before adding coordinator rules** when a ticket class comes back shallow. Why: the post's effort
   guidance. It costs usage, so it is Kevin's call per project.
5. **Measure the "How to work" section (BULLPEN-170) and the reading-list trial (BULLPEN-72)** against runs without
   them. Why: both prescribe process; the post says keep such guidance only where order matters or testing shows it
   helps.
6. **A problem-report tool for Leon's unattended turns and Tess**, kept like the coordinators' `retro` and read by
   the daily audit. Why: the post's suggestion for unattended runs, and the audit already weighs repeats.
7. **The bot router (BULLPEN-179) and foreground hand-offs (BULLPEN-176)**: the router should offer specialists, not
   require them, since mandated delegation cost about 55% in the post.

Security boundaries the post might be read to loosen, and that this ticket does not touch: giving Leon a shell or
general Workbench access (his narrow tools enforce Kevin-only authority), dropping the self-deploy gate's own test run
(a deploy gate, not a ritual), and removing hard limits (the post says keep them as backstops). Any of these is a
separate decision for Kevin.
