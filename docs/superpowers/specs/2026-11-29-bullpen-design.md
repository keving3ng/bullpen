# Bullpen — Design

Date: 2026-11-29 · Status: approved by Kevin 2026-11-29 · Repo: `~/code/bullpen`

## 1. Intent

Bullpen is a **chief-of-staff (CoS) agent, presented to Kevin as the persona "Leon", that orchestrates project-level coordinator agents** across Kevin's homelab code and services. Kevin talks only to the CoS (Telegram, plus a small web UI). The CoS turns his directives into work, dispatches project coordinators, runs scheduled automations, and reports back in plain language.

The deeper goal is a **software factory**: agents pick up approved work asynchronously (especially overnight) and use Kevin's Claude 5-hour usage windows that would otherwise go unused. Kevin is the human in the loop **only at the directive level, forever**. He never reads PRs or code.

**Why build instead of adopting:** Kevin tried Hermes and found it too heavy. He was shaving a general-purpose framework down to his use case instead of building up. Bullpen must stay slim, fully understood, and customizable by adding plain code.

**Why the office:** the live office visualization is how Kevin understands what the system is doing. It is a primary interface, not decoration.

## 2. Goals, non-goals, anti-goals

**Goals**
- One always-reachable CoS via Telegram.
- Coordinators (one per project) that take Workbench tickets from Ready through to Done, including deployment.
- A heartbeat and cron jobs so work happens without Kevin prompting it.
- Usage pacing against Claude's 5-hour windows, so overnight work spends the budget the daytime doesn't use.
- A simple web UI built around an isometric low-poly office with anthropomorphic agents.
- A full audit trail: every action traces back to a directive from Kevin.

**Non-goals (for now)**
- Personal assistant scope: no calendar, email or life admin. Scope is code and services on the homelab only.
- Reading or reviewing code as a human workflow.
- Multi-user support.

**Anti-goals** (it fails if any of these happen, even if it technically works)
- Hermes-style bloat: plugin systems, provider abstractions, or settings for hypothetical use cases.
- An office that is decoration and doesn't reflect the real event log.
- Agents changing live services without a traceable directive from Kevin.
- Secrets handled ad hoc, outside the vault.

## 3. Dependencies and build order

These are three separate projects, built in this order:

1. **Vault: OpenBao on Jonas** (separate project, owned by `jonas-config` and Keg). It is a prerequisite. Bullpen needs it for the Telegram bot token, the Claude credentials on Jonas, GitHub tokens and Workbench credentials. It has its own design doc. Decided so far:
   - OpenBao, not Infisical. Infisical's rotation, audit log and dynamic secrets are paid enterprise features; OpenBao is MPL-2.0 and includes them.
   - Static-seal auto-unseal from a key file on Jonas.
   - Bullpen gets narrow policies only: never the root token or the unseal keys.
   - Bullpen's cron owns provider-specific rotation scripts.
2. **Bullpen** (this doc).
3. **Review swarm** (separate service, later). It is a bot code-review service triggered automatically when a PR opens, and it runs feedback rounds until merge. **Until it exists, coordinators push directly to main. There are no PRs.** When it ships, coordinators switch to a PR workflow.

Existing systems Bullpen builds on:
- **Workbench** (`~/code/workbench`, https://workbench.keglab.dev): the task queue, project memory, claims and leases. Bullpen does not duplicate task state.
- **Keg** (`jonas-config/scripts/keg`): all builds, deploys and health checks. Bullpen deploys through Keg; it never touches Docker directly.
- **Jonas**: the runtime host. Bullpen runs there so it is up when Kevin's Mac is closed.

## 4. Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| **A. One TypeScript service** containing the Telegram bot, the CoS on the Claude Agent SDK, the scheduler, a SQLite event log and the web UI with three.js; coordinators run as headless `claude -p` subprocesses | One language end to end; the TS Agent SDK is first-class; matches keg-discord and overpour. Bullpen owns process supervision. | **Chosen by Kevin** |
| B. A Python service plus a separate frontend | Matches Workbench, but two languages and builds and more moving parts | Rejected |
| C. Built on Claude Code itself (channels plugin as the CoS, Claude Code sessions as coordinators) | Least code, but the core loop rests on a harness and preview feature Kevin can't shape. Works against "control, customizability, slim". | Rejected |

Chat channel: **Telegram** (free, Bot API long-polling, so no public URL is needed on Jonas). Chosen over Discord at Kevin's request. Access is locked to Kevin's Telegram user ID.

## 5. Architecture

```
 Kevin ──Telegram──┐            ┌── Web UI (office + panels), private via Caddy/keglab.dev
                   ▼            ▼
              ┌─────────── Bullpen (one Node/TS process on Jonas) ───────────┐
              │  Telegram adapter   HTTP/WebSocket server (UI + event stream) │
              │  Chief of Staff (Agent SDK, small tool set)                   │
              │  Scheduler: heartbeat + cron jobs                             │
              │  Dispatcher + usage pacer                                     │
              │  Coordinator supervisor (spawns/monitors `claude -p`)         │
              │  SQLite: events, conversations, directives, jobs, runs        │
              └───────┬──────────────┬──────────────┬─────────────┬───────────┘
                      ▼              ▼              ▼             ▼
                 Workbench API     Keg API      OpenBao      git worktrees
                 (tickets)         (deploy)     (secrets)    (per ticket, on Jonas)
```

### 5.1 Chief of Staff
- A long-lived conversational agent built with the Claude Agent SDK (TypeScript).
- It has a **small, explicit set of tools**, each a plain TS function. Initial set:
  - `create_ticket` / `update_ticket` / `list_queue` (Workbench)
  - `dispatch(project, ticket)` / `message_coordinator` / `stop_coordinator`
  - `create_job` / `update_job` / `list_jobs` (cron)
  - `create_directive` / `list_directives` (standing rules)
  - `service_status` (Keg)
  - `usage_status`
  - `ask_kevin` (sends a Telegram question and blocks that line of work until he answers)
- New abilities are added by writing a new function. There is no plugin system.
- The CoS never writes code itself; coordinators do.

### 5.2 Coordinators
- One per project, run as a **headless Claude Code process** (`claude -p`, streaming JSON output) inside a per-ticket **git worktree** of the project's repo on Jonas. The project's own `CLAUDE.md` / `AGENTS.md` govern how it works. Coordinators may spawn their own subagents.
- **Concurrency: at most one active coordinator per repo** (Builder's call, flagged). This avoids push races while coordinators commit straight to main.
- Ticket lifecycle in the pre-review-swarm era:
  1. claim the ticket in Workbench
  2. work in the worktree
  3. run the tests
  4. rebase onto main and push to main
  5. deploy via Keg
  6. verify health
  7. record the evidence on the ticket
  8. mark it Done

  On failure it retries per policy, then parks the ticket as Blocked with a plain-language reason for the CoS.
- The supervisor parses the stream output into events (tool use, subagent start and stop, test runs, commits, deploys) for the event log and the office.

### 5.3 Directives (the authority model)
Every unit of work must trace to a **directive**:
- **Direct:** something Kevin said to the CoS ("add CSV export to kwant").
- **Standing rule:** a durable rule Kevin created, e.g. "fix defects we identify automatically", or "keep dependencies patched on low-risk projects".

Tickets carry a `directive_id`. The dispatcher refuses work with no directive.

**Autonomy policy.** With a directive, coordinators may change code and deploy to existing services at any hour. The CoS **asks Kevin first** (via `ask_kevin`) when:

| Case | Example |
|---|---|
| F: Ambiguous directive | "make kwant faster": page load or price sync? |
| G: New infrastructure or money | a new database container, a paid service, a new domain |
| H: Irreversible or destructive | dropping a table, deleting data, deleting a repo |
| I: Budget conflict | the window runs out with work left: pause until reset, or stop? |
| J: Work with no directive | a Node 18→22 upgrade that no rule covers |

### 5.4 Scheduler: heartbeat and cron
Inspired by OpenClaw's heartbeat and Hermes's cron flow, kept minimal.
- **Heartbeat** (every N minutes, configurable, default 30): the CoS wakes with a fixed checklist:
  1. Workbench Ready queue
  2. running and stuck coordinators
  3. usage budget
  4. Keg health of managed services
  5. secret age

  It decides whether to dispatch, escalate, or do nothing. **A heartbeat that finds nothing produces no message.**
- **Cron jobs:** named jobs Kevin creates in plain language through the CoS. They are stored as `(schedule, prompt, delivery)`, and each run gets a fresh CoS turn. Seed jobs:
  - 8am morning brief
  - Sunday weekly digest
  - an overnight batch window (e.g. 11pm–7am, when dispatch is aggressive)
- **Rotation jobs** (after the vault exists): a cron job checks secret ages and runs small provider-specific rotation scripts, which write the new value to OpenBao and trigger a Keg redeploy.

### 5.5 Usage pacing
- Coordinators and the CoS consume Kevin's Claude usage. The pacer keeps a **daytime reserve** (Builder's call: e.g. cap overnight-style dispatch during 9am–11pm so Kevin keeps headroom for interactive use) and **spends aggressively overnight**.
- When a run hits the usage limit, the pacer records the reset time from the error or event, pauses dispatch, and resumes after the reset. Those are the coffee-machine moments in the office.
- **Open (builder must verify):** whether remaining 5-hour-window usage can be read ahead of time (e.g. a rate-limit event in the Agent SDK or `claude` stream output). If it can't, pacing is purely reactive, as above.

### 5.6 Messaging policy (what Kevin hears)
Kevin picked A, C, D, E, F, G, H, I and J from the example set. Interpretation (Builder's call, since A and C overlap):
- **Scheduled:** the morning brief (A, 8am) and the weekly digest (D, Sunday).
- **Between those: exceptions only** (C): failures that need him, stuck work, and rollbacks that didn't self-heal. **No per-ticket success pings.**
- **Noticed things** (E): a standing rule fired and work started.
- **Questions** (F–J): per the autonomy table.
- Everything else lives in the web UI.

Example morning brief:
> Overnight: 6 tickets done, 1 stuck. overpour: offline sync fix deployed, health OK. kwant: 3 dashboard tickets deployed. matchamap: map pin bug stuck after 3 tries (test env missing D1 binding), parked. Usage: 82% of overnight budget. Queue: 9 Ready.

### 5.7 Event log
- An append-only SQLite table: `(id, ts, actor, kind, project, ticket, directive, payload)`.
  - `actor` is the CoS, a coordinator or a subagent.
  - `kind` covers: message, dispatch, tool_use, subagent_start/stop, test, commit, push, deploy, health, stuck, usage_pause, ask, answer, and so on.
- It is the single source for the web UI panels and the office animation. Pushed to the browser over WebSocket; the browser replays recent history on load.

### 5.8 Web UI
Served by Bullpen and private behind the existing Caddy and `keglab.dev` route via Keg. Layout (Builder's call; Kevin hasn't reviewed it yet):

```
┌────────────────────────────────────────────┬──────────────────────┐
│                                            │ Chat with CoS        │
│          ISOMETRIC OFFICE (three.js)       │ (mirrors Telegram)   │
│                                            ├──────────────────────┤
│                                            │ Now / recent events  │
│                                            │ (what's animating)   │
├────────────────────────────────────────────┴──────────────────────┤
│ Tabs: Coordinators · Queue (Workbench) · Directives · Jobs ·       │
│       Usage · Services (Keg health)                                │
└───────────────────────────────────────────────────────────────────┘
```

Clicking an agent in the office shows what it is doing (its ticket and last few events).

### 5.9 The office
The approved look is `docs/superpowers/specs/assets/office-v2-mockup.html` (an SVG sketch of the feel).
- An **isometric low-poly room** rendered with three.js.
  - Agents are **anthropomorphic low-detail human figures**: faceted bodies and hexagonal heads, coloured by project.
  - The CoS wears gold and has a central office.
  - Each project has a pod with a desk.
  - Coordinators are full-size; subagents are smaller and appear and disappear as they start and stop.
  - A wall whiteboard shows the queue.
- **Animations are driven locally in the browser from the event log.** They represent what happened recently and what is happening now; they are not a real-time simulation. Initial mapping (Builder's call, extendable):

| Event | Motion |
|---|---|
| dispatch | CoS walks a ticket to the project pod |
| coordinator/subagent working | typing at a desk |
| deploy + health OK | jump or celebrate |
| idle with an empty queue | asleep at the desk (zzz) |
| finished, waiting | stretch |
| stuck | head scratch with a red "?" |
| rollback | facepalm |
| ask_kevin | walks to a phone |
| usage_pause | office dims; everyone at the coffee machine |
| idle filler | bob, look around, wander |

### 5.10 Claude auth and cost (decided 2026-11-29)
- **Kevin decided: everything runs on his Claude subscription.** Leon uses the Agent SDK, which runs the real Claude Code binary, and coordinators use `claude -p`. Both are signed in with Kevin's plan via `claude setup-token`.
  - Per Anthropic's Help Center (Oct 30, 2026), Agent SDK and `claude -p` usage under plan sign-in "draw from your subscription limits".
  - This is the same mechanism as Hermes's official `claude-subscription-directsdk` plugin: it calls the real Claude Code and never spoofs Claude Code's identity against the raw API. That spoofing is what got OpenClaw-style OAuth reuse blocked in 2026. **Bullpen never calls the Messages API with subscription OAuth tokens.**
- **Overflow pool.** The Max plan's $100/month API credit lives in a linked Console org and is used via an API key from that org. Bullpen can switch a run to that key when the subscription window is exhausted and a directive is marked urgent. Auto-reload stays off, so requests simply stop when the credits are gone and no surprise bill is possible.
- **No OpenRouter by default.** It charges the same Claude token prices plus a 5.5% fee on credit purchases, so it only saves money by swapping in non-Claude models, which Claude Code isn't tuned for. It stays an emergency option.
- **Cost projection**, if the same load were paid at API rates (Opus 5.5: $4 in / $20 out, $0.20 cache read). These are rough estimates by Claude, not measurements:

| Load | Assumption | Opus 5.5 / month | Sonnet 5.5 / month |
|---|---|---|---|
| Leon chat | ~20 exchanges/day at ~$0.10 | ~$60 | ~$30 |
| Leon heartbeat | checklist runs in code; model only wakes when something changed (~10/day at ~$0.05) | ~$15 | ~$8 |
| Briefs and digests | 1/day plus 1/week | ~$5 | ~$3 |
| Coordinators | ~6 tickets/night × 30 nights at ~$3/ticket (range $1–10) | ~$540 (range $180–1,800) | ~$270 |
| **Total** | | **~$620/mo** | **~$310/mo** |

  So the $100 credit can carry Leon alone, but not the factory. The subscription caps the factory by usage windows, not dollars, which is the point of the design. Leon's heartbeat checks run in plain code first and only wake the model when something changed (Builder's call).

### 5.11 Day-one projects (Claude's pick, delegated by Kevin)
- **overpour** and **vivisualizer**: both already deploy through Keg (`keg.json`) on Jonas, and both are low-risk personal services.
- **Workbench is excluded**, so the factory never deploys its own queue.
- More projects get added once morning briefs look healthy for a week or two.

## 6. Security
- The Docker socket is never mounted into Bullpen or the coordinators. Deploys go through Keg's narrow API with a service-scoped credential.
- Secrets come from OpenBao at runtime under narrow per-component policies. Agents never see or log raw secret values, and the event log redacts them.
- The Telegram bot only accepts messages from Kevin's user ID.
- The web UI is private (LAN or Tailscale route via Caddy), behind auth consistent with the other keglab services.

## 7. Open questions for the builder to verify
1. ~~Auth and billing~~: decided, see §5.10.
2. Whether remaining usage in the 5-hour window can be read in advance (§5.5).
3. Exactly how the Workbench and Keg APIs are used. Read the Keg–Workbench contract at `~/code/jonas-config/docs/KEG-WORKBENCH-CONTRACT.md`.

## 7a. Settled after the builder check

The first group of answers comes from the existing systems:
- **Keg and Workbench are HTTP APIs.** Keg has a bearer-token HTTP API on Jonas (`https://keg-config.keglab.dev`) with service-scoped credentials. Restricted workers can deploy, read logs, jobs and releases, and request changes for their own service, but cannot read secrets or change infra config. Workbench has a JSON REST API. Bullpen is a thin HTTP client to both and never shells out to Docker.
- **Rollback is Keg's.** Keg restores the old app when a replacement fails its health check, and it has an explicit `rollback RELEASE_ID`. "A rollback that didn't self-heal" means Keg's automatic restore failed or the restored version is also unhealthy. The coordinator then escalates; it does not invent its own rollback.

The rest are Claude's calls. Kevin can override any of them:
- **Deploy method per project.** Coordinators deploy through the project's documented owner, as `~/code/CLAUDE.md` already requires: Keg for Jonas services, Cloudflare for Cloudflare projects (e.g. matchamap, kgeng.dev, jem), CI where that is the route. Bullpen keeps a small per-project table of `(repo, deploy_method, health_check)`. A project without a documented deploy route is code-only until one exists.
- **The vault comes first.** There is no interim secret store. Bullpen reads every secret through one `getSecret()` module backed by OpenBao.
- **Credentials on Jonas.**
  - Claude Code login: a long-lived token from `claude setup-token`, stored in OpenBao and injected as an env var. There is no interactive login on the server.
  - Git: a GitHub token, scoped to the in-scope repos, from OpenBao.
  - Repos are cloned into a persistent `/data/repos` volume, with per-ticket worktrees beside them.
- **CoS conversation model.**
  - One persistent CoS conversation shared by Telegram and web chat, with server-side compaction when it grows long.
  - Heartbeat and cron runs are separate short CoS turns, which get a compact state summary built from SQLite (directives, open tickets, recent events).
  - Durable facts go to Workbench memory, not a new store.
- **Directives.**
  - Bullpen keeps a `directives` table and a `ticket_directive` mapping, and tags Workbench tickets with a `directive:<id>` label for visibility. This needs no Workbench schema change.
  - Standing rules are matched by the CoS's judgement and recorded as an event, so every match is auditable.
  - **Tickets already Ready at launch count as authorised.** Kevin moving a ticket to Ready is itself a directive; it's seeded as directive #0, "work the Ready queue".
- **Web UI auth.** Same pattern as `keg-config`: authenticated private Caddy HTTPS on `keglab.dev`, LAN or Tailscale only. The chat tab carries the same authority as Telegram, so it sits behind the same auth.

## 8. Left to the builder
- Internal module layout, SQLite schema details, the WebSocket protocol, three.js scene structure and asset approach (procedural low-poly meshes preferred over imported models).
- Retry counts and backoff.
- Heartbeat interval tuning.
- The exact daytime reserve numbers.
- The test strategy, following Kevin's conventions: TypeScript strict mode, no `any`, small functions, and explicit return types.
