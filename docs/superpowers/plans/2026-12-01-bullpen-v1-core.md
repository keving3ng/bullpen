# Bullpen v1 — Plan A: Headless Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Bullpen process on Jonas where Kevin talks to Leon over Telegram, Leon files and dispatches Workbench tickets under a directive, and a supervised `claude -p` coordinator takes one ticket from claim to deployed-and-verified Done (or Blocked) with every step in the SQLite event log.

**Architecture:** One Node/TypeScript process (`src/main.ts`) wiring small single-purpose modules: config, SQLite store and event log, OpenBao `getSecret()`, Workbench/Keg HTTP clients, directives guard, coordinator supervisor (spawns `claude -p --output-format stream-json`), Telegram long-poll adapter, and Leon (Claude Agent SDK `query()` with an in-process MCP server of Bullpen tools). Every external effect is behind an injected function so tests never spend usage or touch live services.

**Tech Stack:** Node 24, TypeScript 5 (strict, NodeNext), `node:sqlite`, `node:test`, `@anthropic-ai/claude-agent-sdk` 0.3.334 (exact pin), `zod` ^4, Claude Code CLI 2.1.332 in the image, Python 3 + git in the image for the Keg CLI.

**Spec:** `docs/superpowers/specs/2026-11-29-bullpen-design.md` (approved). Usage research: Workbench DOC-CD6F1A9BA63B (BULLPEN-2).

## Scope: three plans

The spec covers three separable deliverables. This plan (A) is written in full; B and C get their own plans after A ships.

- **Plan A — headless core (this plan):** usable through Telegram alone.
- **Plan B — autonomy:** heartbeat (checks in code, model wakes only on change), cron jobs (8am brief, Sunday digest, overnight window), usage pacer (predictive from `rate_limit_event` + SDK `get_usage`, reactive fallback, daytime reserve 9am–11pm, overflow key for urgent directives), messaging policy, rotation jobs. Consumes Plan A's `usage` events and `RunOutcome`.
- **Plan C — web UI:** WebSocket event stream with replay, private authenticated UI (chat, panels, tabs), three.js isometric office (office-v2 mockup).

## Global Constraints

- TypeScript `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `module`/`moduleResolution` `NodeNext`, target ES2022 (copy `~/code/keg-discord/tsconfig.json`). No `any`, no `!`, no `@ts-ignore`, explicit return types on exports.
- Imports are relative with `.js` suffix; no path aliases (none exist; runtime tsc output can't resolve tsconfig `paths`). No barrel `index.ts` files.
- Build `tsc` → `dist/`; tests `node --test dist/**/*.test.js` (tests live beside sources as `*.test.ts`). `npm test` = build + test.
- Runtime deps limited to `@anthropic-ai/claude-agent-sdk@0.3.334` and `zod@^4`. HTTP via global `fetch`; SQLite via `node:sqlite` `DatabaseSync`; Telegram via raw Bot API. No frameworks, no plugin systems, no provider abstractions.
- **No test spends Claude usage or touches a live service.** Coordinators are tested with `test/fixtures/fake-claude.mjs` replaying stream-json fixtures; Leon with an injected query function; HTTP clients with an injected `fetch`.
- Never call the Anthropic Messages API (or any Anthropic endpoint) with the subscription OAuth token. Claude runs only through the SDK or the `claude` binary.
- Never mount the Docker socket. Deploys go through Keg only.
- Secrets only via `getSecret()` (OpenBao AppRole `agent-bullpen`, `kv/projects/bullpen/*`, KV v2 field `value`). Every secret value read is registered with the redactor; the event log, Telegram and logs never contain one.
- Every dispatch carries a directive id; the dispatcher refuses work without one. Directive #0 = "work the Ready queue", seeded at first start.
- At most one active coordinator per repo.
- Coordinators push directly to `main` (no PRs) until Gauntlet ships.
- Day-one projects: `overpour`, `vivisualizer`. Workbench is never a managed project.
- Telegram accepts updates only from Kevin's numeric user ID; others are dropped silently (logged as `telegram_rejected` with the sender id only).

## Pinned values

| Name | Value |
|---|---|
| Env: data dir | `BULLPEN_DATA_DIR` (default `/data`); DB `${data}/bullpen.db`; repos `${data}/repos`; run files `${data}/run` |
| Env: URLs | `WORKBENCH_URL`, `KEG_URL`, `KEG_CONNECT_IP` (optional), `BAO_ADDR` — all required except `KEG_CONNECT_IP`; no defaults pointing at live hosts |
| Env: AppRole | `BAO_ROLE_ID`, `BAO_SECRET_ID_FILE` |
| Env: Telegram owner | `TELEGRAM_OWNER_ID` (numeric) |
| Secret paths (`kv/projects/bullpen/…`) | `telegram-bot-token`, `claude-oauth-token`, `github-token`, `keg-token-overpour`, `keg-token-vivisualizer` |
| Workbench agent labels | Leon: `bullpen-leon`; coordinator: `bullpen-coord-<project>-<ticket>` |
| Workbench lease | claim 1800 s, heartbeat every 600 s |
| Worktree path | `${data}/repos/<project>--<ticket-id>` (sibling of `${data}/repos/jonas-config`, so the projects' `../jonas-config/scripts/keg` resolves) |
| Branch | `bullpen/<ticket-id>`; result pushed to `main` |
| Result file | `${data}/run/<run-id>/result.json`, env `BULLPEN_RESULT_FILE` |
| Keg token file | `${data}/run/<run-id>/keg-token` (mode 0600, deleted at run end), env `KEG_TOKEN_FILE` |
| Coordinator command | `claude -p <prompt> --output-format stream-json --verbose --permission-mode bypassPermissions --model opus` in the worktree |
| Coordinator retry | 1 automatic retry on `error` outcome, then Blocked |

`config/projects.json` (committed):

```json
[
  {"name":"overpour","workbench_project":"overpour","repo":"https://github.com/keving3ng/overpour.git","keg_service":"overpour","test_command":["npm","run","build"],"deploy_command":["npm","run","homelab:deploy"],"health_url":"https://overpour.keglab.dev/"},
  {"name":"vivisualizer","workbench_project":"vivisualizer","repo":"https://github.com/keving3ng/vivisualizer.git","keg_service":"vivisualizer","test_command":["npm","test"],"deploy_command":["npm","run","homelab:deploy"],"health_url":"https://vivisualizer.keglab.dev/health"}
]
```

(Implementer confirms each `workbench_project` id with `GET /api/projects` during Task 4 and corrects this file if different.)

## Review Focus

1. **Restart mid-run** — Bullpen restarts while a coordinator runs: on startup the run is marked `interrupted`, its Workbench claim released with a comment, its worktree removed, and the repo slot freed (Task 7 test `reconcileOnStartup`).
2. **Lost Workbench lease** — heartbeat returns 409: the coordinator process is killed, the run ends `lost_claim`, no Workbench write is attempted with the stale token (Task 7).
3. **Secret leak into the log** — a payload containing a registered secret value is stored with `[redacted]` (Task 2 + Task 3 test).
4. **Malformed or missing result file** — coordinator exits 0 without a valid `result.json`: ticket goes Blocked with reason `coordinator produced no valid result`, never Done (Task 7).
5. **Usage limit mid-run** — stream contains `rate_limit_event` with `status:"rejected"`: outcome `limit_hit` with `resetsAt`, ticket released back to Ready (not Blocked), `usage` events recorded (Task 6 + 7).

---

### Task 1: Scaffold and config

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore` (add `dist/`, `node_modules/`), `src/config.ts`, `src/config.test.ts`, `config/projects.json`

**Interfaces:**
- Produces: `interface ProjectConfig { name: string; workbenchProject: string; repo: string; kegService: string; testCommand: string[]; deployCommand: string[]; healthUrl: string }`; `interface AppConfig { dataDir: string; workbenchUrl: string; kegUrl: string; kegConnectIp: string | undefined; baoAddr: string; baoRoleId: string; baoSecretIdFile: string; telegramOwnerId: number; projects: ProjectConfig[] }`; `loadConfig(env: NodeJS.ProcessEnv, projectsJson: string): AppConfig` (throws `ConfigError` naming every missing/invalid variable).

- [ ] **Step 1:** `package.json` (`"type":"module"`, `engines.node ">=24"`, scripts `build`, `test`, `start: node dist/main.js`), deps per Global Constraints, devDeps `typescript`, `@types/node`. `npm install`.
- [ ] **Step 2: Failing tests** in `src/config.test.ts`:
  - `loads a full env` → `dataDir` defaults `/data`, `telegramOwnerId === 123`, `projects[0].kegService === "overpour"`.
  - `reports every missing variable at once` → error message contains `WORKBENCH_URL`, `BAO_ADDR`, `TELEGRAM_OWNER_ID`.
  - `rejects non-numeric TELEGRAM_OWNER_ID`.
  - `rejects duplicate project names` in projects JSON.
- [ ] **Step 3:** `npm test` → FAIL. Implement `loadConfig` with zod schemas. `npm test` → PASS.
- [ ] **Step 4:** Commit `feat: scaffold and config loader`.

### Task 2: Store and event log

**Files:** Create `src/store/db.ts`, `src/store/events.ts`, `src/store/redact.ts`, tests beside.

**Interfaces:**
- Produces: `openDatabase(path: string): DatabaseSync` (creates schema, WAL, idempotent). Tables:
  - `events(id INTEGER PK, ts TEXT, actor TEXT, kind TEXT, project TEXT, ticket TEXT, directive INTEGER, payload TEXT)`
  - `conversations(id TEXT PK, sdk_session_id TEXT, updated_at TEXT)`
  - `directives(id INTEGER PK, kind TEXT CHECK(kind IN ('direct','standing')), text TEXT, created_at TEXT, active INTEGER)`
  - `ticket_directive(ticket TEXT PK, directive INTEGER)`
  - `jobs(id INTEGER PK, name TEXT UNIQUE, schedule TEXT, prompt TEXT, delivery TEXT, active INTEGER)` (used by Plan B)
  - `runs(id TEXT PK, project TEXT, ticket TEXT, directive INTEGER, status TEXT, claim_token TEXT, worktree TEXT, pid INTEGER, started_at TEXT, ended_at TEXT, outcome TEXT)`
- `type EventKind = 'message' | 'dispatch' | 'refused' | 'tool_use' | 'subagent_start' | 'subagent_stop' | 'test' | 'commit' | 'push' | 'deploy' | 'health' | 'stuck' | 'blocked' | 'done' | 'usage' | 'usage_pause' | 'ask' | 'answer' | 'run_start' | 'run_end' | 'telegram_rejected' | 'error'`
- `interface NewEvent { actor: string; kind: EventKind; project?: string; ticket?: string; directive?: number; payload: Record<string, unknown> }`; `appendEvent(db: DatabaseSync, redactor: Redactor, event: NewEvent): number`; `listEvents(db: DatabaseSync, afterId: number, limit: number): StoredEvent[]`.
- `class Redactor { register(value: string): void; redact(text: string): string }` — replaces every registered value (length ≥ 8) with `[redacted]`.

- [ ] **Step 1: Failing tests:** `openDatabase twice on same file is idempotent`; `appendEvent returns increasing ids and listEvents(after)` pages; `payload containing a registered secret is stored redacted` (register `"s3cr3t-value-123"`, append payload `{note:"token s3cr3t-value-123"}`, raw row text has no `s3cr3t` and contains `[redacted]`); `Redactor ignores values shorter than 8`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Redaction applies to the serialized payload JSON string before insert.
- [ ] **Step 3:** Commit `feat: sqlite store, event log, redactor`.

### Task 3: Secrets via OpenBao

**Files:** Create `src/secrets.ts`, `src/secrets.test.ts`.

**Interfaces:**
- Consumes: `Redactor` (Task 2).
- Produces: `type SecretName = 'telegram-bot-token' | 'claude-oauth-token' | 'github-token' | \`keg-token-${string}\``; `createSecretReader(opts: { baoAddr: string; roleId: string; readSecretId: () => Promise<string>; fetch: typeof fetch; redactor: Redactor }): { getSecret(name: SecretName): Promise<string> }`; errors `class SecretError extends Error { code: 'vault_unavailable' | 'vault_auth_failed' | 'vault_secret_missing' }` (same codes as Keg).

- [ ] **Step 1: Failing tests** (fake fetch): `logs in with AppRole then reads kv/data/projects/bullpen/<name> field value`; `caches the client token and re-logs-in once on 403`; `404 → vault_secret_missing`; `network error → vault_unavailable`; `every returned value is registered with the redactor`; error messages never contain the secret id or token.
- [ ] **Step 2:** Run → FAIL; implement (`POST /v1/auth/approle/login`, `GET /v1/kv/data/projects/bullpen/<name>`, header `X-Vault-Token`); no value caching beyond the login token. Run → PASS.
- [ ] **Step 3:** Commit `feat: getSecret backed by OpenBao`.

### Task 4: Workbench and Keg clients

**Files:** Create `src/clients/workbench.ts`, `src/clients/keg.ts`, tests beside.

**Interfaces:**
- Produces (Workbench; headers `X-Agent: <label>`, `Content-Type: application/json`, `X-Claim-Token` when given; no bearer — Workbench has no access key):
  - `interface WorkbenchTicket { id: string; projectId: string; title: string; description: string; acceptance: string; status: string; version: number; labels: string[] }`
  - `createWorkbenchClient(opts: { baseUrl: string; agent: string; fetch: typeof fetch })` returning `{ listReady(projectId: string): Promise<WorkbenchTicket[]>; getTicket(id: string): Promise<WorkbenchTicket>; createTicket(input: { projectId: string; title: string; description: string; acceptance: string; labels: string[]; status: 'backlog' | 'ready'; idempotencyKey: string }): Promise<WorkbenchTicket>; updateTicket(id: string, version: number, patch: Record<string, unknown>, claimToken?: string): Promise<WorkbenchTicket>; claim(id: string, leaseSeconds: number): Promise<{ claimToken: string; ticket: WorkbenchTicket }>; heartbeat(id: string, claimToken: string): Promise<void>; release(id: string, claimToken: string, reason: string): Promise<void>; comment(id: string, body: string): Promise<void> }`
  - `class WorkbenchError extends Error { status: number; code: string | undefined }`; 409 on heartbeat surfaces as `WorkbenchError` with `status === 409`.
  - Endpoints: `GET /api/tasks?project_id=&status=ready`, `GET/PATCH /api/tasks/{id}`, `POST /api/tasks`, `POST /api/tasks/{id}/claim|heartbeat|release|comments`.
- Produces (Keg; `Authorization: Bearer <token>`, `X-Agent`): `createKegClient(opts: { baseUrl: string; agent: string; getToken: (service: string) => Promise<string>; fetch: typeof fetch })` returning `{ serviceStatus(service: string): Promise<{ service: string; healthy: boolean; detail: Record<string, unknown> }> }` via `GET /api/services/NAME`. (Coordinators deploy with the Keg CLI, not this client.)

- [ ] **Step 1: Failing tests** (fake fetch recording requests): correct method/path/headers per call; `claim` returns `claimToken` from `claim_token`; `heartbeat 409 → WorkbenchError status 409`; `createTicket sends idempotency_key`; Keg `serviceStatus` sends bearer from `getToken("overpour")`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS. Map snake_case ↔ camelCase in one function per type.
- [ ] **Step 3:** Confirm `config/projects.json` `workbench_project` ids against live `GET /api/projects` (read-only) and fix if needed.
- [ ] **Step 4:** Commit `feat: workbench and keg http clients`.

### Task 5: Directives and dispatch guard

**Files:** Create `src/directives.ts`, `src/directives.test.ts`.

**Interfaces:**
- Consumes: store (Task 2).
- Produces: `seedDirectiveZero(db): void` (inserts id 0, kind `standing`, text `Work the Ready queue`, only if absent); `createDirective(db, kind: 'direct' | 'standing', text: string): Directive`; `listDirectives(db, activeOnly: boolean): Directive[]`; `linkTicket(db, ticket: string, directiveId: number): void`; `type GuardResult = { ok: true; directiveId: number } | { ok: false; reason: 'no_directive' | 'inactive_directive' | 'unknown_project' | 'repo_busy' }`; `checkDispatch(db, input: { project: string; ticket: string; directiveId: number | undefined; knownProjects: string[] }): GuardResult` (repo_busy when a `runs` row for the project has status `running`). Label for Workbench: `directive:<id>`.

- [ ] **Step 1: Failing tests:** `seedDirectiveZero is idempotent`; `dispatch without directive → no_directive`; `inactive directive refused`; `unknown project refused`; `second dispatch while a run is running → repo_busy`; `ok links ticket_directive`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Commit `feat: directives and dispatch guard`.

### Task 6: Stream-json parser

**Files:** Create `src/coordinator/stream.ts`, `src/coordinator/stream.test.ts`, `test/fixtures/stream-ok.jsonl`, `test/fixtures/stream-limit.jsonl`, `test/fixtures/stream-error.jsonl`.

Fixtures are hand-written JSONL shaped like real output (event `type` values `system`, `assistant`, `user`, `rate_limit_event`, `result`; see DOC-CD6F1A9BA63B). `stream-limit.jsonl` includes `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1796200000,"rateLimitType":"five_hour"}}` and an error result.

**Interfaces:**
- Produces: `type RunOutcome = { kind: 'ok' } | { kind: 'limit_hit'; resetsAt: number | undefined } | { kind: 'error'; message: string }`; `interface ParsedLine { events: Array<Pick<NewEvent, 'kind' | 'payload'>>; rateLimit?: { status: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number; rateLimitType?: string; utilization?: number; raw: unknown } }`; `parseStreamLine(line: string): ParsedLine` (never throws; invalid JSON → one `error` event); `class OutcomeTracker { observe(p: ParsedLine, rawLine: string): void; outcome(exitCode: number): RunOutcome }`.
- Mapping: assistant `tool_use` blocks → `tool_use` {name}; `Task`/`Agent` tool_use → `subagent_start`; Bash tool_use whose command matches `git commit` → `commit`, `git push` → `push`, the project's test/deploy command → `test`/`deploy`; every `rate_limit_event` → `usage` with the raw info (Plan B reads these).
- Outcome: any `rejected` rate limit → `limit_hit` (last `resetsAt`); else result `is_error` or non-zero exit → `error`; else `ok`.

- [ ] **Step 1: Failing tests:** each fixture yields the expected outcome; ok fixture yields `commit`, `push`, `deploy` events; limit fixture yields `limit_hit` with `resetsAt === 1796200000` and ≥1 `usage` event; garbage line → `error` event, no throw.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Commit `feat: parse claude stream-json into events and outcomes`.

### Task 7: Coordinator supervisor

**Files:** Create `src/coordinator/supervisor.ts`, `src/coordinator/worktree.ts`, `src/coordinator/prompt.ts`, `src/coordinator/result.ts`, tests beside; `test/fixtures/fake-claude.mjs` (replays the JSONL named by env `FAKE_CLAUDE_FIXTURE`, optionally writes `FAKE_CLAUDE_RESULT` JSON to `$BULLPEN_RESULT_FILE`, exits with `FAKE_CLAUDE_EXIT`).

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces:
  - `prepareWorktree(git: GitRunner, repoDir: string, worktreeDir: string, ticketId: string): Promise<void>` (clone if missing, `fetch`, `worktree add -B bullpen/<ticket> <dir> origin/main`); `removeWorktree(...)`; `type GitRunner = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>`.
  - `buildCoordinatorPrompt(ticket: WorkbenchTicket, project: ProjectConfig, directive: Directive): string` — states the lifecycle (work in this worktree → run `testCommand` → rebase on `origin/main` and push to `main` → run `deployCommand` with `WORKBENCH_TASK_ID` and `KEG_AGENT` set → verify `healthUrl` → write result file), the result-file schema, that it must not touch Workbench, and the directive text.
  - `const CoordinatorResult = z.object({ status: z.enum(['done','blocked']), summary: z.string().min(1), evidence: z.object({ commit: z.string(), release_id: z.string(), image: z.string(), job_id: z.string(), url: z.string(), health: z.string() }).partial(), blocker_reason: z.string().optional() })`; `readResult(path: string): CoordinatorResult | undefined` (undefined on missing/invalid; `done` without `evidence.release_id` and `evidence.health` is invalid).
  - `class Supervisor` with constructor deps `{ db, redactor, config: AppConfig, workbench: (agent: string) => WorkbenchClient, getSecret, git: GitRunner, spawnClaude: (args: string[], opts: { cwd: string; env: Record<string, string> }) => ChildProcessLike, now: () => Date, heartbeatMs: number }`; methods `dispatch(input: { project: string; ticket: string; directiveId: number | undefined }): Promise<GuardResult & { runId?: string }>`, `stop(runId: string, reason: string): Promise<void>`, `message(runId: string, text: string): Promise<void>` (v1: records an `answer` event and appends to the next retry prompt; live injection is out of scope), `reconcileOnStartup(): Promise<void>`, `activeRuns(): RunSummary[]`. `runs.status` values: `running`, `done`, `blocked`, `released`, `interrupted`, `lost_claim`, `stopped`.
- Run env: `CLAUDE_CODE_OAUTH_TOKEN`, `GITHUB_TOKEN` + git credential helper via `GIT_CONFIG_COUNT/KEY/VALUE` (`credential.https://github.com.helper` = `!f(){ echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f`), `KEG_URL`, `KEG_CONNECT_IP`, `KEG_TOKEN_FILE`, `KEG_AGENT=bullpen-coord-<project>-<ticket>`, `WORKBENCH_TASK_ID`, `BULLPEN_RESULT_FILE`. Nothing else from `process.env` except `PATH` and `HOME`.
- Finalize: `done` result → `updateTicket(status 'done', result: summary + evidence JSON)`; `blocked` or invalid/missing result → `status 'blocked'` with `blocker {cause:'verification', reason, resolution:{owner:'agent', action:'Leon reviews'}}`; `limit_hit` → `release` (back to Ready) + `usage_pause` event with `resetsAt`; `error` → retry once, then blocked. Always: `run_end` event, delete keg token file, remove worktree, clear slot.

- [ ] **Step 1: Failing tests** (fake git, fake Workbench, fake-claude): `happy path → ticket done with evidence, events run_start…done…run_end`; `refuses without directive and logs refused`; `second dispatch same repo → repo_busy`; `missing result file → blocked "coordinator produced no valid result"`; `limit fixture → released, usage_pause with resetsAt`; `heartbeat 409 kills the process, outcome lost_claim, no further Workbench writes`; `reconcileOnStartup marks running rows interrupted, releases claim, removes worktree`; `run env contains no keys beyond the allowlist and keg token file is deleted after run`; `event log has no registered secret after a run`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Commit `feat: coordinator supervisor`.

### Task 8: Telegram adapter

**Files:** Create `src/telegram.ts`, `src/telegram.test.ts`.

**Interfaces:**
- Produces: `createTelegram(opts: { token: string; ownerId: number; fetch: typeof fetch; onMessage: (text: string) => Promise<void>; log: (e: NewEvent) => void })` returning `{ pollOnce(): Promise<void>; send(text: string): Promise<void>; run(signal: AbortSignal): Promise<void> }`. Long-poll `getUpdates?timeout=50&offset=<last+1>`; `sendMessage` to `ownerId`; messages over 4096 chars split on line boundaries.

- [ ] **Step 1: Failing tests:** `owner message calls onMessage`; `non-owner message dropped and logged telegram_rejected with sender id only`; `offset advances past every update incl. rejected`; `long text split into ≤4096 chunks`; `network error in pollOnce logs error and does not throw`; the bot token never appears in logged events.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Commit `feat: telegram adapter locked to owner`.

### Task 9: Leon (Chief of Staff)

**Files:** Create `src/leon/tools.ts`, `src/leon/agent.ts`, `src/leon/persona.ts`, tests beside.

**Interfaces:**
- Consumes: Supervisor, directives, Workbench/Keg clients, Telegram `send`.
- SDK (verified in 0.3.334 typings): `query({ prompt, options }): Query` (async iterable of `SDKMessage`); `tool(name, description, zodRawShape, handler)`; `createSdkMcpServer({ name, version, tools })`; options used: `systemPrompt`, `model`, `mcpServers`, `allowedTools`, `tools: []` (no built-in tools), `permissionMode: 'dontAsk'`, `resume`, `cwd`, `env`, `pathToClaudeCodeExecutable`. Result message `type:'result'` carries `session_id` and (success) `result`.
- Produces:
  - `buildLeonTools(deps): SdkMcpToolDefinition[]` with exactly: `create_ticket`, `update_ticket`, `list_queue`, `dispatch`, `message_coordinator`, `stop_coordinator`, `create_directive`, `list_directives`, `service_status`, `ask_kevin`. (`create_job`/`update_job`/`list_jobs`, `usage_status` arrive in Plan B.) `create_ticket` requires `directive_id` and labels the ticket `directive:<id>`; `ask_kevin` sends via Telegram and records an `ask` event.
  - `type QueryFn = typeof query`; `createLeon(deps: { query: QueryFn; db; tools; model: string; env: Record<string, string> })` returning `{ handle(text: string, source: 'telegram'): Promise<string> }` — resumes `conversations.sdk_session_id` for id `main`, stores the new session id, records `message` events for Kevin's text and Leon's reply, returns the reply text. Model default `claude-opus-5-5`.
  - `LEON_SYSTEM_PROMPT` in `persona.ts`: Leon, chief of staff; Kevin works at directive level only; ask first for cases F–J (spec §5.3 table, verbatim case names); never write code; every dispatch names a directive.

- [ ] **Step 1: Failing tests** (fake `query` yielding scripted messages): `handle resumes stored session and persists new session_id`; `reply text returned and both messages logged`; `tool list names match exactly`; `create_ticket without directive_id rejected by schema`; `dispatch tool calls supervisor and returns guard reason on refusal`; `options pass tools: [] and allowedTools = mcp__bullpen__<each>`.
- [ ] **Step 2:** Run → FAIL; implement; run → PASS.
- [ ] **Step 3:** Commit `feat: Leon on the Agent SDK`.

### Task 10: Wiring, container, deploy

**Files:** Create `src/main.ts`, `src/health.ts`, `Dockerfile`, `.dockerignore`, `keg.json`, `docs/OPERATIONS.md`; test `src/health.test.ts`.

**Interfaces:**
- `main.ts`: load config → open DB → seed directive 0 → secrets → clients → `reconcileOnStartup()` → Leon → Telegram `run` → HTTP server on `PORT` (default 8410) serving only `GET /healthz` (200 `{ok:true}` when DB opens) and `GET /readyz` (200 when Telegram polled successfully within 120 s). SIGTERM: stop polling, kill coordinators via `stop(..., 'shutdown')` (leaves rows for reconcile), close DB.
- `Dockerfile`: `node:24-bookworm-slim`; apt `git python3 ca-certificates`; `npm i -g @anthropic-ai/claude-code@2.1.332`; non-root UID/GID 1000; `/data` volume; `CMD ["node","dist/main.js"]`.
- `keg.json`: `{"schema_version":1,"service":"bullpen","prepare":["npm","run","build"],"include":["Dockerfile","package.json","package-lock.json","dist","config"],"requirements":{"container_port":8410,"health_path":"/healthz","persistent":true,"user":"1000:1000"}}`.
- `docs/OPERATIONS.md`: env vars, secret paths, first-boot steps (clone `jonas-config` into `/data/repos/jonas-config`), how to stop all coordinators. No secrets.

- [ ] **Step 1: Failing test:** `healthz 200; readyz 503 until markPolled() then 200`.
- [ ] **Step 2:** Implement; `npm test` all green; `docker build .` locally succeeds.
- [ ] **Step 3:** Commit `feat: wire main, container and keg manifest`; push to origin.
- [ ] **Step 4 (needs BULLPEN-3 done):** deploy via Keg (`../jonas-config/scripts/keg deploy` from repo root with `WORKBENCH_TASK_ID`, `KEG_AGENT`); verify `/healthz`; smoke test over Telegram: "list directives" → directive 0; dispatch one small Ready overpour ticket; record release_id, image, job_id, health and the run's events as evidence.

## BULLPEN-3 human/infra prerequisites (Kevin + Keg request)

1. Telegram bot via BotFather → `kv/projects/bullpen/telegram-bot-token`; Kevin's numeric user ID → env `TELEGRAM_OWNER_ID`.
2. `claude setup-token` → `kv/projects/bullpen/claude-oauth-token`.
3. GitHub fine-grained token (contents read/write on overpour, vivisualizer, read on jonas-config) → `kv/projects/bullpen/github-token`.
4. Keg service credentials for `overpour` and `vivisualizer` (`POST /api/credentials`) → `kv/projects/bullpen/keg-token-<service>`.
5. `agent-bullpen` AppRole secret-id file mounted for the container.
6. Keg registration of `bullpen` (persistent, `/data` volume UID 1000) and a private authenticated route; container must reach Workbench, Keg and OpenBao (network mode is Keg's call — file as a Keg request).
7. Re-verify usage reading under `CLAUDE_CODE_OAUTH_TOKEN` (research risk: setup-token may lack the profile scope for `get_usage`) — informs Plan B.
