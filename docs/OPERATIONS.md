# Bullpen operations

## Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `WORKBENCH_URL` | yes | Workbench base URL |
| `KEG_URL` | yes | Keg base URL |
| `KEG_CONNECT_IP` | no | Passed to coordinators for reaching Keg; empty counts as unset |
| `BAO_ADDR` | yes | OpenBao address |
| `BAO_ROLE_ID` | yes | AppRole role id for `agent-bullpen` |
| `BAO_SECRET_ID_FILE` | yes | Path of the mounted AppRole secret-id file |
| `TELEGRAM_OWNER_ID` | yes | Kevin's numeric Telegram user id; all other senders are dropped |
| `BULLPEN_GIT_NAME` | yes | Name coordinator commits are authored and committed under (commits are made on Kevin's behalf) |
| `BULLPEN_GIT_EMAIL` | yes | Email coordinator commits are authored and committed under |
| `BULLPEN_DATA_DIR` | no | Data directory, default `/data` |
| `BULLPEN_COORD_UID` / `BULLPEN_COORD_GID` | no (image sets both to `1001`) | Unprivileged uid/gid coordinators and supervisor git run as. Both or neither; integers > 0. Unset = no isolation (local dev), logged once at startup as `isolation_disabled` |
| `PORT` | no | Health server port, default `8410` |

There are no defaults pointing at live hosts. A config error or unavailable secret
logs one line to stderr (no secret values) and exits 1.

## Secrets

Read through OpenBao (AppRole `agent-bullpen`), KV v2, field `value`, under `kv/projects/bullpen/`:

- `telegram-bot-token`
- `claude-oauth-token`
- `github-token`
- `keg-token-overpour`

## Managed projects

`config/projects.json` lists the projects coordinators work on. Day one: `overpour` only.
`vivisualizer` is left out until Keg owns its deploy (its `homelab:deploy` still uses
docker-over-ssh); re-adding it also needs a `keg-token-vivisualizer` secret.

## Coordinator isolation (Ruling R16)

The Bullpen main process runs as root inside its container (still no Docker socket; `keg.json`
`"user":"0:0"`). Coordinators (`claude`) and every git command the supervisor runs execute as the
unprivileged user `coord` (uid/gid 1001, created in the image). A prompt-injected coordinator
therefore cannot read Bullpen's environment (`/proc/1/environ`), the database, Leon's sessions or
the AppRole secret-id, and cannot write directives.

What a coordinator gets: its worktree, `HOME=/data/coord-home` with
`CLAUDE_CONFIG_DIR=/data/coord-home/.claude`, its own run dir (result file and Keg token file),
and an env allowlist (Claude OAuth token, GitHub token via credential helper, git identity,
`KEG_URL`/`KEG_TOKEN_FILE`/`KEG_AGENT`, `WORKBENCH_TASK_ID`, `BULLPEN_RESULT_FILE`, `PATH`).
Nothing `BAO_*`, `TELEGRAM_*`, `WORKBENCH_URL` or a raw `KEG_TOKEN`.

The AppRole **secret-id file must be owned by root, mode 0400** on the host mount
(`BAO_SECRET_ID_FILE`). Bullpen does not chmod it (it is usually a read-only bind mount).

**Residual risk:** concurrent coordinators share uid 1001. One coordinator could read another
running coordinator's worktree, run dir and Keg token (the run dir names are random UUIDs and
`/data/run` is not listable, but that is obscurity, not isolation). Day one runs one project, so
at most one coordinator runs at a time. Per-run uids would close this.

## Data layout (`/data`, persistent volume)

| Path | Owner / mode | Contents |
|---|---|---|
| `/data` | root 0711 | traversable by coord, not listable |
| `bullpen.db` (+ `-wal`, `-shm`) | root 0600 | SQLite database (events, runs, directives, conversations) |
| `claude-leon/` | root 0700 | Leon's `CLAUDE_CONFIG_DIR` (resumable sessions) |
| `repos/` | coord 0700 | one clone per project plus worktrees `repos/<project>--<ticket-id>` |
| `repos/jonas-config` | coord | required sibling clone, so a project's `../jonas-config/scripts/keg` resolves |
| `coord-home/` | coord 0700 | coordinator HOME; Claude Code creates its config dir `.claude/` inside it (npm cache etc. too) |
| `run/` | root 0711 | traversable, not listable |
| `run/<run-id>/` | coord 0700 | per-run result file; `keg-token` (coord 0600) is deleted at run end |

Bullpen creates and fixes this layout at every start. Root only touches these top-level entries:
it never creates, chmods or chowns anything inside a coord-owned tree, never chowns recursively,
and never follows a symlink (lstat check, then fchmod/fchown through `O_NOFOLLOW` descriptors).
A layout path that is a symlink or of the wrong type is left untouched and logged as an `error`
event with `stage: data_layout`. Per-run dirs are created exclusively (`mkdir` without `-p`) and
the Keg token with `O_EXCL`, so a pre-planted link makes the run's setup fail instead of
redirecting the write.

### Migrating a volume from the uid-1000 image

Before the first start of the isolated image, as root on the host (or `docker run --rm -u 0`
with the volume mounted), hand the existing repos to coord once:

    chown -R 1001:1001 /data/repos

Everything else is fixed at startup (DB files and `claude-leon` are reclaimed for root).

## First boot

1. Provide the env vars and mount the secret-id file (root-owned, mode 0400).
2. Clone `jonas-config` into the volume: `git clone <jonas-config repo URL> /data/repos/jonas-config`
   (as uid 1001 / coord, or chown it `1001:1001` afterwards, with read access to the repo).
3. Start the container. `GET /healthz` is 200 once the DB opens; `GET /readyz` is 200 after
   a successful Telegram poll within the last 120 s.
4. Directive #0 ("work the Ready queue") is seeded automatically at first start.

## Stopping coordinators

- Everything: send SIGTERM to the container (or SIGINT). Bullpen stops Telegram polling,
  stops each active coordinator with reason `shutdown`, closes the server and DB, exits 0.
  Run rows stay `running` so the next start reconciles them (claims released, runs marked interrupted).
- One run: ask Leon on Telegram to stop it (the `stop_coordinator` tool). The coordinator's
  process group gets SIGTERM, then SIGKILL after 10 s; the ticket moves to backlog (or is
  released if that fails).
- Runs are cut off after 2 h wall-clock; the ticket is blocked with "timed out after 2h".

## Deploy-time isolation checks

Run inside the container after deploying the isolated image (`docker exec -u 1001 bullpen ...`
via Keg's exec/log tooling or the runbook route). Each of these must **fail** as coord:

- `cat /proc/1/environ`, and `cat /proc/<node pid>/environ` (find it with `ps -o pid,uid,cmd -e`)
- `cat /data/bullpen.db` and `sqlite3 /data/bullpen.db "INSERT INTO directives ..."` (or `node -e` with `node:sqlite`)
- `cat "$BAO_SECRET_ID_FILE"` (path from the container config)
- `ls /data/claude-leon`, `ls /data/run`

And these must **work** during a real run:

- `ps -o uid,gid,cmd -e` shows `claude` (and its git/npm children) under uid 1001, node under 0
- `id` from the coordinator shows uid/gid 1001 with no root supplementary groups
- the coordinator commits and pushes to `main`, runs the test command, deploys through Keg, and writes its result file
- `ls -l /data/run/<run-id>/` shows `keg-token` owned 1001 mode 0600 during the run, gone afterwards
- `stat -c '%U %a' /data /data/bullpen.db /data/claude-leon /data/run /data/repos /data/coord-home` matches the table above
- `/data/coord-home/.claude` exists after the first run, owned by coord (Claude Code created it)
- as coord, `ls -la /tmp`: no world-readable root-owned files from Leon's Claude Code process
- the event log has no `error` event with `stage: data_layout`
- the event log has no `isolation_disabled` event since the deploy
