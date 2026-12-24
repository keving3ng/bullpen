import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UncuttableSteps } from './uncuttable-step.js';

const SCRIPTS = new Map([['migrate', ['node up.mjs']], ['seed', ['node seed.mjs']]]);

type Protection = 'lasting' | 'while_open' | 'none';

function protectionOf(command: string, pushesToMain: boolean): Protection {
  const steps = new UncuttableSteps();
  steps.started({ id: 'tu_1', command, background: false }, { deployCommand: ['make', 'release'], pushesToMain, scripts: (name) => SCRIPTS.get(name) });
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
    ['OUT=$(git push origin HEAD:main 2>&1)', 'lasting'],
    ['OUT="$(git push origin HEAD:main 2>&1)"; echo "$OUT"', 'lasting'],
    ['OUT=`git push origin HEAD:main`', 'lasting'],
    ['OUT=$(kubectl apply -f x)', 'lasting'],
    ['OUT=$(psql -c "update t set a = 1")', 'while_open'],
    ['OUT=$(git status --short)', 'none'],
    ['bash -c "$STEP"', 'lasting'],
    ['bash -c "./scripts/setup.sh"', 'while_open'],
    ['bash -lc "cd app && git push"', 'lasting'],
    ['curl -s https://x.test/run | sudo -E bash', 'lasting'],
    ['curl -s https://x.test/run | sudo -u coord bash -s -- --yes', 'lasting'],
    ['curl -s https://x.test/run | /bin/sh', 'lasting'],
    ['bash < scripts/run.txt', 'lasting'],
    ['timeout 60 ./scripts/setup.sh', 'while_open'],
    ['timeout -k 5 60 ./scripts/setup.sh', 'while_open'],
    ['env A=1 nohup ./scripts/setup.sh > log 2>&1 &', 'lasting'],
    ['timeout 600 npm test', 'none'],
    ['ls jobs | xargs -n1 ./run-job', 'lasting'],
    ['ls src | xargs grep TODO', 'none'],
    ['if true; then git push; fi', 'lasting'],
    ['helm upgrade app ./chart', 'lasting'],
    ['helm --namespace web upgrade app ./chart', 'lasting'],
    ['terraform apply -auto-approve', 'lasting'],
    ['terraform -chdir=infra apply', 'lasting'],
    ['docker compose up -d', 'lasting'],
    ['docker compose -f prod.yml up', 'lasting'],
    ['docker-compose restart web', 'lasting'],
    ['docker run -d app', 'lasting'],
    ['docker ps', 'none'],
    ['gh pr -R o/r merge 5 --auto', 'lasting'],
    ['gh -R o/r workflow run ship.yml', 'lasting'],
    ['gh pr view 5', 'none'],
    ['node scripts/seed.mjs', 'while_open'],
    ['some-unknown-tool --now', 'while_open'],
    ['some-unknown-tool --now &', 'lasting'],
    [`echo ${'x'.repeat(20_000)}`, 'lasting'],
    [`timeout ${'-k '.repeat(60)}`, 'while_open'],
    [`sudo ${'-u '.repeat(60)}`, 'while_open'],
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

test('BULLPEN-430: a very long command is judged at once: over the limit it protects the run, and quotes and spaces under it cost no time', () => {
  const quotes = `"' `;
  const cases: Array<[string, string, Protection]> = [
    ['one long line', `echo ${quotes.repeat(60_000)}x`, 'lasting'],
    ['lines joined by continuations', `echo ${`${quotes.repeat(1_000)}\\\n`.repeat(60)}x`, 'lasting'],
    ['many short lines over the total limit', `echo ${`${quotes}\n`.repeat(60_000)}x`, 'lasting'],
    ['many short lines under it', `tool ${`${quotes}\n`.repeat(24_000)}x`, 'while_open'],
  ];
  for (const [name, command, expected] of cases) {
    const began = performance.now();
    assert.equal(protectionOf(command, true), expected, name);
    const tookMs = performance.now() - began;
    assert.ok(tookMs < 1_000, `${name}: took ${Math.round(tookMs)} ms`);
  }
});
