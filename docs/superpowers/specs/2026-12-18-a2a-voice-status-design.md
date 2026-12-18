# A2A voice connection for Software Factory (research design)

Ticket: BULLPEN-223. Status: proposal for review. No runtime changes in this document.

## Summary

Expose a read-only A2A endpoint from Bullpen that answers status and pending-decision questions from Workbench state. Codex voice (or any A2A client) calls it over a private connection. Writes (handoffs, dispatches, decisions) are a later phase and reuse Bullpen's existing permission and dispatch paths. The Claude Desktop project and its coordinator are not touched.

## 1. Integration points

**Server side (Bullpen).** Bullpen already runs an HTTP server (`src/app.ts`, `src/health.ts`) with a read-only JSON API under `/api/` (`src/web/api.ts`, `ApiRouter`). It also has a bearer-secret internal surface for bots, `/internal/botkit/*` (`src/web/botkit-routes.ts`), which is the closest precedent for a machine caller. The A2A endpoint should be a new route group next to these, not a change to either.

**Workbench side.** Bullpen already reads Workbench through `createWorkbenchClient` (`src/clients/workbench.ts`): `listTasks(projectId, status)`, `getTask`, comments, blockers, and done-task history. Pending decisions are tasks in `review` with `review_reason=decision` (per the Workbench agent loop). No new Workbench API is needed for phase 1.

**Client side (Codex voice).** Unverified: whether Codex voice can act as an A2A client, or needs a small adapter that speaks A2A to Bullpen and exposes tools to the voice session. The adapter is out of scope for this ticket and must be checked before build.

**Protocol.** Agent2Agent v1.0 (per public sources found 2026-12-18; the exact current minor version is unconfirmed, check a2a-protocol.org before build). Agent card at `/.well-known/agent-card.json`; JSON-RPC 2.0 binding over HTTP(S); requests carry `A2A-Version: 1.0`. Phase 1 needs `message/send` (synchronous) and the task-get operation only. Streaming is not needed for read-only status.

## 2. Skills exposed (phase 1, read-only)

| Skill | Source | Returns |
|---|---|---|
| `status.projects` | Workbench `projects` for active projects | project name, active task count, last activity |
| `status.active` | Workbench tasks, status `active`, per project | id, title, status, priority, claim owner, blocker reason |
| `decisions.pending` | Workbench tasks in `review` with `review_reason=decision` | id, title, the question in `review_question`, options |
| `status.ticket` | `getTask(id)` plus comments | one ticket's state and latest comments |

Each result carries `as_of` (time of the Workbench read) and `source: "workbench"`.

## 3. Source and freshness

- Source of truth is Workbench. Bullpen does not cache task state beyond what `ticket-status-cache.ts` already does; any cache used for A2A must report its age in `as_of`.
- Freshness target: a read that hits Workbench directly, no older than the request. If Workbench is unreachable, return an explicit `unavailable` state with the last known `as_of`, never a guess.
- Live coordinator state (what a running worker is doing right now) comes from Bullpen's own event store (`store/events.ts`), not Workbench. Phase 1 exposes it only as "running / not running" per project to keep the surface small. Unverified: whether that is accurate enough for voice answers.

## 4. Authentication and authorization

- Transport: private network only. Bullpen's existing client gate (`client-gate.ts`, CIDR allowlist) and Host check apply. Do not expose the route on the public Funnel/proxy path. Unverified: the exact network path between Codex voice and Bullpen (same machine, Tailscale, or Jonas). This must be decided before build; the design assumes a reachable private address.
- Identity: a dedicated bearer token for the A2A client, stored in the vault like the botkit secret, scoped to read-only skills. The token is never sent to Workbench or Keg.
- Authorization: phase 1 allows only the four read skills above. Any other skill or method returns a JSON-RPC method-not-found error. No skill reads chat or Kevin's private messages.
- Redaction: all responses pass through the existing redactor, as `/api/` does.
- Audit: each call is written to Bullpen's event log with the client id and skill name.

## 5. Existing work stays undisturbed

- Read-only: phase 1 performs no Workbench writes and starts no coordinator, worker, or Keg job.
- The route is additive. No change to `ApiRouter` routes, the coordinator supervisor, dispatch, or release code.
- The Claude Desktop project keeps its own coordinator and threads. A2A reads do not claim tickets and do not post comments.
- Releases in flight (for example the BULLPEN-176/211/175 reverts on main) are unaffected because phase 1 touches no runtime files until implemented under a separate ticket.

## 6. Later phase: explicit handoffs (design only)

A voice request to act (for example "approve the decision on X") becomes a proposed action, not an execution:

1. The A2A call returns a `proposed_action` with the exact Workbench call, the ticket id, and the required approver.
2. Kevin confirms through an existing channel (the Bullpen web chat under his session, or the decision card). Voice confirmation alone is not enough for irreversible actions; the design assumes the confirmation is a second, out-of-band step. Unverified: whether Kevin wants voice-only confirmation for low-risk actions.
3. Execution goes through the existing permission and dispatch paths: the claim, the dispatch record, and the approval rules in Bullpen. No new permission model.

## 7. Acceptance test (end-to-end, real Workbench status request)

Precondition: Bullpen running with the A2A route enabled on a private address; a test A2A client token; Workbench reachable.

1. Client fetches `/.well-known/agent-card.json` and sees the four skills.
2. Client sends `message/send` for `status.active` with `project=bullpen`.
3. Response includes at least one task that matches a direct Workbench call `GET /api/tasks?project_id=bullpen&status=active` made in the same minute (compare ids and statuses).
4. `as_of` is within 60 seconds of the request.
5. With Workbench stopped or unreachable, the same call returns `unavailable` with a stale `as_of`, not an empty list.
6. A request with an invalid token returns 401; a request for a non-read skill returns method-not-found; neither writes to the event log beyond the audit line.
7. Workbench task state is unchanged after all calls (no claim, comment, or status change).

## 8. Assumptions and open questions

Verified from the repo: the `/api/` read router, the botkit bearer precedent, the Workbench client methods, the client gate.

Unverified:
- Codex voice's A2A client support, and whether an adapter is needed.
- The current A2A minor version and the exact JSON-RPC method names for task retrieval.
- The private network path between Codex voice and Bullpen.
- Whether a `review_reason=decision` task always carries `review_question` with options (check on live data before build).
- Whether live coordinator "running" state is accurate enough for voice answers.

## Build ticket (not filed here)

A follow-up implementation ticket should cover phase 1 only: the agent card route, the four read skills, the token, and the acceptance test in section 7.
