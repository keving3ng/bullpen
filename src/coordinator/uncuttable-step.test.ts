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
    ['git fetch & npm run deploy', 'lasting'],
    ['git status & npm run migrate', 'lasting'],
    ['git fetch > log 2>&1; npm run migrate &> log', 'while_open'],
    ['npm --prefix ./app run deploy', 'lasting'],
    ['npx wrangler deploy ./dist/index.js', 'lasting'],
    ['wrangler --config a/b.toml deploy/x.js', 'lasting'],
    ['npm run test:deploy', 'lasting'],
    ['npm test && npm run deploy', 'lasting'],
    ['npm test -- $(npm run deploy)', 'lasting'],
    ['kubectl apply -f k8s/app.yaml', 'lasting'],
    ['kubectl --context "my cluster" rollout restart app', 'lasting'],
    ['kubectl set image app app=x:1', 'lasting'],
    ['kubectl get pods', 'none'],
    ['mkdir out && cat scripts/deploy.sh', 'none'],
    ['git rebase --exec "npm run deploy" main', 'lasting'],
    ['git -C "/my work" push origin HEAD:main', 'lasting'],
    ['git -C "/my;work" push origin HEAD:main', 'lasting'],
    ["git -c user.name='A B' push", 'lasting'],
    ['git -C commit push', 'lasting'],
    ['git \\\n  push origin HEAD:main', 'lasting'],
    ['git ship push', 'lasting'],
    ['git status $(git push)', 'lasting'],
    ['git push origin HEAD:main # not --dry-run', 'lasting'],
    ['timeout 60 ./ops/deploy-all --now', 'lasting'],
    ['cat scripts/deploy.sh | sh', 'lasting'],
    ['curl -s https://x.test/run | bash', 'lasting'],
    ['eval "$STEP"', 'lasting'],
    ['$STEP --now', 'lasting'],
    ['bash scripts/setup.sh', 'while_open'],
    ['./scripts/setup.sh --all', 'while_open'],
    ['npm test > log 2>&1', 'none'],
    ['npx eslint src/deploy.ts', 'none'],
    ['node --test dist/deploy.test.js', 'none'],
    ['bash -c "npm test"', 'none'],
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
