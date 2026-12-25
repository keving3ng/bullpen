# Bullpen

Bullpen is a personal homelab project, not a product. It is a dispatch service that reads tickets from
Workbench (a task tracker I also run), dispatches Claude Code agents to work on them,
and reports back over Telegram and a web page. The dispatcher has a persona, **Leon**: Leon is who I talk to about dispatch and engineering status,
and Bullpen is the service behind him.

## How it works

- **Dispatch:** Bullpen picks up ready Workbench tickets and starts one Claude Code coordinator per ticket in an
  isolated work directory. The coordinator runs the project's tests and leaves its result on the ticket.
- **Approval gates:** agents do not decide what ships. Routine changes go through; changes to protected projects or
  paths stop and wait for my approval, which I give from my phone. Holds, usage limits and per-run cost caps also
  apply.
- **Self-deploy:** Bullpen deploys itself through Keg, my deployment service, from the main branch. Keg applies the
  same approval gate to Bullpen's own releases.
- **Office UI:** a read-only web page shows an animated low-poly office where Leon, the coordinators and their
  subagents visibly work, so the live state is easy to read at a glance.

The code is TypeScript. Design notes and plans are in `docs/superpowers/`; operating details are in
[docs/OPERATIONS.md](docs/OPERATIONS.md). It is built for one person's setup, so expect to read the code rather
than install it. Licensed under the MIT license (see `LICENSE`).

## What Bullpen does now

- **Self-deploy through Keg's gate:** the release job's `npm run self-deploy` asks Keg to deploy the main commit (runs never deploy); routine
  changes ship, protected ones wait for Kevin's tap on keg-stamper. See
  [Self-deploy](docs/OPERATIONS.md#self-deploy).
- **Web UI:** a read-only page on a private address; the chat with Leon needs a sign-in link sent over Telegram. See
  [Web access](docs/OPERATIONS.md#web-access).
- **Shipped history (private):** `GET /api/history` on the web (same network gate): shipped changes by day and
  four numbers for the last 4 weeks, ids and numbers only, `unknown` where the record cannot say. It answers
  503 until the first build; it rebuilds hourly when read. Definitions are in `src/history/`. The web page shows
  the four numbers as a scoreboard to a signed-in viewer, and the kgeng.dev/world feed sends the same history's
  `{project, day}` pairs, so the city and the scoreboard count the same changes. Its `flow` (BULLPEN-267,
  `src/history/flow.ts`) says where work waits: tickets queued, active, implemented and verified (done, no release
  on record), waiting for release, live (a release id and a passed health check, never a merge alone) and on outside
  waits, now and over 7 and 30 days, with median implementation and release waits. The morning brief's and weekly
  digest's details carry it as "Where work waits", so Leon can answer from it.
- **Public office snapshot:** feeds the office map at kgeng.dev/bullpen. See
  [Public office snapshot](docs/OPERATIONS.md#public-office-snapshot).
- **Triage:** Tess triages `needs_spec` tickets and writes the missing spec; Ready tickets skip triage. See
  [Triage (Tess)](docs/OPERATIONS.md#triage-tess).
- **Ticket holds:** `/hold <TICKET>` and `/release <TICKET>` stop and resume dispatch of one ticket. See
  [Ticket holds](docs/OPERATIONS.md#ticket-holds-bullpen-37).

## Vision (from kickoff, 2026-11-29)

- **Chief of staff (CoS):** one always-available agent Kevin talks to. It acts on his
  behalf: briefs and checks in with project coordinators, adds things to his schedule,
  runs automations.
- **Project orchestrators:** one coordinator per project; each runs its own subagents
  and tasks.
- **Always reachable:** chat with the CoS from a phone (Telegram bot).
- **Automations:** recurring and triggered jobs the CoS owns.
- **Web UI:** simple view of what is going on — conversations, coordinators, tasks,
  schedule, automations.
- **The office:** a low-poly animated office where the CoS, coordinators, and their
  subagents visibly work, so the system's live state is legible at a glance.

## Existing pieces to build on

- **Workbench** (`~/code/workbench`) — tasks, project memory, claims/leases.
- **Keg** (`~/code/jonas-config`) — deployment on Jonas.
- **Hermes** — evaluated and rejected as the CoS.
