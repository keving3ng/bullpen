# Bullpen

A chief-of-staff agent that orchestrates Kevin's project-level orchestrators.

Persona: **Leon**, the chief of staff Kevin talks to. Bullpen is the project; Leon is its outward face.

Status: **design in progress** — no code yet. Design decisions will land in `docs/`.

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
