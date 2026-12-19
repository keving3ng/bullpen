/**
 * BULLPEN-233: the complexity rubric Tess scores tickets with. Each level is anchored on what the factory does
 * for the ticket (files, areas, repos, deploy, shared infrastructure), not on how long the ticket text is.
 * docs/complexity-rubric.md has the same levels with real example tickets and the measured footprints behind them;
 * change both together.
 */

export const MIN_COMPLEXITY = 1;
export const MAX_COMPLEXITY = 10;

export const COMPLEXITY_RUBRIC = `Complexity rubric (1-10): score the work the change needs, not the length of the ticket. Estimate what the change touches, pick the lowest level whose definition fits it, then apply the bumps.
1. Trivial: wording, a doc line or one config value. 1-2 files, under ~20 changed lines, no new behaviour to test.
2. Small fix: one behaviour in one function, with its test. 2-4 files, under ~60 lines. No schema, config or deploy change.
3. Contained change: one rule in one module, with its test and a docs line. 3-6 files, ~50-150 lines.
4. Feature in one area: a new option, flag, event, command or small page; may touch one shared module (scheduler, database) lightly. 5-12 files, ~100-300 lines.
5. Feature across areas: several modules plus a new table or column, a new setting or a new job, and docs. 8-20 files, ~300-600 lines. One repo, a normal deploy.
6. Core-path change: dispatch, supervisor, release, deploy or another path every run goes through, or a new subsystem module, often behind a flag. 15-30 files, ~600-1200 lines.
7. Large change: over 30 files or over ~1200 lines, or expect several review rounds before it can ship.
8. New runtime or infrastructure: a new OS user, container, network, build or CI setup together with the code that uses it, or a step only Kevin can do on the host. Usually over ~2000 lines.
9. Architecture across services: changes how Bullpen, Workbench, Keg and the host work together, a migration with a staged rollout, or a new service. Too big for one run: say in acceptance how to split it.
10. Beyond one architecture change: more work than a level 9 covers, such as several level-9 efforts that must ship together. Split it into tickets before scoring. Score 10 only when no sensible split exists.
Bumps, one level each, never past 9: the change decides a trust, auth, owner or security gate, or how untrusted content is handled; it needs a matching change in another repo.`;
