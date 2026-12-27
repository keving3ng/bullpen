import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyModelSettings } from '../model-roles.js';
import { restoreCodexConfig } from './users.js';

test('BULLPEN-639: the leftover job\'s Codex config names the ChatGPT implementer model', async (t) => {
  applyModelSettings({ revision: 1, models: { chatgpt_implementer: 'gpt-6-luna' } });
  const home = mkdtempSync(join(tmpdir(), 'bullpen-codex-'));
  t.after(() => {
    applyModelSettings({ revision: 0, models: {} });
    rmSync(home, { recursive: true, force: true });
  });
  const self = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
  await restoreCodexConfig({ codex: 'codex', home, folder: home, codexUser: self, gitUser: self });
  assert.match(readFileSync(join(home, 'config.toml'), 'utf8'), /^model = "gpt-6-luna"\nmodel_reasoning_effort = "medium"\n/);
});
