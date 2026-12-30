import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Suite {
  name: string;
  command: string;
  args: string[];
}
interface TestAllModule {
  runSuites(suites: Suite[], write: (text: string) => void): Promise<boolean>;
}

const url = pathToFileURL(resolve(import.meta.dirname, '../scripts/test-all.mjs')).href;

function suiteWaitingForTheOther(name: string, folder: string, other: string, exit: number): Suite {
  const script = `
    const { existsSync, writeFileSync } = require('node:fs');
    writeFileSync(${JSON.stringify(join(folder, name))}, '');
    console.log('${name} out');
    console.error('${name} err');
    const giveUpAt = Date.now() + 60000;
    const wait = () => {
      if (existsSync(${JSON.stringify(join(folder, other))})) process.exit(${exit});
      if (Date.now() > giveUpAt) process.exit(9);
      setImmediate(wait);
    };
    wait();
  `;
  return { name, command: process.execPath, args: ['-e', script] };
}

test('BULLPEN-689: test-all runs the suites side by side, fails if either fails and prints each suite on its own', async () => {
  const { runSuites } = (await import(url)) as TestAllModule;
  for (const [first, second, passed] of [[0, 0, true], [1, 0, false], [0, 1, false]] as const) {
    const folder = mkdtempSync(join(tmpdir(), 'test-all-'));
    let printed = '';
    const suites = [
      suiteWaitingForTheOther('alpha', folder, 'beta', first),
      suiteWaitingForTheOther('beta', folder, 'alpha', second),
    ];
    const result = await runSuites(suites, (text) => (printed += text));
    const name = `exits ${first} and ${second}`;
    assert.equal(result, passed, `${name}: ${printed}`);
    for (const [suite, exit] of [['alpha', first], ['beta', second]] as const) {
      const outcome = exit === 0 ? 'passed' : `FAILED \\(exit ${exit}\\)`;
      const block = new RegExp(`===== ${suite}: ${outcome} in \\d+s =====\\n${suite} (?:out|err)\\n${suite} (?:out|err)\\n`);
      assert.match(printed, block, name);
    }
  }
});
