import type { DatabaseSync } from 'node:sqlite';
import { repoSlugOf } from '../clients/github-pulls.js';
import type { ProjectConfig } from '../config.js';
import { SELF_PROJECT } from '../dispatch-authority.js';
import type { Redactor } from '../store/redact.js';
import { createIdleSlotReporter, idleHoldMs } from './idle-slots.js';
import type { IdleSlotRow } from './idle-slots.js';
import { createSupervisorShareReporter } from './supervisor-share.js';
import type { SupervisorShareRow } from './supervisor-share.js';

export interface OkrReporterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  fetch: typeof fetch;
  projects: ProjectConfig[];
  heartbeatMinutes: number;
  token: (project: ProjectConfig) => Promise<string>;
  post: (rows: ReadonlyArray<IdleSlotRow | SupervisorShareRow>) => Promise<void>;
}

export function createOkrReporter(deps: OkrReporterDeps): () => Promise<void> {
  const idle = createIdleSlotReporter({ ...deps, maxHoldMs: idleHoldMs(deps.heartbeatMinutes) });
  const self = deps.projects.find((project) => project.name === SELF_PROJECT);
  const slug = self === undefined ? undefined : repoSlugOf(self.repo);
  const share = self === undefined || slug === undefined
    ? undefined : createSupervisorShareReporter({ ...deps, slug, token: () => deps.token(self) });
  return async () => {
    await idle();
    await share?.();
  };
}
