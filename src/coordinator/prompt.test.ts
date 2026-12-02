import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoordinatorPrompt } from './prompt.js';
import type { ProjectConfig } from '../config.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { Directive } from '../directives.js';

const PROJECT: ProjectConfig = {
  name: 'overpour', workbenchProject: 'pour', repo: 'https://github.com/keving3ng/overpour.git', kegService: 'overpour',
  testCommand: ['npm', 'run', 'build'], deployCommand: ['npm', 'run', 'homelab:deploy'], healthUrl: 'https://overpour.keglab.dev/',
};
const TICKET: WorkbenchTicket = {
  id: 'POUR-7', projectId: 'pour', title: 'Add pour timer', description: 'A timer on the brew page', acceptance: 'Timer counts down',
  status: 'ready', version: 3, labels: [],
};
const DIRECTIVE: Directive = { id: 4, kind: 'direct', text: 'Finish the timer feature', createdAt: '2026-12-01T00:00:00Z', active: true };

test('prompt states the lifecycle, commands, schema and directive', () => {
  const prompt = buildCoordinatorPrompt(TICKET, PROJECT, DIRECTIVE);
  const expected = [
    'POUR-7', 'Add pour timer', 'A timer on the brew page', 'Timer counts down', 'Finish the timer feature',
    'npm run build', 'npm run homelab:deploy', 'https://overpour.keglab.dev/',
    'origin/main', 'git push origin HEAD:main', 'WORKBENCH_TASK_ID', 'KEG_AGENT', '$BULLPEN_RESULT_FILE',
    '"release_id"', '"health"', '"blocker_reason"', 'Workbench', 'secret',
  ];
  for (const fragment of expected) assert.ok(prompt.includes(fragment), `missing: ${fragment}`);
});
