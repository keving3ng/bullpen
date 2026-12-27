import type { DatabaseSync } from 'node:sqlite';
import { sleepUnlessAborted } from './async.js';
import { readModelSettings } from './clients/boardroom.js';
import { errorMessage } from './errors.js';
import { applyModelSettings } from './model-roles.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

const ACTOR = 'model-settings';
const REFRESH_MS = 60_000;

export interface ModelSettingsSyncDeps {
  db: DatabaseSync;
  redactor: Redactor;
  fetch: typeof fetch;
  baseUrl: string;
  token: () => Promise<string>;
}

function warn(deps: Pick<ModelSettingsSyncDeps, 'db' | 'redactor'>, message: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'warn', payload: { stage: 'model_settings', message } });
}

export function restoreModelSettings(deps: Pick<ModelSettingsSyncDeps, 'db' | 'redactor'>): void {
  const row = deps.db.prepare('SELECT payload FROM model_settings WHERE id = 1').get();
  if (row === undefined) return;
  try {
    applyModelSettings(JSON.parse(String(row['payload'])));
  } catch (error) {
    warn(deps, `the saved model settings could not be read: ${errorMessage(error)}`);
  }
}

export async function refreshModelSettings(deps: ModelSettingsSyncDeps, signal: AbortSignal): Promise<void> {
  const settings = applyModelSettings(await readModelSettings(deps, signal));
  deps.db.prepare('INSERT INTO model_settings (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload').run(JSON.stringify(settings));
}

async function refreshOrWarn(deps: ModelSettingsSyncDeps, signal: AbortSignal, lastFailure: string | undefined): Promise<string | undefined> {
  try {
    await refreshModelSettings(deps, signal);
    return undefined;
  } catch (error) {
    const message = errorMessage(error);
    if (!signal.aborted && message !== lastFailure) warn(deps, message);
    return message;
  }
}

export async function runModelSettingsSync(deps: ModelSettingsSyncDeps, signal: AbortSignal): Promise<void> {
  let lastFailure: string | undefined;
  while (!signal.aborted) {
    lastFailure = await refreshOrWarn(deps, signal, lastFailure);
    await sleepUnlessAborted(REFRESH_MS, signal);
  }
}
