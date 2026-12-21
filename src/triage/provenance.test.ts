import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedCreatorName } from './provenance.js';

test('Kevin\'s identities observed in Workbench are trusted; anything else is not', () => {
  for (const name of ['human', 'claude-mac', 'mcp-Kevins-MacBook-Pro.local-87307', 'mcp-Kevins-MacBook-Pro.local', 'codex-workbench-onboarding', 'keg-config', 'bullpen-leon', 'bullpen-audit', 'bullpen-release', 'knowledge-import', 'project-discovery']) {
    assert.equal(isTrustedCreatorName(name), true, name);
  }
  for (const name of ['', 'github-sync', 'coordinator-antigravity-1', 'humans', 'xclaude-mac', 'Human', 'evil-mcp-x', 'bullpen-coord-overpour-POUR-1', 'bullpen-triage', 'bullpen-leon-x', 'bullpen-release-x', 'bullpen-releases']) {
    assert.equal(isTrustedCreatorName(name), false, name);
  }
});
