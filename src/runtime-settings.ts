import type { CommandGateHook } from './coordinator/command-gate-server.js';
export const RUNTIME_SETTINGS_FLAG = 'BULLPEN_RUNTIME_SETTINGS';
const OFF_VALUE = 'off';

export const FAST_MODE_OFF_SETTINGS = { fastMode: false } as const;
const SETTINGS_ARG = '--settings';

type EnvLike = Readonly<Record<string, string | undefined>>;

export function runtimeSettingsOn(env: EnvLike = process.env): boolean {
  return env[RUNTIME_SETTINGS_FLAG] !== OFF_VALUE;
}

export function fastModeOffArgs(env: EnvLike = process.env): string[] {
  return runtimeSettingsOn(env) ? [SETTINGS_ARG, JSON.stringify(FAST_MODE_OFF_SETTINGS)] : [];
}

export function coordinatorSettingsArgs(hook?: CommandGateHook, env: EnvLike = process.env): string[] {
  if (hook === undefined || !runtimeSettingsOn(env)) return fastModeOffArgs(env);
  const gate = { matcher: 'Bash', hooks: [{ type: 'command', command: hook.command, timeout: hook.timeoutSeconds }] };
  return [SETTINGS_ARG, JSON.stringify({ ...FAST_MODE_OFF_SETTINGS, hooks: { PreToolUse: [gate] } })];
}

export function fastModeOffOptions(env: EnvLike = process.env): { settings?: { fastMode: false } } {
  return runtimeSettingsOn(env) ? { settings: { ...FAST_MODE_OFF_SETTINGS } } : {};
}
