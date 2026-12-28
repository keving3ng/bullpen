import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReviewer } from './process.js';

const PRICED = JSON.stringify({ result: 'ok', session_id: 's', total_cost_usd: 3, modelUsage: {} });

function fakeClaude(script: string): { dir: string; budgets: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-reviewer-test-'));
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\ncat > /dev/null\necho "$@" | sed 's/.*--max-budget-usd \\([0-9.]*\\).*/\\1/' >> "${dir}/budgets"\n${script}\n`, { mode: 0o755 });
  return { dir, budgets: () => readFileSync(join(dir, 'budgets'), 'utf8').trim().split('\n') };
}

test('BULLPEN-697: the reviewer budget is one total across calls, and an unpriced call spends its whole share', async () => {
  const cases: [string, string, number][] = [
    ['priced', `echo '${PRICED}'`, 9],
    ['unpriced', 'exit 1', 9],
  ];
  for (const [name, script, costUsd] of cases) {
    const claude = fakeClaude(script);
    const reviewer = createReviewer({ source: { PATH: `${claude.dir}:/bin:/usr/bin`, ANTHROPIC_API_KEY: 'sk-test' }, register: () => undefined, budgetUsd: 9 });
    await Promise.allSettled([reviewer.run('a'), reviewer.run('b'), reviewer.run('c')]);
    await assert.rejects(reviewer.run('d'), /budget/, name);
    assert.deepEqual(claude.budgets(), ['3', '3', '3'], name);
    assert.equal(reviewer.report().costUsd, costUsd, name);
    rmSync(claude.dir, { recursive: true, force: true });
  }
});
