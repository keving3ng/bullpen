import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UncuttableSteps } from './uncuttable-step.js';

type Protection = 'lasting' | 'while_open' | 'none';

function protectionOf(command: string, pushesToMain: boolean): Protection {
  const steps = new UncuttableSteps();
  steps.started({ id: 'tu_1', command, background: false }, { deployCommand: ['make', 'release'], pushesToMain });
  if (steps.current() === undefined) return 'none';
  steps.ended('tu_1');
  return steps.current() === undefined ? 'while_open' : 'lasting';
}

test('BULLPEN-430: which coordinator commands keep a run from being stopped, and whether that lasts past the command', () => {
  const pushMode: Array<[string, Protection]> = [
    ['make release', 'lasting'],
    ['cd app && npm run homelab:deploy', 'lasting'],
    ['npm run deploy-prod 2>&1 | tail -5', 'lasting'],
    ['npx wrangler pages deploy dist', 'lasting'],
    ['./scripts/deploy.sh', 'lasting'],
    ['ssh host ./deploy.sh', 'lasting'],
    ['git push origin HEAD:main', 'lasting'],
    ['git -C /work push origin HEAD:main', 'lasting'],
    ['npm run migrate > log 2>&1 &', 'lasting'],
    ['npm run migrate > log 2>&1', 'while_open'],
    ['npm run migrate && npm run seed', 'while_open'],
    ['npm test -- src/coordinator/deploy-pause.test.ts', 'none'],
    ['git commit -m "BULLPEN-1: keg: explain deploy and push waits"', 'none'],
    ['git stash push -m wip', 'none'],
    ['git push --dry-run origin HEAD:main', 'none'],
    ['cat scripts/deploy.sh', 'none'],
  ];
  for (const [command, expected] of pushMode) assert.equal(protectionOf(command, true), expected, command);
  const prMode: Array<[string, Protection]> = [
    ['git push origin bullpen/T-1', 'while_open'],
    ['gh pr merge https://github.com/o/r/pull/1 --auto --squash', 'lasting'],
  ];
  for (const [command, expected] of prMode) assert.equal(protectionOf(command, false), expected, `PR mode: ${command}`);
});
