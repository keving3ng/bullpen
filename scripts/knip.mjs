#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KNIP_FOUND_ISSUES = 1;
const root = fileURLToPath(new URL('..', import.meta.url));
const knipBin = join(root, 'node_modules', 'knip', 'bin', 'knip.js');
const result = spawnSync(process.execPath, [knipBin, '--no-progress'], {
  stdio: 'inherit',
  env: { ...process.env, KNIP_DISABLE_RAW_TRANSFER: '1' },
});

if (result.status === KNIP_FOUND_ISSUES) {
  console.error('knip: delete the dead code and its tests (AGENTS.md: delete tests with the code they test).');
}
process.exit(result.status ?? 1);
