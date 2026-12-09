# Bullpen: from a project idea in Telegram to a working prototype on Jonas (BULLPEN-76)

Status: approved by Kevin on 2026-12-07 with the changes below. Where the rest of this document differs, this section wins.

## Kevin's decisions (2026-12-07)

1. **Address:** `<name>.protos.example.test`, private like every other `example.test` service. No new domain to buy and no
   public link. The wildcard name already resolves to Jonas; Caddy needs a `*.protos.example.test` certificate.
   This drops the separate-domain protection: prototype pages are same-site with Keg, keg-stamper's forms, Workbench
   and Bullpen. So before the first prototype goes live (builder's call, part of ticket 2):
   - those services refuse state-changing browser requests and WebSockets whose `Origin` is not their own;
   - their login cookies are host-only with the `__Host-` prefix, so a prototype page cannot plant or replace them;
   - none of them allows `*.example.test` through CORS.
   - the proxy adds a Content-Security-Policy to every prototype page that limits scripts, requests, forms, frames and
     images to the prototype's own address. Prototype code runs in Kevin's browser, which can reach the LAN and tailnet
     even though the container cannot.
   The proxy-side source check and the container's network limits stay.
2. **No limit on the number of prototypes.** The cap of 5 goes away. Builder's call: Keg refuses to start another one
   only when Jonas is short of memory or disk, and says so. Instead of 3 requests a day, at most 3 requests may wait
   for Kevin's tap at once. Stale prototypes are still asked about after 14 days and stopped after 30.
3. **Run budgets apply to automation only.** The 6 runs cover what Bullpen starts by itself for a first version, and the
   4 per round cover its own follow-ups. Changes Kevin asks for have no run limit. The account's usage limits
   still apply to both.
4. **Each prototype gets its own semi-temporary Telegram bot**, made through the botkit manager (@kegfatherbot). Showing
   the prototype in stages, asking for feedback and iterating all happen there, not in Leon's chat.

How the prototype bot works (builder's calls, following botkit's existing flow):

- After "Build it", the manager offers a bot freed by a dropped prototype, or sends the link that creates a new one.
  Telegram needs Kevin to confirm a new bot, so that is one extra tap. The build does not wait for it: until a bot is
  connected, updates go to Leon's chat.
- Botkit holds the bot's token and limits the bot to Kevin. The prototype's container, coordinators and Bullpen never
  see it.
- Stages: the plan in a few lines, then the first clickable version, then the checked version, then each round of changes. Each
  message says in plain words what is new, what to try and one question at most, with the link. No ticket codes, file
  names or release numbers.
- Bullpen hands botkit the stage messages; botkit hands Bullpen Kevin's replies over an authenticated internal
  endpoint. A reply counts as Kevin's request for **that prototype only**: it can file and start change tickets there,
  and say keep or drop. It can never approve anything in keg-stamper, start work in another project, or use the usage
  override. Bullpen enforces this from the bot's identity, not from the message text.
- On drop, botkit disconnects the bot and keeps it for the next prototype, renamed. Deleting a bot for good is Kevin's
  step in Telegram.

Added build ticket, after 6: **BOTKIT + BULLPEN:** the prototype bot above. It is part of the smallest working version.

## Summary (the short version for Workbench)

- **Flow:** Kevin tells Leon an idea in Telegram; Leon asks up to three questions, sends a four-field brief, and Kevin
  taps **Build it** once in keg-stamper. Keg creates a private repo, a boxed Keg service and its private address;
  Bullpen picks the project up from Keg's catalog (no Bullpen release), files research, build and smoke-test tickets,
  and Leon sends the link and what to try. Kevin replies with changes, "keep" or "drop".
- **Recommended approach (C of A/B/C):** a separate GitHub org for prototypes with a GitHub App installed only there;
  the App key stays with Keg; coordinators get a one-repo, one-hour token per run. Nothing can reach Kevin's own repos.
- **The box:** Keg's fixed "prototype" profile: tailnet-only address, 256 MiB / 0.5 CPU, own data folder, no secrets,
  no LAN, tailnet, Jonas or control-plane access, at most 5 at once. Anything more is a separate tap.
- **Secrets:** fake it first; a real key is held by a Keg egress proxy, never in the container, and gates deploys.
- **Usage:** P3, one prototype building at a time, a run budget per prototype; stale ones are asked about after 14
  days and stopped after 30.
- **Kevin's steps:** about 45 minutes once on the laptop; per project, one tap and no laptop.
- **Build:** 10 tickets, the first 7 give a working end-to-end version (listed at the end).
Builds on: `2026-12-03-self-deploy-and-expansion-design.md` (Keg gate, keg-stamper taps, minted credentials),
BULLPEN-61/62 (per-project GitHub tokens, guarded push), BULLPEN-77 (weekly usage pacing).

## Why

Kevin, 2026-12-07: when he tells Leon "I have a new project idea", Leon should set up a repo, research and plan it, build
the prototype or MVP and deploy it on Jonas, so he can play with it without coming back to the laptop.

**Target per project:** one approval tap and no laptop.

## What blocks this today

| Gap | Why it matters |
|---|---|
| Bullpen cannot create repos; its GitHub token covers only repos Kevin picked | a new repo is out of reach |
| A new project means editing `config/projects.json` and a Bullpen release | every idea needs a deploy of Bullpen itself (often a Keg tap) |
| Keg's tap approvals (catalog proposals, INFRA-84) cannot add a service | no Keg service, so no deploy target |
| Leon cannot create Workbench projects or the first tickets | nothing for coordinators to work |

## The conversation (all Telegram)

```
Kevin:  I have a new project idea! A page where I log what I ate and it guesses how my
        stomach will feel tomorrow.
Leon:   Two questions that change what I build:
        1. Just you, or friends too? (just you = no login)
        2. Guess from simple rules, or call an AI model? (AI needs an API key you'd add)
Kevin:  just me, rules for now
Leon:   Brief, "gut-check":
        Does: log meals from your phone, tag foods, a next-day guess from simple rules, a history page.
        Leaves out: login, AI, notifications, export.
        Stack: node-sqlite (the proto template: Node + TypeScript, SQLite, one container).
        Effort: 3 tickets, about 4 coordinator runs, roughly 6% of the weekly limit. Done tonight if usage allows.
        Approve in keg-stamper ↓
keg-stamper: New prototype "gut-check" (profile: prototype; 3 of 5 slots in use).
        Repo keg-protos/gut-check (private), Keg service proto-gut-check, private address only.
        Brief (as Keg received it, in full):
        Does: log meals from your phone, tag foods, a next-day guess from simple rules, a history page.
        Leaves out: login, AI, notifications, export.
        Stack: node-sqlite.  Effort: 3 tickets, ~4 runs, ~6% weekly.
        Brief id 7f3a91c2.
        [Build it]  [No]
Kevin:  (taps Build it)
Leon:   Setting it up: repo ✓, Keg service ✓, Workbench project GUT ✓. Research and plan first.
…a few hours later…
Leon:   gut-check is up: https://gut-check.protos.example.test (tailnet only)
        Try: log today's lunch, tag "spicy", open Tomorrow. Known gap: no editing of past meals.
        Reply with changes, or say keep or drop.
Kevin:  add editing past meals, and make the tomorrow page the home page
Leon:   Filed GUT-4 and GUT-5, I'll message when they're live.
…later…
Kevin:  drop gut-check
Leon:   Dropped: service stopped and removed, repo archived, data kept 30 days in case you change your mind.
```

Rules for the questions: at most three, and only ones whose answers change the brief (users, auth, external APIs,
data that must persist). Everything else Leon decides and writes into the brief's "leaves out" line.

## Who holds the GitHub power: approaches

### A. Keg creates repos in Kevin's own account after the tap

Keg holds a fine-grained PAT with repository creation rights on `keving3ng`; after Kevin's tap it creates the repo
from the template and adds it to the Bullpen token's repo list.

- Pro: no new GitHub org or App.
- Con: a fine-grained PAT that can create repos and grant access in `keving3ng` reaches every repo Kevin owns,
  including jonas-config, bullpen and workbench. A leak of Keg's vault is already bad, but this adds a direct path to
  rewriting those repos. PATs don't expire on their own, and adding repos to an existing token is not a REST call,
  so the "add to Bullpen's token" step does not work without Kevin.

### B. A GitHub App on Kevin's own account

An App installed on `keving3ng` with "selected repositories" that Keg expands per prototype.

- Pro: short-lived installation tokens (1 hour), tokens can be narrowed to one repo at mint time.
- Con: an App with `administration:write` on the personal account can create repos next to Kevin's real ones, and
  expanding the installation needs the App's own key, which then reaches anything the installation reaches. A key leak
  reaches every repo the App was ever installed on.

### C. A separate GitHub organisation for prototypes, with a GitHub App installed only there (recommended)

A new org, for example `keg-protos`, owned by Kevin. One GitHub App ("keg-protos-builder") is installed **only on
that org**, with `administration:write` (create and archive repos) and `contents:write`. The App's private key lives
in the vault at a Keg-only path (the secret store), which Bullpen's secret-store role and coordinators cannot read.

- Keg creates the repo after Kevin's tap and seeds it from the pinned template commit (below).
- For each coordinator run Keg mints an installation token narrowed to **one repo**, `contents:write` only, 1 hour,
  the same way it mints deploy credentials today (deployers: `bullpen`). Bullpen passes it to the coordinator as the
  project's `github_token_secret` equivalent (BULLPEN-61), so nothing new runs with a long-lived token.
- A leaked token, or even the App key, reaches only prototype repos. Kevin's own repos are not in the org and the App
  is not installed on them.
- Cost: a one-time org and App setup (below), part of the 45 minutes of one-time steps.

**Recommendation: C.** It is the only option where the new GitHub power cannot reach Kevin's existing repos at all,
and Keg already has the pattern (vault-held root credential, per-run minted narrow credential, Kevin's tap through
keg-stamper which Bullpen cannot forge). Coordinators never hold the App key and never hold a token for more than
their own prototype repo.

## The "prototype" profile in Keg

One tap can safely cover repo, Workbench project, Bullpen entry and Keg service only because every prototype is
forced into the same small box. Keg applies the profile from its own catalog and **ignores any repo-side `keg.json`
field that would loosen it**.

| Limit | Value |
|---|---|
| Network | own Docker network per prototype, **IPv4 only** (no IPv6 address or route, so no IPv6 ULA, link-local or tailnet path), no route to other containers. Blocked by Keg's egress rules: LAN ranges (10/8, 172.16/12, 192.168/16), the tailnet (100.64.0.0/10), link-local and metadata (169.254/16), loopback and every address of Jonas itself (its LAN, tailnet and public WAN addresses, so no hairpin to host-published ports), and Keg's, the vault's, Workbench's and Bullpen's addresses whatever they resolve to. Public internet egress allowed (npm, public APIs) while the prototype holds no secret |
| Address | private only: `<name>.protos.example.test`, on a **separate registrable domain** so prototype pages are not same-site with `example.test`: they cannot set or read `example.test` cookies or get around SameSite/CSRF protections of Keg, keg-stamper's forms, Workbench or Bullpen. A public DNS name that resolves only to Jonas's tailnet address; Keg's proxy serves it with a wildcard certificate for `*.protos.example.test` (Let's Encrypt DNS-01, as for example.test) and accepts requests only from Kevin's own tailnet devices. The tailnet ACL does that for other machines, but traffic
from Jonas to its own tailnet address never crosses the ACL, so Keg's proxy also checks the source address itself and
refuses anything from Jonas's own addresses or Docker networks (Keg's health watch probes the container directly); no public ingress, no Cloudflare route |
| Memory / CPU | 256 MiB, 0.5 CPU, no swap |
| Data | its own folder `/mnt/user/appdata/protos/<name>` (1 GiB quota), mounted at `/data`; no other host mounts |
| Secrets | none. No vault path, no env from the vault |
| Privileges | non-root user, no privileged mode, no extra capabilities, no Docker socket |
| Count | at most 5 active prototypes; a 6th request is refused with "drop one first" |
| Request rate | at most 3 prototype requests per day from Bullpen (a misbehaving Leon cannot flood Kevin with taps) |
| Deploys | `deployers: ["bullpen"]`, routine (no per-deploy tap) **only while the prototype holds no secret**. Without a secret, what is inside the box is the prototype's own `/data` (only what Kevin typed into it), and coordinator-written code can always send that out over public egress; the brief and the link message say so ("don't put anything private in a prototype"), and Kevin accepts that with the tap. A prototype with a secret switches to gated deploys (see "API keys and logins") |

Anything beyond the profile (a public URL, a secret, more memory, access to another service, a login callback)
is a separate keg-stamper request that names exactly what it adds. That request never rides on the "Build it" tap.

## How projects register without a Bullpen release

`config/projects.json` stays the list of Kevin's hand-picked projects. Prototypes come from a second, runtime
source: **Keg's catalog**, which Bullpen reads but cannot write.

- Bullpen already reads `/api/context` for deployers. It adds: every catalog service with `profile: "prototype"` and
  `state: "active"` becomes a Bullpen project with a fixed shape: name `proto-<name>`, repo
  `https://github.com/keg-protos/<name>.git`, `test_command: ["npm","test"]` (from the template), `deploy.kind: keg`,
  no `health_url` (the tailnet ACL keeps Bullpen and coordinators out of prototypes; Keg's own health watch checks
  `/healthz` from inside its proxy and reports the result, which Bullpen reads), Workbench project id from the catalog
  entry.
- Leon cannot add, edit or widen these entries. The only way a prototype appears is Kevin's tap, because only Keg
  writes the catalog, and Keg writes a prototype entry only after the tap.
- A name clash with `projects.json` is refused; prototypes never join `PROTECTED_PROJECTS`, and nothing in a
  prototype entry can point at a repo outside `keg-protos`.
- Prototype projects are always `delivery: push` to main of their own repo; the minted token reaches nothing else,
  so guarded push (BULLPEN-62) is not needed.

## Setup after the tap (no laptop)

1. Leon's new `propose_prototype` tool sends Keg a prototype request: name, template, and a brief made of **exactly
   four fields**: `does`, `leaves_out`, `stack` (exactly one template name, such as `node-sqlite`) and `effort`, the others plain text of at most
   300 characters. Keg refuses any other field or a longer value. Keg stores it as `pending_approval` and keg-stamper
   posts it to Kevin **showing all four fields in full, as Keg received them**, with a brief id: the first 8 hex
   characters of the SHA-256 of the brief, for Kevin's eye; code always compares the full hash. Nothing in the brief is
   hidden from the tap, so Leon cannot slip in instructions Kevin never sees. Bullpen cannot approve it, and a Leon
   that showed Kevin a different brief in chat is caught because the tap shows Keg's copy.
2. Kevin taps **Build it**. Keg, in order: creates an empty private repo `keg-protos/<name>` (not GitHub's
   create-from-template, which always copies the template's current HEAD), fetches `proto-template` at the pinned
   SHA and pushes that tree as the first commit; adds a repository ruleset on `main` that blocks force pushes and
   branch deletion (the App's `administration:write`; coordinator tokens cannot change rulesets);
   adds the catalog entry with the prototype profile and `deployers: ["bullpen"]`; creates the data folder and the
   proxy route (the wildcard DNS name and certificate already cover it, so there is no per-prototype DNS step). Any
   failed step rolls back the earlier ones and keg-stamper says which step failed.
3. Bullpen sees the new catalog entry on its next read (heartbeat or a Keg webhook), creates the Workbench project
   with Bullpen's own token, and files the first tickets with the brief bound into the description:
   - `<P>-1 Research and plan` (writes `PLAN.md`: data model, screens, what to try, known gaps; P3);
   - `<P>-2 Build the prototype` (depends on 1; implements `PLAN.md`, tests, deploys; P3). The hash-bound brief bounds the build: `PLAN.md` may only
     detail it, never widen it (no item from `leaves_out`, no extra services, secrets or profile changes, which the
     profile refuses anyway). The build prompt carries the brief and says so, and the smoke-test ticket checks
     `PLAN.md` against the brief;
   - `<P>-3 Smoke test and link` (depends on 2; runs the "what to try" steps against a local build in
     the worktree, reads Keg's health-watch result for the deployed release, then reports).
   Bullpen files them on a later heartbeat or Keg webhook, not in Kevin's chat turn, so their authority is defined by
   the tap, not by a turn: dispatch treats a prototype ticket as Kevin-approved only when its description is one of
   these three fixed templates filled with the four brief fields **and** the full brief hash matches the one Keg
   recorded as approved in the catalog entry (like BULLPEN-69's `Work it` fingerprint). Bullpen takes the brief from
   Keg's catalog entry, never from its own memory of the chat. Later change tickets come from Kevin's own typed turns
   (see "Changes"), under the existing rules.
4. Coordinators work them as normal Bullpen tickets; deploys go through Keg with a minted credential.
5. When `<P>-3` is done, Leon sends the link and "what to try" from `PLAN.md`.

### The starter template (`keg-protos/proto-template`)

Node 22 + TypeScript, Fastify or plain `node:http`, SQLite at `/data/app.db`, server-rendered pages that work on a
phone, `GET /healthz`, `npm test` with one smoke test, a Dockerfile that runs as non-root, and a `keg.json` with only
the fields the profile allows. A Python variant can come later; the profile does not depend on the stack.

Write access to the template reaches every future prototype, so it is bounded on its own:

- Keg refuses to mint any token for `proto-template` (and for any repo marked `template` in the org); it is never a
  Bullpen project, so no coordinator or Leon can push to it.
- The first version is written in a Kevin-run session on the laptop as part of the one-time setup and pushed with
  Kevin's own credentials; later changes are PRs that Kevin merges.
- Keg's catalog pins the template by **commit SHA** (changed only through Kevin's reviewed Keg config), and Keg
  seeds each new repo from that commit itself, so even a push to the template does not reach new prototypes until
  Kevin moves the pin.

## Changes, keep and drop

- **Changes:** Kevin's reply in his own turn becomes new tickets in the prototype's project (Leon's existing ticket
  tools, extended to prototype projects). No tap.
- **Keep:** marks the prototype `kept`: no stale reminders. It still stays in the box. Moving it to a public URL,
  secrets or Kevin's own account is a normal project migration, outside this design.
- **Drop:** Kevin's typed "drop <name>" in his own turn (button taps and system turns never qualify, like the usage
  override rule). Bullpen asks Keg to retire the service: Keg stops and removes the container, archives the repo
  through the App, tars the data folder and keeps it 30 days, removes the egress proxy and deletes any vault secret
  slot for that prototype at once (a restore asks for the key again; this is the one part of a drop that is not reversible, on purpose: losing a key
  costs Kevin one paste, keeping one for a dead prototype is a standing risk), frees the slot. Bullpen archives the Workbench project
  and the prototype disappears from its project list because the catalog entry is now `state: "archived"`.
  Keg cannot verify that Kevin typed the message, so it treats a drop request as Bullpen's word: everything except
  a secret stays reversible for 30 days (Kevin can say "restore" in keg-stamper), the data tarball is deleted only after keg-stamper
  has posted "gut-check data will be deleted on <date> [Keep data]" at least 7 days ahead, and every drop is listed in
  keg-stamper as it happens. With those, no tap is needed to drop.

## API keys and logins

The profile has no secrets, so the brief always says when an idea needs one, and Leon offers in this order:

1. **Fake it:** sample data or a stub, so the prototype still works (default for the first version).
2. **Kevin adds a key:** a separate keg-stamper request "give proto-<name> secret `<label>`". Keg creates an empty
   vault slot scoped to that one service, and keg-stamper replies with a single-use, tailnet-only link to a form where
   Kevin pastes the value from his phone. The key never passes through Telegram, Leon, Bullpen or a coordinator, and
   **it never enters the prototype's container either**: coordinator-written code could otherwise send it anywhere or
   serve it from an HTTP endpoint. Instead:
   - the request names the one API host the key is for (for example `api.openai.com`), and how the key is sent
     (a header name, or a query parameter);
   - Keg runs a small egress proxy for that prototype which adds the key to requests to that host only; the
     prototype calls `http://keg-egress/<host>/...` and never sees the key. The prototype's direct egress is then
     narrowed to nothing but that proxy;
   - the proxy strips the key from response bodies and headers it forwards back (some APIs echo it), and refuses
     redirects to other hosts;
   - every later deploy of that prototype is **gated**: it waits for Kevin's keg-stamper tap. The tap cannot ask Kevin
     to audit code from a phone; it exists so a deploy that spends the key's money is Kevin's choice. Kevin should still
     use a key with the smallest scope and spend limit the provider offers, because the prototype can **use** the key
     against that one API (that is the point), though it cannot read or leak it.
3. **Login with a third party (OAuth):** needs a callback URL and usually a public address, so it is outside the
   profile. Leon says so in the brief and leaves it out; Kevin can ask for a "graduate" later.

Prototypes themselves need no login: they are reachable only over Kevin's tailnet.

## Usage limits and stale prototypes

- Prototype tickets are **P3**, so the weekly pacer (BULLPEN-77) holds them first and Kevin's real projects keep
  their room. Kevin can still push one with the existing override ("build gut-check anyway").
- **One prototype builds at a time.** Other prototypes' tickets wait in Ready.
- **Run budget:** each prototype gets 6 coordinator runs for the first version and 4 per round of changes. When it is
  spent, Leon stops dispatching that prototype and asks Kevin in the morning brief ("gut-check used its 6 runs: keep going?").
- **Brief estimate:** the effort line uses the median run cost already tracked (`runs.usage_delta`).
- **Stale:** Keg records the last request to each prototype. After 14 days with no visit and no message about it,
  the morning brief asks "keep or drop gut-check?". After 30 days with no answer, Keg **stops** it (container off,
  repo and data untouched, slot still used). Only Kevin's "drop" deletes anything.

## Security boundaries

| New power | Who holds it | Boundary | What a misbehaving coordinator could reach |
|---|---|---|---|
| Create and archive repos | Keg only (App key in a Keg-only vault path) | App installed only on `keg-protos`; acts only after Kevin's tap or Kevin's typed "drop" | nothing: coordinators never see the key |
| Push to a prototype repo | coordinator, per run | minted installation token, one repo, `contents:write`, 1 hour. A run longer than that gets a fresh token through a git credential helper that presents **the run's own** Keg credential (the per-run, per-service credential Keg already mints for that coordinator), never Bullpen's minting credential; Keg returns a token only for the repo of the service that credential was minted for, and only while the run is live. The coordinator has no credential that can ask for another prototype's repo | its own prototype repo only; not Kevin's repos, not other prototypes |
| Create a Keg service | Keg, after the tap | prototype profile, cap 5, 3 requests a day | nothing directly; it can only ask Leon to ask Kevin |
| Deploy a prototype | coordinator via Keg minted credential | profile enforced by Keg, repo-side `keg.json` cannot loosen it; gated once the prototype holds a secret | arbitrary code inside a 256 MiB container with no secrets, no LAN, no tailnet, no other containers, no private path to Keg/vault/Workbench/Bullpen. Their public endpoints (Cloudflare-fronted example.test, Telegram) are reachable as from anywhere on the internet, but the prototype holds no credential for any of them, so it gets only what an anonymous internet client gets. It could use public internet egress (abuse, scraping) until Kevin drops it |
| Register a Bullpen project | Keg's catalog, read by Bullpen | fixed shape; repo must be in `keg-protos`; never protected | nothing: Bullpen does not write the catalog |
| Create Workbench projects and tickets | Bullpen (not coordinators) | only for a catalog entry Keg created after a tap | coordinators still never call Workbench |
| Secret for one prototype | Kevin through keg-stamper's form; held by Keg's per-prototype egress proxy | one vault slot per service, never in the container; proxy adds it only for the named host and strips echoes; prototype egress narrowed to the proxy; deploys gated | prototype code can make calls with the key against that one API (spend, data on that account), but cannot read, serve or send the key itself |
| Template repo | Kevin only | Keg never mints for it; new prototypes use the SHA pinned in Keg's catalog | nothing |
| Retire a prototype | Keg, on Bullpen's request | reversible 30 days except its vault secret, which is deleted at once; data deletion announced 7 days ahead in keg-stamper | nothing (coordinators cannot ask); see compromised Bullpen below |

A compromised Bullpen (Leon) can at most: send prototype requests (rate-limited, each needs Kevin's tap, which shows
Keg's copy of the brief), file and dispatch tickets in prototype projects, burn usage (P3 pacing and run budgets), and
retire any prototype (stop it and archive its repo; reversible for 30 days, and the data deletion is announced in
keg-stamper first; a prototype's secret is deleted at once and cannot be restored, so Kevin would have to paste the
key again), and read or send out whatever Kevin typed into a prototype (through the code its coordinators deploy). It cannot create repos, approve its own request, widen the profile, deploy to a prototype that
holds a secret without Kevin's tap, or reach Kevin's existing repos.

## Every step Kevin still does

**One time (laptop, about 45 minutes):**

1. Create the GitHub org `keg-protos`.
2. Create the GitHub App, install it on that org only, and put its key in the vault at the Keg-only path
   (one script, written by an agent and reviewed before he runs it, like K9 in the self-deploy plan).
3. Approve the Keg release with the prototype profile, the prototype request endpoint and repo minting
   (keg-stamper tap, or an admin deploy).
4. Approve the Bullpen release that reads prototypes from the catalog (keg-stamper tap).
5. Buy the separate domain (`protos.example.test` is a placeholder), point `*.protos.example.test` at Jonas's tailnet address and let Keg's proxy get the wildcard certificate (part of
   the reviewed script), and add the tailnet ACL rule that only Kevin's devices reach it.
6. Write the first `proto-template` in a laptop session and push it with his own credentials; Keg pins its SHA.

**Per project (phone):** answer up to three questions, tap **Build it** once, then optionally reply with changes,
"keep" or "drop". Optional extras, each its own tap: adding a secret, a bigger box.

## Reuse and overlap

- **keg-stamper approvals:** the "Build it" tap and the secret request are new keg-stamper request kinds, with the
  same rules as self-deploy taps (Kevin's chat id only, bound to the exact request, stale taps refused).
- **deploy-to-jonas skill:** the template's `keg.json` and Dockerfile follow it; the build ticket's prompt points at it.
- **Botkit plan (DOC-B858621F2C04):** solves "new bot without a laptop" the same way: a fixed profile plus one tap. The
  prototype profile should be a sibling of the botkit profile in Keg's catalog code (shared "profile" mechanism,
  separate limits). I could not read the plan from this run (coordinators may not call Workbench); the first build
  ticket checks it and merges the two profile mechanisms if they differ.
- **AGENTCONFIG-2 (workflow harness):** if it lands a reusable "research, plan, build" workflow, the three first tickets
  become one workflow run instead. Not checked from this run for the same reason; the Bullpen ticket below must
  check it before building its own ticket templates.

## Build tickets, in order (none filed until Kevin approves)

The smallest version that works end to end is tickets 1 to 7. 8 to 10 make it pleasant and safe to leave running.
Ticket 7 is a minimal drop so the 5-slot cap never fills for good before the full lifecycle lands.

1. **INFRA (human-step):** create `keg-protos`, the GitHub App and its vault key, buy the prototype domain and point `*.protos.example.test` at
   Jonas's tailnet address and add the tailnet ACL rule (Kevin runs the reviewed script; one-time steps 1, 2 and 5).
2. **INFRA:** Keg prototype profile: IPv4-only isolated network with the egress blocks listed above (including every
   Jonas address), the wildcard certificate and the proxy-side source check, limits, data folder, private address, cap, `keg.json` cannot
   loosen it. Shares the mechanism with the botkit profile.
3. **INFRA (human-step, laptop session):** `keg-protos/proto-template` repo following deploy-to-jonas, pushed with
   Kevin's own credentials; Keg pins its SHA and refuses to mint for it.
4. **INFRA:** Keg prototype request API (brief validation: exactly the four fields, 300 characters each, unknown
   fields refused; 3 requests a day; the 5-prototype cap) + keg-stamper "Build it" tap: create an empty repo seeded from the pinned template SHA
   with a ruleset blocking force pushes on main, catalog entry, data
   folder, proxy route with the source check; rollback on failure; the tap shows Keg's copy of the brief and its id; per-run one-repo token minting
   for `deployers: ["bullpen"]`, re-mintable only with the run's own per-service credential while the run is live.
5. **BULLPEN:** read prototype projects from Keg's catalog at runtime (fixed shape, refusals as above), and pass the
   minted repo token to coordinators through a credential helper that refreshes it for runs over an hour using the
   run's own per-service Keg credential.
6. **BULLPEN (+ BENCH if Workbench has no project-create API for Bullpen's token):** Leon's `propose_prototype` tool
   (questions, brief, effort estimate), Workbench project and first three tickets after Keg's confirmation, and the
   link message with "what to try" when the smoke-test ticket is done.
7. **INFRA + BULLPEN:** minimal drop: Kevin's typed "drop <name>" makes Keg stop the service, archive the repo and keep
   the data (no deletion yet), freeing the slot. Because Keg cannot verify the typed message, this ticket already
   includes the safeguards the no-tap drop relies on: keg-stamper posts every drop as it happens, and "restore" in
   keg-stamper unarchives the repo and restarts the service. Only data deletion waits for ticket 9.
8. **BULLPEN:** P3 pacing for prototypes, one building at a time, run budgets with the morning-brief question.
9. **INFRA + BULLPEN:** keep, data deletion after 30 days with the 7-day notice, and the 14/30-day stale rules.
10. **INFRA:** per-prototype secret request with the single-use tailnet form, the key-holding egress proxy (one host,
    echo stripping, no redirects), and gated deploys for prototypes that hold a secret.
