import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyModelSettings, revisionField, roleModel } from './model-roles.js';
import type { ModelRole } from './model-roles.js';
import { runtimePartsTable } from './runtime-parts.js';

const roles = (...names: ModelRole[]): string[] => names.map((name) => `${roleModel(name).model}@${roleModel(name).effort}`);

test('BULLPEN-639: settings pick each role\'s model; unknown roles and disallowed models are ignored; revision 0 changes nothing', () => {
  applyModelSettings({ revision: 4, models: { ticket_small: 'haiku', router: 'opus', leon: 'gpt-6-luna', chatgpt_implementer: 'gpt-6.2-sol', chatgpt_advisor: 'sonnet', no_such_role: 'opus', blog: 7 } });
  assert.deepEqual(roles('ticket_small', 'router', 'leon', 'chatgpt_implementer', 'chatgpt_advisor', 'blog'), [
    'claude-haiku-5-5@high', 'claude-opus-5-6@low', 'claude-opus-5-6@medium', 'gpt-6.2-sol@medium', 'gpt-6.3-astra@medium', 'claude-sonnet-5-6@medium',
  ]);
  assert.deepEqual(revisionField(), { settingsRevision: 4 });
  const reported = Object.fromEntries(runtimePartsTable().map((row) => [row.part, row.model]));
  assert.deepEqual([reported['message router'], reported['coordinators, well-scoped tickets'], reported['ChatGPT implementer']], ['claude-opus-5-6', 'claude-haiku-5-5', 'gpt-6.2-sol']);
  applyModelSettings({ revision: 0, models: { ticket_small: 'haiku' } });
  assert.deepEqual([roles('ticket_small'), revisionField()], [['claude-sonnet-5-6@medium'], {}]);
});

test('BULLPEN-679: the self-audit and the live check take their model from the registry like every other role', () => {
  applyModelSettings({ revision: 5, models: { audit: 'sonnet', live_check: 'sonnet' } });
  const reported = Object.fromEntries(runtimePartsTable().map((row) => [row.part, row.model]));
  assert.deepEqual([reported['audit'], reported['live check']], ['claude-sonnet-5-6', 'claude-sonnet-5-6']);
  applyModelSettings({ revision: 0, models: {} });
  assert.deepEqual(roles('audit', 'live_check'), ['claude-opus-5-6@medium', 'claude-opus-5-6@medium']);
});
