import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

test('the image installs the same CLI version the Agent SDK bundles, so both know the same models', () => {
  const sdk = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
  const bundled = /"claudeCodeVersion":\s*"([^"]+)"/.exec(readFileSync(join(sdk, 'package.json'), 'utf8'))?.[1];
  const pinned = /@anthropic-ai\/claude-code@([0-9.]+)/.exec(readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8'))?.[1];
  assert.ok(bundled !== undefined, 'the SDK names its CLI version');
  assert.equal(pinned, bundled);
});
