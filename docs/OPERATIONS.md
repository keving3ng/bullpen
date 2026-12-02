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

## Data layout (`/data`, persistent volume, uid/gid 1000)

- `bullpen.db`: SQLite database (events, runs, directives, conversations)
- `repos/`: one clone per project plus worktrees `repos/<project>--<ticket-id>`
- `repos/jonas-config`: required sibling clone, so a project's `../jonas-config/scripts/keg` resolves
- `run/<run-id>/`: per-run result file and short-lived Keg token file

## First boot

1. Provide the env vars and mount the secret-id file.
2. Clone `jonas-config` into the volume: `git clone <jonas-config repo URL> /data/repos/jonas-config`
   (as uid 1000, with read access to the repo).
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
