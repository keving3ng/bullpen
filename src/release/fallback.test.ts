import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fallbackHolds, findingLocations } from './fallback.js';

test('BULLPEN-424: the fallback holds the newest tickets first, one more each try, at most three and never all', () => {
  const cases: Array<[string[], string[][]]> = [
    [[], []],
    [['B-1'], []],
    [['B-1', 'B-2'], [['B-2']]],
    [['B-1', 'B-2', 'B-3', 'B-4', 'B-5'], [['B-5'], ['B-4', 'B-5'], ['B-3', 'B-4', 'B-5']]],
  ];
  for (const [delivered, expected] of cases) assert.deepEqual(fallbackHolds(delivered), expected, delivered.join());
});

test('BULLPEN-424: a refusal is placed by line only when every blocking finding names a safe file and line', () => {
  const at = (text: string): { severity: string; text: string } => ({ severity: 'critical', text });
  assert.deepEqual(findingLocations([at('src/a.ts:12: breaks'), at('Dockerfile:3: root')]), [{ path: 'src/a.ts', line: 12 }, { path: 'Dockerfile', line: 3 }]);
  for (const findings of [[], [at('misses acceptance')], [at('src/a.ts: no line')], [at('src/a.ts:12: x'), at('no place')], [at('../etc/a.sh:1: x')], [at('-x.ts:1: x')], [at('src/a.ts: breaks like src/b.ts:12: here')]]) {
    assert.equal(findingLocations(findings), undefined, findings.map((finding) => finding.text).join('; '));
  }
});
