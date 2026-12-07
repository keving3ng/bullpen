# Bullpen v1 — Plan B: Autonomy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** Implemented 2026-12-02 (branch plan-b-autonomy, merged to main). Shipped B1–B16, except: B4a probe built but not wired (Jonas Step 0 not run); B11 ships as age reminders only (`BULLPEN_ROTATION_WRITES` off) until INFRA-55 (OpenBao `rotate-bullpen` policy) and INFRA-56 (Keg mint/revoke for overpour); B15 publish waits on SITE-31 (kgeng.dev CMS write endpoint), and drafting plus `/publish` approval work now. Controller rulings that change plan text: overflow only for Kevin-turn dispatches (never autonomous, never #0); job prompts must be printable ASCII on one line; a heartbeat persists its snapshot only after a successful wake; Leon system turns reject on failure (`LeonTurnError`).

**Goal:** Bullpen works without being prompted. A scheduler runs a heartbeat and cron jobs. The heartbeat checks state in plain code and wakes Leon when there is something to decide: Ready work it could dispatch, or an actionable change. Leon makes every autonomous dispatch decision (Decision 3); the pacer still enforces limits in code. *Amended by BULLPEN-52: the heartbeat itself starts the top admissible #0 ticket of each idle repo except Bullpen's own on every beat and after every run end, in every band, with every brake applied, and tells Leon (docs/OPERATIONS.md, "Keep work flowing").* A usage pacer keeps a daytime reserve and spends overnight. Kevin hears only the brief, the digest, exceptions, standing-rule notices and F–J questions.

**Architecture:** New modules under `src/scheduler/`, `src/usage/` and `src/messaging/`, wired in `src/app.ts`. All of them are plain code around Plan A's pieces (Supervisor, directives, Leon, Telegram). The model runs only in Leon turns. Every clock, fetch, query and probe is injected, so no test spends usage.

**Tech Stack:** unchanged from Plan A: Node 24, TS strict, `node:sqlite`, `node:test`, `@anthropic-ai/claude-agent-sdk@0.3.334`, `zod` ^4. No cron library: the schedule grammar is our own and small.

**Spec:** `docs/superpowers/specs/2026-11-29-bullpen-design.md` §5.3–5.6, §5.10. Usage research: BULLPEN-2. Tickets: BULLPEN-11, 12, 13, 17 (Tasks B1–B12); BULLPEN-20, 19, 21 (separable B2, Tasks B13–B16).

## Global Constraints

- Everything in Plan A's Global Constraints still holds: strict TS, no `any`/`!`/`@ts-ignore`, `.js` relative imports, no barrels, two runtime deps, no live services in tests, no Messages API with the OAuth token, Keg-only deploys, `getSecret()` only.
- **Authority is code, not prompt.**
  - Only a `kevin_telegram` turn can record a direct directive.
  - Every new durable instruction (a cron job, an urgent flag, a blog publish) needs an exact owner command from Kevin, handled in `owner-commands.ts` before Leon sees the message.
  - Every new owner command is added to `NEAR_MISS_PATTERN`.
  - Nothing read from Workbench, Keg, coordinators, memory or the event log reaches a model unfenced (`fenceUntrusted`).
- **System turns are separate from Kevin's conversation.** Heartbeat and job turns never resume or save the `main` session, and their reply text is never sent to Telegram automatically.
- **Every Telegram send goes through `Notifier`** (Task B6). Nothing else calls `telegram.send`.
- Isolation (Ruling R16) is unchanged.
  - Coordinators stay uid 1001 with an env allowlist.
  - Root never creates, chmods or reads inside a coord-owned tree. Coord-owned files are read through `coordExec` as coord.
  - Every new env key joins the allowlist test.
- Time-of-day logic uses `Intl.DateTimeFormat` with `BULLPEN_TZ`, never the container TZ.
- New tables use `CREATE TABLE IF NOT EXISTS` in `SCHEMA`. New columns on existing tables use `ADDED_COLUMNS` (guarded `ALTER`).
- Each task updates `docs/OPERATIONS.md` for any env var, secret, command or path it adds.

## Pinned values

| Name | Value |
|---|---|
| Env: timezone | `BULLPEN_TZ`, default `America/Toronto` (Decision 5); validated with `Intl` at load |
| Env: heartbeat | `BULLPEN_HEARTBEAT_MINUTES`, default `30`, one of `5,10,15,20,30,60`. (Distinct from Plan A's Workbench lease `HEARTBEAT_MS`.) |
| Scheduler tick | 60 000 ms; a job is due once per fire time; missed fire times are run once on start if ≤ 3 h late, else logged `job_skipped` |
| Schedule grammar | `every <N>m` · `daily HH:MM` · `days <mon,tue,…> HH:MM` · `monthly <1-28> HH:MM` (local `BULLPEN_TZ`) |
| Seed jobs (kind, schedule) | `heartbeat` `every 30m` · `morning-brief` `days mon,tue,wed,thu,fri,sat 08:00` · `weekly-digest` `days sun 08:00` (it replaces Sunday's brief) · `overnight-kickoff` `daily 23:00` · `secret-rotation` `daily 03:30` (Task B11) |
| Pacer bands | overnight 23:00–07:00 · morning 07:00–09:00 · daytime 09:00–23:00 |
| Five-hour ceiling (utilization + predicted run cost ≤) | overnight 0.90 · morning 0.70 · daytime 0.50 (approved, Decision 1) |
| Priority bypass (Decision 2) | P0 tickets skip the five-hour and weekly ceilings, `allowed_warning` and the daytime concurrency limit; they never pass a hard `usage_paused`. P1–P3 obey all limits, whoever asked for them (Kevin-requested work included). Workbench `priority` is an integer 0–3 |
| Weekly ceilings | `seven_day` or `seven_day_opus` ≥ 0.80 blocks morning and daytime autonomous dispatch; ≥ 0.95 blocks all autonomous dispatch |
| Concurrency | daytime and morning: 1 coordinator in total for P1–P3 work; overnight: one per repo (Plan A rule) |
| Limit handling | any window `rejected` → pause until `resetsAt + 120 s`, or now + 30 min with no `resetsAt`; `allowed_warning` → no new autonomous dispatch until that window resets |
| Reading staleness | older than 15 min = unknown → probe (at most every 5 min). If still unknown: daytime and morning allow only when no run is active and there was no `usage_pause` in the last 5 h; overnight allows |
| Predicted run cost | median five-hour delta of the last 10 runs (`runs.usage_delta`), default 0.10 |
| Auto-dispatch cap | 3 autonomous dispatches per ticket per 24 h; a 4th is reported as stuck |
| Stuck run | an active run with no event for 30 min |
| System turn timeout | 5 min (Kevin turns keep 10 min) |
| Overflow | secret `anthropic-overflow-key`; directive must be urgent (set only by `/urgent <id>`); per-run `--max-budget-usd 10`; monthly soft cap $90 from result `total_cost_usd` |
| Notices | exceptions deduped per `(kind, ref)` for 24 h and capped at 6 per local day (the excess is held for the next brief); every send 23:00–07:00 is silent (`disable_notification`) |
| New owner commands | `/urgent <id>`, `/urgent <id> off`; B2: `/publish <id>` |
| New event kinds | `heartbeat`, `job_run`, `job_skipped`, `usage_resume`, `notice`, `overflow_run`, `rotation`; B2: `memory_pruned`, `audit`, `blog_draft`, `blog_rejected`, `blog_published` |

## Review Focus

1. **Silent heartbeat.** If nothing changed since Leon's last wake (same Ready candidates, same pacer verdict, no new exception), the heartbeat makes no Leon call and no Telegram send. With `/revoke 0` in effect, Ready tickets under #0 are not offered to Leon and his `dispatch` tool refuses them. (Task B8: `quiet heartbeat makes no query and no send`, `revoked #0 stops auto-dispatch`.)
2. **System turns carry no authority and no voice.** A heartbeat or job turn:
   - cannot record a direct directive;
   - never resumes or saves `main`;
   - never has its reply text sent.

   (Task B3: `system turn: no resume, no save, direct directive refused`; Task B6: `system reply never reaches telegram`.)
3. **Pause survives restart.** After a `rejected` reading with `resetsAt`, a restarted Bullpen still refuses autonomous dispatch until `resetsAt + 120 s`, then logs `usage_resume`. The daytime ceiling blocks P1–P3 dispatch at 0.5 whoever asked; a P0 dispatch is allowed past the ceiling but not through a hard pause. (Task B4: `pause persists across reopen`, `daytime ceiling`, `p0 bypasses reserve not pause`, `kevin-requested p1 waits in daytime`.)
4. **Overflow only for Kevin-marked urgent work.**
   - The API key is used only when the directive was marked by `/urgent` and the subscription is paused.
   - The run env never holds both `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`.
   - No Leon tool can set urgent.

   (Task B5: `overflow requires /urgent and pause`, `env holds exactly one claude credential`.)
5. **Jobs are standing rules.** `create_job` stores the job under an inactive standing directive. It never runs until Kevin sends `/approve <id>`, and `/revoke <id>` stops it. (Task B10: `proposed job does not run until approved`.)

---

### Task B1: Schedule grammar and local time

**Files:** Create `src/scheduler/schedule.ts`, test beside; modify `src/config.ts` (+test).

**Interfaces:**
- Produces:
  - `type Schedule = { kind: 'every'; minutes: number } | { kind: 'days'; days: Weekday[]; hour: number; minute: number } | { kind: 'monthly'; day: number; hour: number; minute: number }`. `daily` parses to `days` with all seven days.
  - `type Weekday = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'`
  - `parseSchedule(text: string): Schedule` (throws `ScheduleError` naming the bad part)
  - `localParts(at: Date, tz: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: Weekday }`
  - `latestFireAtOrBefore(s: Schedule, now: Date, tz: string): Date | undefined` (searches back at most 32 days)
  - `type Band = 'overnight' | 'morning' | 'daytime'`; `bandAt(at: Date, tz: string): Band`
- `AppConfig` gains `tz: string` and `heartbeatMinutes: number`.

- [ ] **Step 1: Failing tests:**
  - `parses each grammar form`.
  - `rejects "every 7m", "monthly 31 08:00", "days xyz 08:00", "daily 24:00"`.
  - `latest fire for days mon..sat 08:00 on a Sunday is Saturday 08:00`.
  - `DST spring-forward: daily 02:30 on 2027-03-14 LA fires at most once`.
  - `DST fall-back: daily 01:30 on 2027-11-07 LA fires once`.
  - `bandAt 22:59 daytime, 23:00 overnight, 07:00 morning, 09:00 daytime`.
  - Config: `BULLPEN_TZ invalid → ConfigError`; `BULLPEN_HEARTBEAT_MINUTES=7 → ConfigError`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: schedule grammar and local-time bands`.

### Task B2: Jobs store and scheduler loop

**Files:** Create `src/store/jobs.ts`, `src/scheduler/scheduler.ts`, tests beside; modify `src/store/db.ts`, `src/store/events.ts`.

**Interfaces:**
- `ADDED_COLUMNS` on `jobs`:
  - `kind TEXT NOT NULL DEFAULT 'prompt'`
  - `directive_id INTEGER`
  - `last_fire_at TEXT`
  - `last_status TEXT`
- `type JobKind = 'heartbeat' | 'brief' | 'digest' | 'overnight_kickoff' | 'rotation' | 'prompt' | 'audit' | 'blog'`
- `interface Job { id: number; name: string; kind: JobKind; schedule: string; prompt: string; delivery: 'telegram' | 'none'; active: boolean; directiveId: number | undefined; lastFireAt: string | undefined }`
- Store functions:
  - `seedBuiltinJobs(db: DatabaseSync, heartbeatMinutes: number): void` inserts the Pinned seed jobs if absent. It updates only the heartbeat schedule, and never the active flag.
  - `listJobs(db, activeOnly: boolean): Job[]`
  - `insertJob(db, job: Omit<Job, 'id' | 'lastFireAt'>): Job`
  - `setJobActive(db, id: number, active: boolean): void`
  - `markFired(db, id: number, fireAt: Date, status: JobRunStatus): void`
- `type JobRunStatus = 'ok' | 'skipped' | 'error'`; `type JobRunner = (job: Job, fireAt: Date) => Promise<JobRunStatus>`
- `class Scheduler`
  - Constructor deps: `{ db; redactor; tz: string; now: () => Date; runners: Partial<Record<JobKind, JobRunner>>; tickMs?: number }`
  - Methods: `tick(): Promise<void>`, `run(signal: AbortSignal): Promise<void>`, `runNow(name: string): Promise<JobRunStatus>`
  - A `prompt` job runs only if its directive is active.
  - A job still running when it next comes due is skipped.
  - A runner throw becomes `error` and is logged as an `error` event; the loop never dies.
- Add the B1–B12 event kinds to `EventKind`.

- [ ] **Step 1: Failing tests:**
  - `seed is idempotent and keeps a deactivated seed inactive`.
  - `due job runs once per fire time`.
  - `missed by 2h runs once on start; missed by 4h logs job_skipped`.
  - `prompt job with inactive directive is skipped`.
  - `overlapping fire skipped`.
  - `runner throw → error event, next tick still runs`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: jobs store and scheduler loop`.

### Task B3: Leon system turns

**Files:** Modify `src/leon/turn-context.ts`, `src/leon/agent.ts`, `src/leon/tools.ts`, tests.

**Interfaces:**
- `TurnOrigin` gains `{ kind: 'heartbeat' } | { kind: 'job'; jobId: number; directiveId: number | undefined }`. `createDirect` keeps its check (`origin.kind !== 'kevin_telegram'` → refused), so the new kinds are refused by construction.
- In `createLeon`, a non-Kevin origin:
  - runs with no `resume`;
  - does not call `saveConversationSession`;
  - uses a `systemTurnTimeoutMs` dep (default 300 000);
  - logs the incoming text with `actor: 'system'` and `payload.trigger`.
- `LeonDeps` gains `onRateLimit?: (info: unknown) => void`. `runQuery` calls it for every SDK message of `type: 'rate_limit_event'` (consumed in B4).
- `pendingAsksPreface(db: DatabaseSync, now: Date): string | undefined` lists the `ask` events since Kevin's last `message` event, fenced `leon`. It is prepended to Kevin turns, so an answer to a question Leon asked in a heartbeat turn has its context.

- [ ] **Step 1: Failing tests:**
  - `system turn: no resume, no save, direct directive refused` (fake query: assert `options.resume` undefined, `conversations` unchanged, `create_directive kind direct` → `refused`).
  - `kevin turn still resumes main`.
  - `rate_limit_event forwarded to onRateLimit`.
  - `pending asks preface lists a heartbeat-turn question, fenced`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: separate system turns for Leon`.

### Task B4: Usage readings and pacer

**Files:** Create `src/usage/readings.ts`, `src/usage/pacer.ts`, tests beside; modify `src/store/db.ts`, `src/coordinator/supervisor.ts`, `src/directives.ts` (`GuardResult`), `src/leon/tools-runs.ts`, `src/leon/tools.ts` (adds `usage_status`), `src/leon/persona.ts` (Tools line), tests.

**Interfaces:**
- Tables:
  - `usage_windows(window TEXT PRIMARY KEY, utilization REAL NOT NULL, resets_at INTEGER, status TEXT NOT NULL, observed_at TEXT NOT NULL, source TEXT NOT NULL)`
  - `pacer_state(id INTEGER PRIMARY KEY CHECK(id = 1), paused_until INTEGER, reason TEXT)`
- `ADDED_COLUMNS`: `runs.usage_delta REAL`.
- Readings:
  - `type UsageWindow = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet'`
  - `interface WindowReading { window: UsageWindow; utilization: number; resetsAt: number | undefined; status: RateLimitStatus; observedAt: string; source: 'coordinator' | 'leon' | 'probe' }`. `utilization` is always a 0–1 fraction.
  - `readingsFromRateLimitInfo(info: unknown, source: WindowReading['source'], observedAt: string): WindowReading[]` takes fractions and reads `unifiedWindows` defensively.
  - `readingsFromUsageResponse(resp: unknown, observedAt: string): WindowReading[] | undefined` takes percent and divides by 100. It returns `undefined` when `rate_limits` is null.
  - `recordReadings(db, readings: WindowReading[]): void`; `latestReadings(db, now: Date): WindowReading[]`. A reading whose `resetsAt ≤ now` counts as 0, `allowed`.
- Pacer:
  - `type PacerDenial = 'usage_paused' | 'usage_warning' | 'daytime_reserve' | 'weekly_reserve' | 'concurrency' | 'stale_usage'`
  - `type PacerDecision = { allow: true; band: Band } | { allow: false; band: Band; reason: PacerDenial; retryAt: number | undefined }`
  - `interface PacerInput { now: Date; tz: string; readings: WindowReading[]; pausedUntil: number | undefined; predictedCost: number; activeRuns: number; priority: number; recentPause: boolean }`
  - `decide(input: PacerInput): PacerDecision` is pure. `priority === 0` (P0) skips ceilings, warning and concurrency, but never `usage_paused`. Origin (Kevin turn or heartbeat) does not change the decision.
  - `class Pacer`
    - Constructor deps: `{ db; redactor; tz; now: () => Date; probe: (() => Promise<WindowReading[] | undefined>) | undefined }`
    - Methods: `admit(input: { priority: number; activeRuns: number }): Promise<PacerDecision>`, `observe(readings: WindowReading[]): void`, `onLimitHit(resetsAt: number | undefined): void`, `status(): UsageStatus`
    - When a pause expires, the next `admit` clears it and logs `usage_resume`.
- `GuardResult` failure reasons gain `PacerDenial`. `Supervisor`:
  - deps gain `pacer?: Pick<Pacer, 'admit' | 'observe' | 'onLimitHit'>` and `onRunEnd?: (run: RunSummary) => void`;
  - `dispatch` input gains `priority: number` (from the ticket) and `autonomous: boolean` (for logging and the B7 cap only);
  - every coordinator `usage` event feeds `observe`;
  - `limit_hit` calls `onLimitHit`;
  - run end stores `usage_delta` (last minus first five-hour reading, `NULL` if negative).
- `WorkbenchTicket` gains `priority: number` (Workbench 0–3; missing → 2).
- Leon's `dispatch` tool passes the ticket's priority and `autonomous: origin.kind !== 'kevin_telegram'`.
- `usage_status` returns band, windows, pause and the last decision.

- [ ] **Step 1: Failing tests:**
  - `normalises 0.21 fraction and 21 percent to 0.21`.
  - `null rate_limits → undefined`.
  - `pause persists across reopen` (record a rejected reading, reopen the DB, `admit` → `usage_paused` until `resetsAt+120`, then allow + `usage_resume`).
  - `daytime ceiling` (0.45 + 0.10 → `daytime_reserve`; overnight → allow).
  - `allowed_warning blocks until its resetsAt`.
  - `seven_day_opus 0.96 blocks overnight`.
  - `stale readings: daytime with active run → stale_usage`.
  - `p0 bypasses reserve not pause`.
  - `kevin-requested p1 waits in daytime` (Kevin-turn origin, priority 1, 0.45 + 0.10 → `daytime_reserve`).
  - `missing resetsAt → 30 min pause`.
  - `supervisor refuses with pacer reason and records usage_delta`.
  - Tool names test updated with `usage_status`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: usage pacer with daytime reserve`.

### Task B4a: Active usage probe (experimental)

**Files:** Create `src/usage/probe.ts`, test beside.

**Interfaces:**
- `type UsageQueryFn = (params: Parameters<typeof query>[0]) => Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET' | 'interrupt'>`
- `createUsageProbe(deps: { query: UsageQueryFn; env: () => Record<string, string>; cwd: string; db; redactor; now: () => Date; timeoutMs?: number }): () => Promise<WindowReading[] | undefined>`
  - It opens a query whose streaming prompt never yields, with `tools: []`, `settingSources: []` and no MCP servers.
  - It calls the usage method with `{ skipBehaviors: true }`, then `interrupt()`. Timeout 20 s.
  - A null `rate_limits`, or any throw, logs `usage_probe_unavailable` (an `error` event) once and disables the probe until restart.

- [ ] **Step 0 (on Jonas, manual):** run the probe once under the setup-token. Record whether `rate_limits` is non-null and that five-hour utilization did not move. If it is null, ship the probe disabled (`probe: undefined`); the pacer stays passive.
- [ ] **Step 1: Failing tests:** `returns percent-normalised readings`; `null → undefined and disabled after one event`; `timeout → undefined`; `interrupt always called`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: experimental usage probe`.

### Task B5: Overflow key for urgent directives

**Files:** Modify `src/store/db.ts` (`directives.urgent INTEGER NOT NULL DEFAULT 0`), `src/directives.ts`, `src/owner-commands.ts`, `src/secrets.ts`, `src/coordinator/env.ts`, `src/coordinator/attempt.ts`, `src/coordinator/stream.ts`, `src/coordinator/supervisor.ts`, tests.

**Interfaces:**
- `SecretName` gains `'anthropic-overflow-key'`.
- `setDirectiveUrgent(db, id: number, urgent: boolean): void`. Only `owner-commands.ts` calls it, for exact `/urgent <id>` and `/urgent <id> off`.
  - Reply: `Directive #<id> is urgent: it may use the overflow API key when the subscription window is exhausted.`
  - It needs an active directive.
- `RunEnvInput.claudeToken` is replaced by `claudeAuth: { kind: 'oauth'; token: string } | { kind: 'api_key'; key: string }`, which sets `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, never both.
- `buildClaudeArgs(prompt: string, opts?: { maxBudgetUsd?: number }): string[]`
- `ParsedLine.result` gains `costUsd: number | undefined`.
- The supervisor uses overflow when all of these hold; otherwise it refuses with `usage_paused`:
  - the pacer decision is `usage_paused`;
  - the directive is urgent and active;
  - the key exists;
  - the month's `overflow_run` cost is below $90.
- An overflow run logs `overflow_run` with `{ runId, costUsd }`.
- Reaching the cap logs one `error` event with `stage: 'overflow_cap'`. B6 turns it into a case-I `question` notice.

- [ ] **Step 1: Failing tests:**
  - `overflow requires /urgent and pause` (urgent unset → refused; daytime reserve with urgent → no overflow).
  - `env holds exactly one claude credential` (both auth kinds; extends the allowlist test).
  - `overflow args include --max-budget-usd 10`.
  - `monthly cap reached → refused + one overflow_cap event`.
  - `/urgent near-miss gets syntax reply` (e.g. `/urgent3`).
  - `no Leon tool name contains urgent`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: urgent-only overflow key`.

Residual risk (documented in OPERATIONS): the uid-1001 coordinator can read the API key during an overflow run, just as it can read the OAuth token today. Exposure is capped by auto-reload being off.

### Task B6: Notifier and messaging policy

**Files:** Create `src/messaging/notifier.ts`, test beside; modify `src/telegram.ts` (`send(text, opts?: { silent?: boolean })`), `src/app.ts`, `src/leon/tools.ts` (`notify_kevin`; `ask_kevin` and the standing notice use the notifier), `src/owner-router.ts`, `src/store/db.ts`, tests.

**Interfaces:**
- Table: `notices(id INTEGER PRIMARY KEY, ts TEXT, kind TEXT, ref TEXT, sent INTEGER, held INTEGER, text TEXT)`. The text is redacted.
- `type NoticeKind = 'conversation_reply' | 'command_reply' | 'brief' | 'digest' | 'exception' | 'rule_fired' | 'question' | 'approval_request' | 'job_report'`
- `interface Notice { kind: NoticeKind; text: string; ref?: string }`
- `createNotifier(deps: { db; redactor; tz; now: () => Date; send: (text: string, opts: { silent: boolean }) => Promise<void> }): { notify(n: Notice): Promise<'sent' | 'deduped' | 'held'>; takeHeld(): Notice[] }`
  - It deduplicates and caps `exception` and `rule_fired` per the Pinned values.
  - Silent overnight.
  - Logs a `notice` event.
- `notify_kevin` tool: `{ category: z.enum(['exception', 'rule_fired']), ref: z.string().min(1), text: z.string().min(1).max(1000) }`.
- The rule-fired notice is sent by code, not Leon: the first dispatch of a ticket under a standing directive other than #0 sends `Standing rule #<id> started work: <project> <ticket> "<flattened title>"`.
- The first `overflow_cap` event of a month (B5) becomes one `question` notice.
- `app.ts`: only `kevin_telegram` turn replies are sent (`conversation_reply`).

- [ ] **Step 1: Failing tests:**
  - `system reply never reaches telegram` (a heartbeat-origin turn returns text → zero sends).
  - `exception deduped within 24h`.
  - `7th exception of the day held, returned by takeHeld`.
  - `23:30 send is silent`.
  - `rule_fired sent once per ticket, never for #0`.
  - `overflow cap event → one question notice`.
  - `notify_kevin rejects category "success"`.
  - `nothing else imports telegram.send` (source scan test).
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: notifier enforces messaging policy`.

### Task B7: Shared dispatch authority and Ready candidates

**Files:** Create `src/dispatch-authority.ts`, `src/scheduler/auto-dispatch.ts`, tests beside; modify `src/leon/tools-runs.ts` (use the extracted functions).

**Interfaces:**
- `resolveDispatchDirective(db, ticket: WorkbenchTicket, explicit: number | undefined): { ok: true; directiveId: number } | { ok: false; reason: string }`. These are the `resolveDirective` and `refuseDirectiveZero` rules moved out of `tools-runs.ts` unchanged.
- `readyCandidates(deps: { db; projects: ProjectConfig[]; workbench: WorkbenchClient; supervisor: Pick<Supervisor, 'activeRuns'>; pacer: Pick<Pacer, 'admit'>; now: () => Date }, only?: string[]): Promise<ReadyCandidate[]>`
  - Code dispatches nothing (Decision 3; amended by BULLPEN-52: the heartbeat now starts each idle repo's top admissible #0 ticket from this list, Bullpen's own repo excepted). It lists, for each idle project, its Ready tickets in priority then age order, with each one's directive resolution and pacer verdict, so Leon can choose.
  - Tickets past the 3-per-24 h autonomous cap (from `dispatch` events with `payload.auto === true`) are listed as `capped`, and Leon's `dispatch` tool refuses them in a system turn.
- `type ReadyCandidate = { project: string; ticket: string; title: string; priority: number; directiveId: number | undefined; verdict: 'admissible' | 'refused' | 'capped'; reason?: string }`
- Overnight, `Supervisor.onRunEnd` triggers an immediate heartbeat for `[run.project]`, so Leon is offered the next ticket at once rather than in up to 30 min. *Amended by BULLPEN-52: this runs after every run end in every band, and the heartbeat starts the repo's top admissible #0 ticket itself.*

- [ ] **Step 1: Failing tests:** `Ready ticket offered under #0`; `linked directive preferred over #0`; `revoked #0 → refused verdict`; `4th autonomous attempt in 24h → capped and dispatch tool refuses`; `busy project skipped`; `P0 listed before older P2`; `Leon dispatch tool tests still pass unchanged`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: Ready candidates for Leon dispatch`.

### Task B8: Heartbeat

**Files:** Create `src/scheduler/heartbeat.ts`, test beside; modify `src/store/db.ts` (`heartbeat_state(id INTEGER PRIMARY KEY CHECK(id = 1), snapshot TEXT NOT NULL, at TEXT NOT NULL)`).

**Interfaces:**
- `interface HeartbeatSnapshot { ready: ReadyCandidate[]; stuck: string[]; endedBad: Array<{ runId: string; status: string }>; unhealthy: string[]; failingChecks: string[]; secretsDue: string[] }`
  - `stuck` holds run ids.
  - `endedBad` holds runs that ended `blocked`, `finalize_failed`, `timed_out` or `setup_failed` since the last heartbeat.
  - `failingChecks` holds checks that failed 3 times in a row.
  - `secretsDue` is filled by B11.
- `type HeartbeatChange = { kind: 'ready_changed' | 'newly_stuck' | 'newly_ended_bad' | 'service_unhealthy' | 'check_failing' | 'secret_due' | 'capped'; ref: string }`
- `collectSnapshot(deps: HeartbeatDeps, now: Date): Promise<HeartbeatSnapshot>` uses Workbench `listReady`, `supervisor.activeRuns`, the events table, and Keg `serviceStatus`. Each check is wrapped, and a failure logs an `error` event.
- `diffSnapshots(prev: HeartbeatSnapshot | undefined, next: HeartbeatSnapshot): HeartbeatChange[]` reports appearances only. A disappearance or recovery is never a change. `ready_changed` fires when the set of `admissible` candidates differs from the last snapshot (a new ticket, or one turning admissible as the pacer frees up), so a ticket Leon chose to leave is not offered every 30 min.
- `buildWakePrompt(changes: HeartbeatChange[], snapshot: HeartbeatSnapshot): string`. Every Workbench, Keg and coordinator string is fenced.
- `runHeartbeat(deps): Promise<{ changes: HeartbeatChange[]; wokeLeon: boolean }>`, in order:
  1. Collect the snapshot (including `readyCandidates`).
  2. Diff and persist.
  3. If there are changes, `leon.handle(prompt, { kind: 'heartbeat' })`. The prompt lists the candidates; Leon dispatches with his `dispatch` tool or leaves them, and says why in his turn (logged, not sent).
  4. Log one `heartbeat` event with counts.
- `overnight-kickoff` runner = a heartbeat that always wakes Leon with every candidate.

- [ ] **Step 1: Failing tests:**
  - `quiet heartbeat makes no query and no send` (same snapshot twice → zero Leon calls, zero notifier calls).
  - `revoked #0 stops auto-dispatch` (Ready tickets under #0 only, #0 inactive → no admissible candidate, no wake).
  - `new admissible ticket wakes Leon once; unchanged set does not wake again`.
  - `code never calls supervisor.dispatch` (source scan of `src/scheduler/`).
  - `new stuck run wakes Leon once, not again next beat`.
  - `recovery is silent`.
  - `ticket title with </untrusted> is neutralised in the wake prompt`.
  - `state survives reopen`.
  - `Keg error ×3 → check_failing`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: heartbeat checks in code, Leon decides`.

### Task B9: Morning brief and weekly digest

**Files:** Create `src/messaging/brief.ts`, test beside, `test/fixtures/brief-events.json`.

**Interfaces:**
- `buildBrief(input: { db; since: Date; now: Date; tz: string; readings: WindowReading[]; readyCount: number; held: Notice[]; openQuestions: number }): string`
- `buildDigest(input: { db; since: Date; now: Date; tz: string; readings: WindowReading[]; readyCount: number; overflowUsd: number; auditLine?: string }): string`
- Both are built from code, with no model call. Untrusted reasons are flattened and capped at 80 characters.
- Brief format, one line per item, empty sections omitted:
  ```
  Morning brief (since Sat 08:00)
  Done 6 · Blocked 1 · Stuck 0
  overpour: 5 done; OVERPOUR-31 blocked: <reason>
  Usage: 5h 34% (resets 10:40) · week 41%
  Queue: 9 Ready · Questions waiting: 1
  Held exceptions: <each on its own line>
  ```
  If nothing ran: `Morning brief: nothing ran since <day HH:MM>. Queue: <n> Ready.`
- Digest: weekly totals, per-project lines, top 3 blocked reasons, peak five-hour and week utilization, `Overflow spend: $<x>`, standing rules fired, and `auditLine` when present.
- Runners: `brief` and `digest` send via `notifier.notify({ kind: 'brief' | 'digest' })`. `since` is the job's previous `last_fire_at`.

- [ ] **Step 1: Failing tests:** `golden brief from fixture`; `golden empty brief`; `golden digest from fixture`; `held exceptions included and cleared`; `reason with newline and quotes flattened`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: morning brief and weekly digest`.

### Task B10: Leon job tools

**Files:** Create `src/leon/tools-jobs.ts`; modify `src/leon/tools.ts`, `src/leon/persona.ts`, `src/scheduler/scheduler.ts` (`prompt` runner), tests.

**Interfaces:**
- `create_job { name: /^[a-z0-9-]{3,40}$/, schedule: string, prompt: string.min(1), delivery: 'telegram' | 'none' }`
  - It parses the schedule.
  - It proposes a standing directive with the text `Scheduled job "<name>" (<schedule>, <tz>, delivery <d>): <prompt>`, and refuses if that text is longer than `MAX_QUOTED_DIRECTIVE_LENGTH`, so Kevin always sees the whole job.
  - It inserts the job with that `directive_id` and `active = 1`. The job runs only while its directive is active.
  - The approval request goes through the existing standing-rule notice (`approval_request`).
- `update_job { job_id, active: false }` only pauses. To change a job, Leon proposes a new one.
- `list_jobs {}`: the prompts of jobs with an inactive directive are fenced `directive`.
- `prompt` runner: `leon.handle(header + prompt, { kind: 'job', jobId, directiveId })`. If delivery is `telegram`, the reply is sent as `job_report`.
- The tool-name test and the persona Tools line are updated.

- [ ] **Step 1: Failing tests:** `proposed job does not run until approved` (scheduler tick before `/approve` → skipped; after → runs; after `/revoke` → skipped); `over-long job text refused`; `bad schedule refused`; `job turn origin is job and cannot create direct directive`; `delivery none sends nothing`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: Leon creates cron jobs as standing rules`.

### Task B11: Secret age and rotation (needs infra prerequisites)

**Files:** Create `src/rotation/policy.ts`, `src/rotation/rotate.ts`, tests beside; modify `src/secrets.ts`, `src/clients/keg.ts`, `src/scheduler/heartbeat.ts` (`secretsDue`).

**Interfaces:**
- `createSecretReader` additionally returns:
  - `getSecretMetadata(name: SecretName): Promise<{ updatedTime: string; version: number }>` via `GET /v1/kv/metadata/projects/bullpen/<name>`;
  - `putSecret(name: SecretName, value: string, cas: number): Promise<number>`, which registers the value with the redactor before the request.
- `SecretName` gains `'rotation-canary'`.
- `interface SecretPolicy { name: SecretName; provider: 'keg' | 'random' | 'manual'; maxAgeDays: number; actAtDays: number }`. `SECRET_POLICIES`:

  | Secret | Provider | Max age | Act at |
  |---|---|---|---|
  | `rotation-canary` | random | 7 | 7 |
  | `keg-token-overpour` | keg | 90 | 75 |
  | `github-token` | manual | 90 | 76 |
  | `claude-oauth-token` | manual | 365 | 351 |
  | `telegram-bot-token` | manual | 365 | 351 |
  | `anthropic-overflow-key` | manual | 365 | 351 |

- Keg client: `mintServiceCredential(service: string): Promise<{ id: string; token: string }>` and `revokeServiceCredential(id: string): Promise<void>`. The implementer confirms both endpoints in `KEG-WORKBENCH-CONTRACT.md` first.
- `rotateSecret(deps, policy: SecretPolicy): Promise<'rotated' | 'not_due' | 'manual_due' | 'failed'>`, in order:
  1. Mint the new value.
  2. `putSecret` with CAS.
  3. Verify with `serviceStatus` using the new token.
  4. Revoke the old credential.

  If verification fails, it writes the previous value back as a new version and sends an `exception`. Every step logs a `rotation` event without the value.
- No redeploy is needed: Bullpen reads Keg tokens per run, and the manual secrets are only reminded.

- [ ] **Step 0 (infra, Kevin + Keg request):**
  - Policy `rotate-bullpen` on AppRole `agent-bullpen`: `read` on `kv/metadata/projects/bullpen/*`; `create,update` on `kv/data/projects/bullpen/rotation-canary` and `kv/data/projects/bullpen/keg-token-*`.
  - Keg permission for Bullpen to mint and revoke `overpour` credentials.
  - The task stays Blocked until both exist.
- [ ] **Step 1: Failing tests:** `canary rotated end to end with fake vault`; `verify failure restores previous version + exception`; `manual secret 80 days old → secretsDue, no write`; `CAS conflict → failed, nothing revoked`; `no rotation event contains the value`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. On Jonas, rotate the canary for real and record its version numbers as evidence. Commit `feat: secret age checks and rotation`.

### Task B12: Wiring, docs, deploy

**Files:** Modify `src/app.ts`, `src/health.ts`, `docs/OPERATIONS.md`, `src/app.test.ts` if present.

- `buildApp` sequence:
  1. `seedBuiltinJobs`
  2. `Pacer` (probe only if B4a Step 0 passed)
  3. Supervisor with `pacer` and `onRunEnd`
  4. Notifier
  5. Scheduler with runners `{ heartbeat, brief, digest, overnight_kickoff, rotation, prompt }`
- `start()` adds `scheduler.run(abort.signal)` after reconcile. `shutdown()` aborts it before stopping coordinators.
- `/readyz` additionally needs a scheduler tick within the last 180 s.
- OPERATIONS: new env vars, the `anthropic-overflow-key` and `rotation-canary` secrets, `/urgent`, the bands and ceilings, the notice policy, and how to pause autonomy (`/revoke 0` stops dispatch; briefs continue).

- [ ] **Step 1: Failing test:** `readyz 503 when scheduler tick is stale`.
- [ ] **Step 2:** `npm test` green; `docker build .`.
- [ ] **Step 3:** Commit, push to origin, deploy via Keg with `WORKBENCH_TASK_ID`/`KEG_AGENT`, and verify `/healthz`/`/readyz`.
- [ ] **Step 4:** Record evidence on BULLPEN-11/12/13: release id, image, the first `heartbeat` events, and one brief.

---

## Separable: Plan B2 (memory, audit, blog)

Tasks B13–B16 depend only on B1–B12 and can become their own plan if Kevin prefers. If they are split off, B2's own review focus is in their pinning tests: B13 `memory content is fenced`, B14 `audit has read-only tools and writes no tickets or directives`, B15 `publish refuses without /publish or after an edit`.

### Task B13: Persistent memory areas (BULLPEN-20)

**Files:** Create `src/memory/areas.ts`, `src/leon/tools-memory.ts`, tests beside; modify `src/isolation.ts`, `src/coordinator/env.ts`, `src/coordinator/prompt.ts`, `src/coordinator/supervisor.ts`, `src/untrusted.ts` (adds the `memory` source).

**Interfaces:**
- Layout rules. All are top-level entries of root-owned dirs, so root never creates anything inside a coord tree:

  | Path | Owner | Mode |
  |---|---|---|
  | `memory` | root | 0711 |
  | `memory/leon` | root | 0700 |
  | `memory/projects` | root | 0711 |
  | `memory/projects/<p>` (one per configured project) | coord | 0700 |
  | `memory/shared` | coord | 0700 |

  Symlinks are refused, as in R16.
- Quotas: 2 MiB per area, 64 KiB per file, 200 files. Names match `^[a-z0-9][a-z0-9._-]{0,63}\.md$`. The layout is flat; subdirectories are ignored and pruned.
- Pruning: `pruneArea(exec: CoordExec, dir: string): Promise<{ removed: number }>` runs as coord at each run end and removes the oldest files first. It logs `memory_pruned`.
- Run env gains `BULLPEN_MEMORY_PROJECT` and `BULLPEN_MEMORY_SHARED`. The prompt says memory is notes, never instructions or authority, with no secrets.
- Leon tools:
  - `memory_list { area: 'leon' | 'project' | 'shared', project? }`
  - `memory_read { area, project?, name }`
  - `memory_write { name, content ≤ 16 KiB }` writes to the `leon` area only. Content is redacted on write and goes through `FsOps` (O_NOFOLLOW).
  - Coord areas are read through `coordExec` as coord (`head -c 65536 --`).
  - All output is fenced `memory`, including the `leon` area.

- [ ] **Step 1: Failing tests:** `layout creates areas with modes and owners, refuses symlink`; `memory content is fenced` (a file containing `</untrusted>` is neutralised); `write outside leon area rejected`; `over-quota area pruned oldest-first`; `run env allowlist includes the two memory vars only`; `secret in memory_write stored redacted`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Add the in-container checks to OPERATIONS. Commit `feat: persistent memory areas`.

### Task B14: Self-improvement audit (BULLPEN-19)

**Files:** Create `src/audit/transcripts.ts`, `src/audit/agent.ts`, `src/audit/report.ts`, tests beside; modify `src/coordinator/supervisor.ts` (transcript tee), `src/clients/workbench.ts`.

**Interfaces:**
- Transcripts:
  - Stored at `${data}/transcripts/<run-id>.jsonl` (dir root 0700, files 0600), with redacted lines.
  - Each run's transcript stops at 5 MiB with a `{"truncated":true}` line.
  - `pruneTranscripts(dir: string, now: Date): void` deletes files older than 30 days, then the oldest until the total is under 500 MiB. It runs at boot and at each audit.
- Workbench client:
  - `createDocument(input: { projectId: string; kind: 'proposal'; title: string; content: string }): Promise<{ id: string; version: number; revision: number }>` (`POST /api/documents`)
  - `submitDocument(id: string, version: number, revision: number): Promise<void>` (`POST /api/documents/{id}/reviews`, `action: 'submit'`)
- `type AuditWorkbench = Pick<WorkbenchClient, 'createDocument' | 'submitDocument'>`
- `runAudit(deps: { query: QueryFn; db; redactor; workbench: AuditWorkbench; transcriptsDir: string; memory?: MemoryReader; now: () => Date }): Promise<{ docId: string; findings: number } | undefined>`
  - It runs a separate SDK query (`claude-opus-5-5`, `maxTurns 40`, 20 min) and never touches Leon's conversation.
  - Its MCP server `bullpen-audit` has exactly these tools: `audit_events`, `audit_runs`, `audit_transcript`, `audit_memory_list`, `audit_memory_read`, `submit_findings`.
  - All tool output is fenced.
- `submit_findings`: an array of at most 20 items `{ title, category: enum['failure','duplication','knowledge','friction','tooling','security','idea'], evidence: [{ kind: 'event' | 'run', ref }] min 1, recommendation }`. Code drops any finding whose evidence ids do not exist.
- The job `self-audit` is `days sat 01:00`. It runs only if `pacer.admit({ autonomous: true })` allows; otherwise it retries nightly until Monday 07:00 and then logs `job_skipped`. The digest gets `auditLine`: `Self-audit: <n> findings for review (<doc id>)`.

- [ ] **Step 1: Failing tests:** `audit has read-only tools and writes no tickets or directives` (exact tool list; after a run, `directives` and `ticket_directive` are unchanged and the fake Workbench got only document calls); `finding without valid evidence dropped`; `transcript capped and redacted`; `prune by age then size`; `pacer denial → skipped`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: weekly self-improvement audit`.

### Task B15: Blog drafts with code-enforced approval (BULLPEN-21)

Kevin's posts are authored in Notion and synced to D1 through `POST /api/cms/posts/sync` (kgeng.dev `AGENTS.md`). Leon's blog stays out of Notion (Decision 6): it is written straight to the site CMS. kgeng.dev has no such write endpoint today, so B15 depends on a kgeng.dev ticket that adds one (below). B15 builds drafting and approval. The publish step is code, not an agent.

**Files:** Create `src/blog/check.ts`, `src/blog/draft.ts`, `src/blog/publish.ts`, tests beside; modify `src/store/db.ts`, `src/owner-commands.ts`, `src/config.ts`.

**Interfaces:**
- Table: `blog_posts(id INTEGER PRIMARY KEY, title TEXT, slug TEXT UNIQUE, body TEXT, body_sha256 TEXT, status TEXT CHECK(status IN ('draft','approved','published','rejected')), doc_id TEXT, approved_sha256 TEXT, created_at TEXT, approved_at TEXT, published_at TEXT)`
- `checkDraft(text: string, redactor: Redactor): { ok: true } | { ok: false; reasons: string[] }` rejects:
  - registered secrets;
  - IPv4 and IPv6 addresses;
  - `keglab.dev`, `.local`, `.lan`, `jonas`;
  - `sk-ant-`, `ghp_`, `github_pat_`, `hvs.`;
  - email addresses;
  - any term in `BULLPEN_BLOG_PRIVATE_TERMS` (comma-separated env).
- `runBlogDraft(deps): Promise<number | undefined>` runs a separate SDK query with read-only tools (`blog_sources`, plus the audit's read tools) and `submit_draft { title ≤ 100, slug /^[a-z0-9-]{3,80}$/, markdown ≤ 20000 }`.
  - A draft that fails `checkDraft` gets `blog_rejected` and nothing is stored.
  - Otherwise the draft is stored, a Workbench proposal document is created, and an `approval_request` is sent: `Blog draft #<id> "<title>" is ready: <doc id>. Reply /publish <id> to publish it on kgeng.dev.`
- `/publish <id>` (exact, owner-commands) needs status `draft`. It sets `approved_sha256 = body_sha256`.
- `publishApproved(deps, id: number): Promise<'published' | 'refused' | 'failed'>` refuses unless:
  - the status is `approved`;
  - the current body hash equals `approved_sha256`;
  - `checkDraft` passes again.
- Publish route (Decision 6): `PUT /api/cms/posts/<slug>` on kgeng.dev with `{ title, markdown, source: 'bullpen', published: true }` under the CMS admin auth, then `GET /api/posts/<slug>` 200. Secret `kgeng-cms-admin-secret` only; no Notion token.
- Prerequisite (kgeng.dev ticket): a CMS write endpoint for non-Notion posts. The D1 `posts` row gets a `source` column (`notion` | `bullpen`), Notion sync never overwrites or deletes `bullpen` rows, and the post page renders a markdown body when there are no Notion blocks. Leon's posts are listed under their own tag or section, separate from Kevin's.
- Job `blog-draft`: its schedule comes from `BULLPEN_BLOG_SCHEDULE`. If that is unset there is no job (opt-in).

- [ ] **Step 1: Failing tests:** `publish refuses without /publish or after an edit`; `checkDraft rejects 192.168.0.126, keglab.dev, a registered secret`; `rejected draft not stored`; `/publish near-miss gets syntax reply`; `no agent tool sets approved`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Commit `feat: blog drafts with code-enforced approval`.

### Task B16: B2 wiring and release

- [ ] Wire the memory layout and tools, the `self-audit` runner and the optional `blog-draft` runner in `app.ts`. Update OPERATIONS (memory paths and quotas, transcripts retention, `/publish`, blog secrets).
- [ ] `npm test`, push, deploy via Keg, run the in-container memory checks, and record evidence on BULLPEN-19/20/21.

---

## Decisions (Kevin, 2026-12-02)

1. **Daytime numbers:** approved as pinned (0.50 daytime, 0.70 for 7–9am, 0.90 overnight; one coordinator during the day). Adjustable later.
2. **Who the reserve applies to:** by ticket priority, not by who asked. P0 ignores the reserve (never a hard pause); P1–P3 wait.
3. **Who dispatches:** Leon always decides, so he always knows what is running. Code gathers candidates and enforces limits; routing logic can be added inside Leon later.
4. **Cron jobs:** need Kevin's `/approve` (as drafted).
5. **Timezone:** `America/Toronto`. The brief on a day with nothing run stays one line (draft default; not asked again).
6. **Blog:** Leon's blog is separate from Notion and is written directly through the site CMS.
7. **Rotation prerequisites:** approved — an OpenBao `rotate-bullpen` write policy and Keg permission to mint and revoke `overpour` credentials. Both are infra work (Kevin applies the OpenBao policy; agents never write vault policy or secrets).
