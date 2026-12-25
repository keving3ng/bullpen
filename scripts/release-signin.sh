#!/usr/bin/env bash
set -euo pipefail

JONAS="${JONAS:-root@192.168.0.126}"

remote='
set -euo pipefail
read -rsp "OpenBao token (kevin): " BAO </dev/tty; echo >&2
[ -n "$BAO" ] || { echo "empty token" >&2; exit 1; }
bao() { curl -sS -K <(printf "header = \"X-Vault-Token: %s\"\n" "$BAO") "$@"; }
url=http://127.0.0.1:8200/v1
code=$(bao -o /dev/null -w "%{http_code}" $url/auth/token/lookup-self)
[ "$code" = 200 ] || { echo "OpenBao refused that token ($code); nothing was created" >&2; exit 1; }
new=$(docker exec workbench python3 -m workbench.admin mint --db /data/workbench.db --agent bullpen-release --scope exact --capability workbench_write --label "Bullpen release job (BULLPEN-506)")
case "$new" in wbt_*) ;; *) echo "Workbench did not return a sign-in" >&2; exit 1 ;; esac
code=$(printf "%s" "$new" | jq -Rc "{data: {value: .}}" | bao -o /dev/null -w "%{http_code}" -X POST --data-binary @- $url/kv/data/projects/bullpen/bullpen-release-workbench-token)
[ "$code" = 200 ] || { echo "Storing it failed ($code)" >&2; exit 1; }
echo "Done. Bullpen uses it from its next release."
'

exec ssh -t "$JONAS" "bash -c $(printf '%q' "$remote")"
