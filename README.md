# Bullpen

A chief-of-staff agent that orchestrates Kevin's project-level orchestrators.

Persona: **Leon**, the chief of staff Kevin talks to. Bullpen is the project; Leon is its outward face.

Status: **design in progress** — no code yet. Design decisions will land in `docs/`.

## What Bullpen does now

- **Self-deploy through Keg's gate:** `npm run self-deploy` asks Keg to deploy the main commit; routine
  changes ship, protected ones wait for Kevin's tap on keg-stamper. See
  [Self-deploy](docs/OPERATIONS.md#self-deploy).
- **Web UI:** a read-only page open with no login at `https://bullpen.keglab.dev`, on the home network and
  Tailscale only; the chat with Leon needs the sign-in link `/web` sends in Telegram. See
  [Web access](docs/OPERATIONS.md#web-access).
- **Shipped history (private):** `GET /api/history` on the web (same network gate): shipped changes by day and
  four numbers for the last 4 weeks, ids and numbers only, `unknown` where the record cannot say. It answers
  503 until the first build; it rebuilds hourly when read. Definitions are in `src/history/`.
- **Public office snapshot:** feeds the office map at kgeng.dev/bullpen. See
  [Public office snapshot](docs/OPERATIONS.md#public-office-snapshot).
- **Triage:** Tess writes the missing spec for `needs_spec` tickets. See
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
