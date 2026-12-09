# Bullpen Plan C: web UI and office implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Kevin opens a private web page that shows Bullpen's live state (events, coordinators, queue, directives, jobs, usage, services) and an animated isometric office driven by the event log.

**Architecture:** Bullpen's existing HTTP server (port 8410, `src/health.ts`) gains:
- an authenticated read API;
- a WebSocket event stream;
- static UI assets built at image build time.

Access is Kevin-only. Kevin types `/web` in Telegram, and code replies with a one-time login link that sets a session cookie. v1 is **read-only**: nothing in the UI can act, including chat, which mirrors Telegram but does not send. The office is a three.js scene in the browser. The browser animates from the event stream; the server sends events only.

**Tech stack:** TypeScript (Node 24, `node:http`), the `ws` package for WebSocket, `esbuild` to bundle the browser code at build time (dev dependency), and `three` in the browser.

**Spec:** `docs/superpowers/specs/2026-11-29-bullpen-design.md` §5.7 (event log), §5.8 (web UI), §5.9 (office), and the mockup `docs/superpowers/specs/assets/office-v2-mockup.html`.

## Global Constraints

- **Read-only v1.** No endpoint changes state. Every route is GET, apart from the login exchange.
- **Kevin-only access:**
  - Every UI and `/api/*` route needs a valid session.
  - `/healthz` and `/readyz` stay open.
  - The session cookie is `HttpOnly`, `Secure` and `SameSite=Strict`, valid 12 h, and holds a random 32-byte id. The server stores only its SHA-256.
  - The login token is random (32 bytes), single-use, valid 10 min, and stored hashed.
- **Data hygiene:**
  - Event payloads are already redacted at write. The API applies the redactor again before sending.
  - Ticket text, coordinator output and Workbench or Keg text are shown as text only, never as HTML: no `innerHTML` with data.
  - CSP: `default-src 'self'`, no inline scripts.
- **No new runtime network calls** beyond Bullpen's existing clients. Queue, services and usage come from data Bullpen already holds (the heartbeat snapshot, pacer readings, the runs table).
- New dependencies (`ws`, `three`, `esbuild`) are a Keg dependency-class change, so the first self-deploy that adds them needs Kevin's tap, or they ship through a normal admin deploy.
- Code style as in the repo: no `any` or `!`, explicit return types, named constants, at most 2 nesting levels, one concept per file.

## Review Focus

1. **Session theft and fixation.** The login link is used once and can't be replayed. A cookie from before a restart still works if it is in the DB. A forged cookie gets 401. Tests `login token is single-use`, `forged cookie 401` (C1).
2. **XSS from ticket or coordinator text.** A ticket title like `<img src=x onerror=…>` renders as literal text in every panel and the office tooltip. Test `ui escapes untrusted text` (C3), done as a DOM test or a static check that no `innerHTML` reads data.
3. **WebSocket without a session.** An upgrade without a valid cookie is rejected before any event is sent. Test `ws upgrade requires session` (C2).
4. **Event flood.** A burst of 1000 events doesn't block the server. The stream batches, and a slow client is dropped after a bounded buffer. Test `slow client is dropped` (C2).
5. **Big history.** Replay on load is capped at 500 events and paginated by id. Test `history capped` (C2).

---

### Task C1: Kevin-only web sessions

**Files:**
- Create: `src/web/sessions.ts`, `src/web/auth.ts`, `src/web-command.ts`
- Modify: `src/store/db.ts` (table `web_sessions(id_hash TEXT PRIMARY KEY, kind TEXT, expires_at TEXT, used INTEGER)`), `src/owner-commands.ts` (the `/web` exact command), `src/health.ts` (routing hook)
- Test: `src/web/sessions.test.ts`, `src/web-command.test.ts`

**Interfaces:**
- Produces:
  - `issueLoginToken(db, now): string`, which returns a raw token and stores its hash with a 10-min expiry;
  - `exchangeLoginToken(db, token, now): string | undefined`, which marks the token used and returns a raw session id valid 12 h;
  - `sessionValid(db, cookieHeader, now): boolean`;
  - `requireSession(req, res, deps): boolean`, which writes a 401 and returns false when there is no valid session.
- `/web`, typed by Kevin, returns `Open https://bullpen.example.test/login?t=<token> within 10 minutes.` The reply is built in code.
- `GET /login?t=` sets the cookie and sends a 303 to `/`. A bad or used token gets 401 with a plain page.

- [ ] Steps: write tests (`login token is single-use`, `expired token rejected`, `forged cookie 401`, `session survives restart`, `/web only via owner command`), check they fail, implement, run `npm test`, commit.

### Task C2: Read API and event stream (BULLPEN-6)

**Files:**
- Create: `src/web/api.ts`, `src/web/stream.ts`
- Modify: `src/health.ts` (now the web server; rename the export if needed, but keep `/healthz` and `/readyz` behaviour identical), `src/store/events.ts` (`listEventsAfter(db, afterId, limit)` already exists as `listEvents`), `package.json` (add `ws`)
- Test: `src/web/api.test.ts`, `src/web/stream.test.ts`

**Interfaces:**
- GET routes, each needing a session and returning JSON:
  - `/api/events?after=<id>&limit<=500`
  - `/api/runs` (active and the latest 50 ended)
  - `/api/queue` (from the stored heartbeat snapshot)
  - `/api/directives`
  - `/api/jobs` (`listJobs`, prompts of unapproved jobs omitted)
  - `/api/usage` (pacer status)
  - `/api/services` (last health per service from heartbeat state)
  - `/api/holds`
  - `/api/chat?limit` (Kevin and Leon `message` events)
- WS `/api/stream`: on connect it sends `{type:'hello', lastId}`. Each new event row goes out as `{type:'event', event}`, polled from the DB every 1 s by a single server-side loop for all clients. A client whose send buffer exceeds 1 MB is closed.

- [ ] Steps: write tests (each route requires a session; `history capped`; `ws upgrade requires session`; `slow client is dropped`; payloads pass through the redactor), check they fail, implement, run `npm test`, commit.

### Task C3: Web shell (BULLPEN-14)

**Files:**
- Create: `web/index.html`, `web/app.ts`, `web/panels/*.ts`, `web/escape.ts`, plus build script `scripts/build-web.mjs` (esbuild, output `dist/web/`)
- Modify: the Dockerfile `build` stage runs the web build; `src/web/static.ts` serves `dist/web/` with CSP and cache headers; add `package.json` scripts.
- Test: `src/web/static.test.ts`, and `web/escape.test.ts` (run under node --test against the compiled module)

**Interfaces:**
- Layout per spec §5.8: office area (C4 mounts into `#office`), a right column with chat (read-only) and now/recent events, and bottom tabs Coordinators · Queue · Directives · Jobs · Usage · Services (Keg health) · Holds.
- Data comes from C2's API; live updates come from the stream.
- All text goes through `textContent` or `escape.ts`. Clicking a coordinator row shows its ticket and its last 10 events.

- [ ] Steps: write tests (`ui escapes untrusted text`, `static serves with CSP`, `unknown path 404 not index`), check they fail, implement, run `npm test`, build the image locally if possible, commit.

### Task C4: The isometric office (BULLPEN-15)

**Files:**
- Create: `web/office/scene.ts` (three.js room, pods per project, CoS office, whiteboard), `web/office/figures.ts` (faceted low-poly figures, hexagonal heads, coloured by project; CoS in gold), `web/office/animator.ts` (maps events to motions per spec §5.9's table), `web/office/state.ts` (pure event → office-state reducer)
- Test: `web/office/state.test.ts` (the reducer is pure and tested under node; rendering is not unit-tested)

**Interfaces:**
- `reduce(state: OfficeState, event: StoredEvent): OfficeState` is pure, and the animator reads its output.
- The motion mapping is exactly the spec's table:
  - dispatch → walk-to-pod
  - working → typing
  - deploy and health OK → celebrate
  - idle with an empty queue → sleep
  - stuck → scratch head with a red "?"
  - rollback → facepalm
  - ask → walk to the phone
  - usage_pause → dim, coffee
  - otherwise idle filler
- Clicking a figure shows its ticket and last events (reusing C3's detail view). Subagents appear and disappear on subagent_start/stop.
- Match the look of `office-v2-mockup.html`.

- [ ] Steps: write the reducer tests (one per mapping row, plus subagent start/stop), check they fail, implement the reducer, then the scene and animator, run `npm test`, check it by eye in a browser against a local Bullpen with fixture events, commit.

## Order and release

1. C1 → C2 → C3 → C4, each released through Keg with evidence on its ticket.
2. C2 adds `ws`, and C3 adds `esbuild` and `three`. These are dependency-class changes: ship them through a normal admin deploy, or expect Kevin's tap once gated self-deploy is on.
