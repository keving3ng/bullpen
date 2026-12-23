# Fixing Keg config drift with one approval

For Kevin to choose. Bullpen cannot change Keg or jonas-config, so the recommended option is a spec to file in
the Keg project (keg-infra), not a change Bullpen can make alone. BULLPEN-289.

## Why

Since 15 Dec, Keg has refused every vivisualizer deploy with "Keg configuration does not preserve the existing
container environment", and about 19 finished fixes are stuck on main. The fix is a config edit in jonas-config
(`services/keg-config/catalog.json`). Each time a deploy is refused, Keg files an infra change request, and nothing
works those requests. Coordinators cannot write jonas-config, and Leon has no tool for it.

## What Bullpen already does (live with BULLPEN-216 and BULLPEN-289)

- A ticket whose deploy is refused waits on Keg's change request. Its deploy is not retried in a loop.
- While the request is open, Bullpen starts no new automatic work in that project and sends Kevin **one** notice for
  the block (`deploy_paused`). Kevin's own start still goes.
- Once the request is done, every waiting ticket goes back to Ready and reruns only its deploy, once.

What is missing is a way to get the request done without Kevin editing files.

## Why Bullpen cannot do it today

Keg's tap-approved catalog proposals (`POST /api/catalog-proposals`, INFRA-84) accept only three fields:
`deployers`, `trusted_creators` and `BULLPEN_SELF_TRUSTED_CREATORS`. They refuse environment names. Any other
catalog write is admin-only. Bullpen also never reads secret values, so it cannot rebuild an `env` block itself.

## Option B (recommended): Keg proposes the names-only diff, Kevin taps once

Keg already knows both sides of the drift: the running container's environment and the catalog entry it would
deploy. So Keg should build the fix itself.

1. **New proposal op in Keg: `preserve_env`.** When Keg refuses a deploy for this reason, it also files a catalog
   proposal for the service. The proposal adds each environment *name* the running container has and the catalog
   entry lacks, bound to the value source Keg already uses for the running container (its secret reference or
   the stored value). Keg never prints a value: the proposal, the change request and keg-stamper's message show
   names only.
2. **keg-stamper asks Kevin once**, with one tap:

   > vivisualizer: deploys are refused because the config would drop 2 environment variables the running app
   > uses. Keep them? `SENTRY_DSN`, `MAP_TILES_KEY` (names only). [Approve] [Deny]

   (The variable names here are only examples.)
3. **Approved:** Keg writes the catalog change to jonas-config through its own admin path, applies it, and marks
   the change request done. Bullpen's existing sweep then reruns each waiting ticket's deploy once, and the pause
   ends. **Denied:** Keg cancels the change request. Bullpen already turns that into a question for Kevin on each
   waiting ticket and ends the pause.
4. **Limits:** the op can only add names that the running container already has. It never removes or renames a
   name, never changes a value, and never touches `deployers`, `trusted_creators`, `self_deploy` or protected lists.
   So a tap cannot widen anyone's authority. A drift that needs anything else stays a normal change request.

Bullpen side: nothing has to change for this to work, because the pause, the single notice and the resume already
key on the change request's status. If Keg wants Bullpen to file the proposal rather than doing it at refusal time,
Bullpen would add a single `POST /api/catalog-proposals {service, op: "preserve_env", change_request}` with the
minter token when a ticket first blocks on a `configuration_change_required` request. That needs Keg's API shape
first.

## Option A (not recommended): jonas-config as a protected Bullpen project

Add jonas-config to Bullpen's managed projects and to its protected list, so a coordinator edits the catalog after
Kevin approves the ticket in keg-stamper.

Why not:
- jonas-config holds the gates Bullpen itself is checked against: `deployers`, `trusted_creators`, Bullpen's
  `self_deploy` mode and its protected-path list. A coordinator with push access there could loosen its own gates.
- A protected-ticket approval covers the ticket's *text*, not the diff. So Kevin would approve before seeing the
  change, which is weaker than option B's tap on the exact names.
- A coordinator cannot see the running container's environment, so it would have to guess which names are missing.
- It would need a second guard, a diff-level review held for Kevin, before every push. That is more work than
  option B and gives less safety.

## Kevin's choice

1. **B:** file the `preserve_env` proposal op in keg-infra (recommended).
2. **A:** make jonas-config a protected Bullpen project, with a held diff review before every push.
3. **Neither:** Kevin edits jonas-config by hand for vivisualizer this once, and the pause keeps later blocks to
   a single notice.

For the 19 vivisualizer fixes waiting today, a one-off fix by hand (choice 3) clears the backlog at once. B or A
only stops it from happening again.
