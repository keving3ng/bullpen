# Keg ticket: tap-free self-deploys for low-risk Bullpen releases

For Kevin, to file in the Keg project (keg-infra). Bullpen cannot change Keg, so this is a spec, not a change.

**Superseded (25 Dec 2026).** Keg's classification no longer holds a release, so the holds described below are
history. For what holds a release now, see docs/OPERATIONS.md, "Kevin's approval: the high-risk list".

## Why

Kevin (2026-12-15): "smooth out this process of releasing changes together and require my approval no more than 1%
of the time". Bullpen now releases main as a whole: one release ships every merged ticket on main (BULLPEN-201). On
Bullpen's side only a release the reviewer marks "needs Kevin" asks for his tap (docs/OPERATIONS.md, "Kevin's approval:
the high-risk list"). Bullpen submits it to Keg as `reviewer_verdict: "objected"` with the reason in
`reviewer_summary`, so Keg holds it today with no Keg change.

Keg's own classification still holds many low-risk releases for a tap:

- **large** (over 400 changed lines or over 15 files): a release that carries several tickets is often large, even
  when each change is routine. This rule alone would keep the approval rate far above 1%.
- **dependency** (`package.json`, the lockfile, `Dockerfile`, `keg.json`): routine version bumps need a tap.
- **protected** (jonas-config `services/keg-config/bullpen-protected.txt`): may list paths that are not on Bullpen's
  high-risk list, or miss some that are.

## What to change in Keg

1. **Drop "large" as a reason to hold** a Bullpen self-deploy whose `reviewer_verdict` is `pass` or `minor_only`. Keep
   the diff stat in the record and in keg-stamper's message. Optional guard: still hold above a much higher bound (for
   example 5,000 lines or 100 files) so a runaway change cannot ship unseen.
2. **Align the protected list** in `bullpen-protected.txt` with Bullpen's high-risk list (the table in
   docs/OPERATIONS.md). Keg stays the authority: a path on Keg's list still holds, whatever Bullpen says.
3. **Dependency rule (Kevin's choice):**
   - a. keep it as is (every `package.json` or lockfile change asks Kevin); or
   - b. hold only when a dependency is added or removed, or `Dockerfile` or `keg.json` changes, and let version bumps
     within the same major version ship after the reviewer passes.
4. **Treat `objected` as "hold for Kevin" in every case** (already the case for BULLPEN-142) and show the start of
   `reviewer_summary` (the `needs Kevin: ...` reason) in keg-stamper's message, so Kevin sees why he is asked.
5. **Report the reason** for each held self-deploy in the list API's `classification` (`protected`, `large`,
   `dependency`, `objected`, `provenance`), so Bullpen's weekly digest can say why Kevin was asked when the approval
   rate is over 1%.

Superseded on 25 Dec by Kevin: releases no longer ask him (see OPERATIONS.md, "Self-deploy"), and Bullpen keeps no
release count of its own. The rules as first written: Keg's provenance rule (an untrusted ticket always needs a tap), the 5-minute health
watch with automatic rollback, the freeze, the in-flight limit, and the rate limits (20 requests and 6 routine deploys
per 24 h). With whole-main releases Bullpen needs far fewer deploys, so the limits stay as they are.

## Acceptance

- A Bullpen self-deploy of 600 lines over 20 files, reviewer `pass`, no protected path, no dependency change: Keg
  deploys it without a tap, then watches health and rolls back on failure.
- A self-deploy with `reviewer_verdict: "objected"` is held for Kevin's tap, and keg-stamper shows the `needs Kevin`
  reason.
- A self-deploy touching a path on `bullpen-protected.txt` is held, whatever the reviewer says.
- The list API's `classification` names the hold reason.
