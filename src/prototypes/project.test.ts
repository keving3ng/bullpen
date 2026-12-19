import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PrototypeRecord } from '../clients/keg-prototypes.js';
import { briefHash } from './brief.js';
import { prototypeProject } from './project.js';

const brief = { does: 'tracks runs', leaves_out: 'auth', stack: 'node-sqlite' as const, effort: 'small' };

function record(): PrototypeRecord {
  return {
    name: 'runlog',
    state: 'active',
    brief,
    brief_hash: briefHash(brief),
    repo_url: 'https://github.com/keg-protos/runlog.git',
    url: 'https://runlog.keglab.dev',
    workbench_project_id: 'prunlog0000',
    kept: false,
    created: 0,
  };
}

test('BULLPEN-214: prototype deploys run the Manta deploy script', () => {
  const result = prototypeProject(record(), []);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.project.deploy, { kind: 'keg', kegService: 'proto-runlog', deployCommand: ['../jonas-config/scripts/manta', 'deploy'] });
});
