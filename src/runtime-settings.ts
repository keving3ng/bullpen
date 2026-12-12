/**
 * BULLPEN-145 (BULLPEN_RUNTIME_SETTINGS=on): which model and speed mode each part of Bullpen runs, and fast mode pinned off
 * at every Claude spawn.
 *
 * Step 0 finding (Claude Code 2.1.332 and the Agent SDK in node_modules): the setting is `fastMode` (boolean; "when absent or
 * false, fast mode is off"), the SDK option that carries inline settings is `Options.settings`, and the CLI takes
 * `--settings '<json>'`. Off is already the default and the SDK parts load no setting sources; the pin keeps a coordinator
 * from inheriting a fast-mode setting from a settings file and makes the state something the code states.
 */

export const RUNTIME_SETTINGS_FLAG = 'BULLPEN_RUNTIME_SETTINGS';
/** BULLPEN-163: on by default; exactly this value turns it off. */
const OFF_VALUE = 'off';

/** The settings object every pinned spawn carries. */
export const FAST_MODE_OFF_SETTINGS = { fastMode: false } as const;
const SETTINGS_ARG = '--settings';

type EnvLike = Readonly<Record<string, string | undefined>>;

/** True unless the flag is exactly `off` (default on, BULLPEN-163). */
export function runtimeSettingsOn(env: EnvLike = process.env): boolean {
  return env[RUNTIME_SETTINGS_FLAG] !== OFF_VALUE;
}

/** CLI arguments that pin fast mode off; none with the flag off. */
export function fastModeOffArgs(env: EnvLike = process.env): string[] {
  return runtimeSettingsOn(env) ? [SETTINGS_ARG, JSON.stringify(FAST_MODE_OFF_SETTINGS)] : [];
}

/** SDK option fragment that pins fast mode off; empty with the flag off. Spread it into the options. */
export function fastModeOffOptions(env: EnvLike = process.env): { settings?: { fastMode: false } } {
  return runtimeSettingsOn(env) ? { settings: { ...FAST_MODE_OFF_SETTINGS } } : {};
}
