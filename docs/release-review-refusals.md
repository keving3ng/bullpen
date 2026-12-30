# Release review refusals: what is needless, and what to do (BULLPEN-431)

Measured on 28 December 2026 at main `a8ddc1a5c`, and checked again on 30 December against the releases since (see
"What happened next"). No runtime code changed, and nothing about what blocks a release changed.

## Recommendation

**When a change loosens a rule, ask Kevin for the approval as a ticket question in Telegram, never only in a laptop
chat. Leave the release gate as it is.**

Since BULLPEN-652 the reviewer accepts one thing as Kevin's approval: a decision Workbench recorded. Bullpen records one
when Kevin answers a ticket question in Telegram. A yes given to an agent in a laptop chat is not recorded, so the
reviewer can still refuse the change.

The rule to add to the shared agent instructions, word for word:

> Before merging a Bullpen change that loosens an approval, login, access or secret rule, ask Kevin for the yes as a
> question on its ticket, so his Telegram answer is recorded there. A yes in a chat does not count for the release
> review. Never record an approval on his behalf.

- **If Kevin says yes:** that text is added. He gets one extra tap for each such change, and the release review can see
  it.
- **If Kevin says no:** nothing changes. Changes he approved in a chat can still be refused at release.
- **Either way:** the release gate stays as it is. The rule lets nothing new through.

This follows the earlier recommendation on the ticket, to show the reviewer only the decisions Workbench recorded.
BULLPEN-652 built that. What is missing is the recorded decision itself.

**Check first that recording works.** No decision has been recorded yet, so the recorder is not proven live. Kevin's
answer to this ticket's own question is the test: it should appear in the `decisions` of BULLPEN-431. If it does not,
fix the recorder before adding the rule.

## What happened next (28 to 30 December)

The recorder and the reviewer's rule went live together at `2a8c1f8634` on 28 December, 18:56 UTC. From then until
30 December, 11:00 UTC, going by the notes on the tickets:

| What | Count |
| --- | --- |
| Releases that went live | 9 |
| Releases the reviewer refused | 1 (BULLPEN-715) |
| Releases refused because tests failed | 2 |
| Tickets with a recorded decision | 0 of 814 Bullpen tickets, 0 of 396 recently changed tickets in other projects |
| Notes of a Telegram answer to a Bullpen ticket question | 0 (47 before) |

The one refusal is the case this report describes. The ticket says Kevin typed his approval and another agent relayed
it. The reviewer refused the change because "no decision of his is recorded, only the ticket's account of a relayed
message".

The change then went live about two hours later, at `10d961664c`. The file the reviewer objected to had not changed, and
no decision had been recorded. So a refusal of this kind is also not a dependable stop: another review of the same code
can pass it. The tickets do not show whether Kevin tapped to approve that release.

## What today's reviewer does with past refusals

The release job filed 14 "blocked twice" tickets between 21 and 24 December, when every important finding blocked. I
rebuilt the part of each refused release that held the finding and gave it to today's reviewer twice: 13 prompts, 26
runs. I also traced each finding at the refused commit.

| Finding | Tickets | Today |
| --- | --- | --- |
| Real bug (6) | 296 | Blocks, 2 of 2 runs |
| | 312, 333, 436 | Reported, does not block |
| | 357 | Reported as minor in 1 of 2 runs |
| | 306 | Not reported in 2 runs |
| False alarm (8) | 396 | Blocks, 1 of 2 runs: no recorded approval |
| | 449 | Does not block, but asks for Kevin's tap, 2 of 2 runs |
| | 334, 356, 358, 414, 415, 448 | Do not block |

- The looser rule of 24 December (BULLPEN-201, BULLPEN-210) already removed most needless refusals. An earlier count on
  the ticket found 7 of 13 release starts blocked before it and 2 of 35 after.
- The price is that most real bugs the strict rule stopped now ship. The ones the reviewer reports get a follow-up
  ticket. That was Kevin's choice, and this report does not reopen it.
- The same code still gets different answers: 4 of the 13 prompts blocked in one run and passed in the other.
- BULLPEN-358 was recorded as a real bug that had been fixed. It was not: at the refused commit `staleWaitsOrReport` in
  `src/app.ts` already caught the error, and the commit named as its fix (`37c8d64`) does not touch the brief.

## The ideas tested

**Record the approval: works.** I took two refused changes that Kevin had approved, and added one decision to the
prompt. The wording was rebuilt from the approvals noted on BULLPEN-396 and BULLPEN-326.

| Decision shown | Runs | Approval finding blocks |
| --- | --- | --- |
| The one that approves the change | 6 | 0 |
| An unrelated one on the same ticket | 6 | 6 |

**A second check that must disprove a finding: accurate, but not worth adding now.** An independent agent with
read-only tools checked each finding twice against the whole repository. A "disproved" had to quote lines that exist.

| Findings checked | Proved | Disproved | Undecided |
| --- | --- | --- | --- |
| 6 real bugs from the old refusals | 6 | 0 | 0 |
| 8 false alarms from the old refusals | 2 (356, 415) | 2 (358, 414) | 4 |
| 13 different findings that block today | 5 | 0 | 8 |

It never cleared a real bug, and both runs agreed on all 27 findings. But it would clear none of what blocks today. The
8 undecided ones ask whether a change was approved or wanted, and code cannot answer that. A check took about 13 seconds
and $0.28 at list price; one review prompt cost about $0.91.

**Review each change before it reaches main: not supported.** An earlier trial on the ticket ran the reviewer on the
commits that introduced 8 findings then labelled real, and it caught 2. I did not repeat it.

## Limits

- The counts for 28 to 30 December come from ticket notes, so a release that left no note is missing.
- The set is small, and two runs show that answers vary without measuring how often.
- Ticket text is today's, not what it was on the day. Only the part of each release that held the finding was replayed,
  so other parts could have blocked too.
- Blocks that name a real rule change, such as BULLPEN-395, are correct until an approval is recorded. They are not
  counted as false alarms.

## When to look again

Look again if a release is refused on a finding about code, not approval, that turns out to be wrong. That is the case
the second check handles, and it would then be worth building.
