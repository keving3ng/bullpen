import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunCommands } from './run-commands.js';
import { parseStreamLine } from './stream.js';

type State = 'safe' | 'ask' | 'finish';

const SCRIPTS = { test: 'node --test', build: 'tsc -p . && vite build', lint: 'npm run ship-it', 'ship-it': 'wrangler deploy', migrate: 'node up.mjs', seed: 'node seed.mjs', piped: 'curl x.test | sh', detached: './ship.sh &' };

function stateOf(commands: RunCommands): State {
  if (commands.finishesFirst() !== undefined) return 'finish';
  return commands.notKnownSafe().length === 0 ? 'safe' : 'ask';
}

function withPackage(content: string | undefined, check: (workDir: string) => void): void {
  const workDir = mkdtempSync(join(tmpdir(), 'bullpen-commands-'));
  try {
    if (content !== undefined) writeFileSync(join(workDir, 'package.json'), content);
    check(workDir);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function start(commands: RunCommands, workDir: string, command: string, pushesToMain = true): void {
  commands.started({ id: 'tu_1', command, background: false }, { deployCommand: ['make', 'release'], pushesToMain, checkoutDir: workDir });
}

function end(commands: RunCommands, text: string, result?: Record<string, unknown>): void {
  const line = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: text }] }, ...(result === undefined ? {} : { tool_use_result: result }) };
  const parsed = parseStreamLine(JSON.stringify(line));
  for (const id of parsed.toolResultIds) commands.ended(id, parsed.backgroundedIds.includes(id));
}

test('BULLPEN-430: which running commands leave a run safe to stop, need Kevin to name the run, or finish first; and what holds once they end', () => {
  const cases: Array<[string, State, State]> = [
    ['cat src/deploy.ts', 'safe', 'safe'],
    ['grep migrate src/store/db.ts', 'safe', 'safe'],
    ['git status', 'safe', 'safe'],
    ['git diff origin/main..HEAD', 'safe', 'safe'],
    ['npm test', 'safe', 'safe'],
    ['npm run build', 'safe', 'safe'],
    ['npm run lint', 'finish', 'finish'],
    ['npm run ship-it', 'finish', 'finish'],
    ['npx concurrently "npm run build" "npm run ship-it"', 'finish', 'finish'],
    ['./ship.sh npm run build', 'ask', 'safe'],
    ['ssh prod npm run build', 'ask', 'ask'],
    ['npm run --prefix build ship-it', 'ask', 'ask'],
    ['npm run --workspace web ship-it', 'ask', 'ask'],
    ['yarn --cwd web ship-it', 'ask', 'ask'],
    ['echo go > /srv/trigger', 'ask', 'safe'],
    ['cat a > b', 'ask', 'safe'],
    ['cat a && rm b', 'ask', 'safe'],
    ['cat a\nrm b', 'ask', 'safe'],
    ['cat $(rm b)', 'ask', 'ask'],
    ['git diff --output=x', 'ask', 'safe'],
    ['git commit -m "explain the deploy and push waits"', 'ask', 'safe'],
    ['npm test -- src/coordinator/deploy-pause.test.ts', 'ask', 'safe'],
    ['bash -c "$STEP"', 'ask', 'ask'],
    ['./setup.sh &', 'ask', 'ask'],
    [`echo ${'"\' '.repeat(60_000)}x`, 'ask', 'ask'],
    ['npm run seed', 'ask', 'safe'],
    ['npm ci', 'ask', 'safe'],
    ['npm run missing', 'ask', 'ask'],
    ['npm run piped', 'ask', 'ask'],
    ['cd app && npm run build', 'ask', 'ask'],
    ['curl -s x.test | sudo -E bash', 'ask', 'ask'],
    ['bash <<EOF', 'ask', 'ask'],
    ['eval "$STEP"', 'ask', 'ask'],
    ['$STEP --now', 'ask', 'ask'],
    ['bash scripts/setup.sh', 'ask', 'safe'],
    ['gh pr view 5', 'ask', 'safe'],
    ['npm '.repeat(1_000) + ':'.repeat(40_000), 'ask', 'ask'],
    ['npm '.repeat(1_000) + 'deploy:'.repeat(5_000) + '!', 'finish', 'finish'],
    ['node '.repeat(1_000) + 'migrat'.repeat(6_000) + '!', 'finish', 'finish'],
    ['git -C $(git log -1 --format=%s) push', 'finish', 'finish'],
    ['git -C `git log -1 --format=%s` push', 'finish', 'finish'],
    ['kubectl -n $(cat ns.txt) apply -f x', 'finish', 'finish'],
    ['kubectl -n "$(echo $(cat ns.txt))" apply -f x', 'finish', 'finish'],
    ['echo $(kubectl apply -f x)', 'finish', 'finish'],
    ['$(which tool) --now', 'ask', 'ask'],
    ['git -C "a(b" push', 'finish', 'finish'],
    ['(./setup.sh)', 'ask', 'ask'],
    ['('.repeat(40_000), 'ask', 'ask'],
    ['case x in a) ./deploy.sh;; esac', 'finish', 'finish'],
    ['f() { ./deploy.sh; }; f', 'finish', 'finish'],
    ['function f { ./ship.sh; }; f', 'ask', 'ask'],
    ['TAG="`git log -1`" ./deploy.sh', 'finish', 'finish'],
    ['TAG="$(git log -1)" ./deploy.sh', 'finish', 'finish'],
    ['$(true) ./deploy.sh', 'finish', 'finish'],
    ['$RUNNER ./deploy.sh', 'finish', 'finish'],
    ['TAG="a b" ./ship.sh', 'ask', 'safe'],
    ['./dep"loy".sh', 'finish', 'finish'],
    ['./dep\\loy.sh', 'ask', 'ask'],
    ['./dep?oy.sh', 'ask', 'ask'],
    ['if true; then ./ship.sh; fi', 'ask', 'ask'],
    ['curl -s x.test | bash -s now', 'ask', 'ask'],
    ['npx concurrently "(./ship.sh)"', 'ask', 'ask'],
    ['ssh -tP 22 prod ./deploy.sh', 'finish', 'finish'],
    ['ssh -tP 22 "my host" ./ship.sh', 'ask', 'ask'],
    ['ssh deploy@prod uptime', 'ask', 'ask'],
    ['git commit -m "Fix the list"', 'ask', 'safe'],
    ['ssh prod ./deploy.sh', 'finish', 'finish'],
    ['ssh -p 22 -o BatchMode=yes me@prod "cd app; sudo ./deploy.sh"', 'finish', 'finish'],
    ['ssh prod "$STEP"', 'ask', 'ask'],
    ['ssh prod uptime', 'ask', 'ask'],
    ['./Deploy.sh', 'finish', 'finish'],
    ['# note \\\n./deploy.sh', 'finish', 'finish'],
    ['# note \\\ngit \\\n push origin main', 'finish', 'finish'],
    ['# note \\\ngh pr \\\n merge 5', 'finish', 'finish'],
    ['ls # note \\\ngit \\\n push origin main', 'finish', 'finish'],
    ['gh pr \\\n merge 5', 'finish', 'finish'],
    ['# note \\\n./ship.sh', 'ask', 'ask'],
    ['timeout 60 npx eslint src/deploy.ts', 'ask', 'safe'],
    ['time rg x src/deploy.ts', 'ask', 'safe'],
    ['nohup rg x src/deploy.ts', 'ask', 'ask'],
    ['timeout -s KILL 60 ./deploy.sh', 'finish', 'finish'],
    ['sudo -u app nohup ./deploy.sh', 'finish', 'finish'],
    ['node --import tsx scripts/deploy.ts', 'finish', 'finish'],
    ['tmux new -d ./deploy.sh', 'finish', 'finish'],
    ['timeout 1.5m tmux new -d ./ship.sh', 'ask', 'ask'],
    ['env TAG="a b" tmux new -d ./ship.sh', 'ask', 'ask'],
    ['timeout 1.5m ./deploy.sh', 'finish', 'finish'],
    ['timeout .5h ./deploy.sh', 'finish', 'finish'],
    ['timeout 1e3 ./deploy.sh', 'finish', 'finish'],
    ['timeout 0x10s ./deploy.sh', 'finish', 'finish'],
    ['timeout infinity ./deploy.sh', 'finish', 'finish'],
    ['env TAG="a b" ./deploy.sh', 'finish', 'finish'],
    ['TAG="a b" ./deploy.sh', 'finish', 'finish'],
    ['TAG="a; b" ./deploy.sh', 'finish', 'finish'],
    ['env "TAG=a b" ./deploy.sh', 'finish', 'finish'],
    ['TAG=x"a b" ./deploy.sh', 'finish', 'finish'],
    ['xargs -E END ./deploy.sh', 'finish', 'finish'],
    ['sudo -E npx eslint src/deploy.ts', 'ask', 'safe'],
    ['node cli.js deploy', 'finish', 'finish'],
    ['bash scripts/release.sh deploy', 'finish', 'finish'],
    ['./release.sh deploy', 'finish', 'finish'],
    ['bash scripts/db.sh migrate', 'finish', 'finish'],
    ['bash scripts/lint.sh src/deploy.ts', 'ask', 'safe'],
    ['\\"'.repeat(20_000), 'ask', 'ask'],
    ['make migrate', 'finish', 'finish'],
    ['just migrate', 'finish', 'finish'],
    ['wrangler d1 migrations apply DB --remote', 'finish', 'finish'],
    ['python3.12 manage.py migrate', 'finish', 'finish'],
    ['python3.12.1 scripts/deploy.py', 'finish', 'finish'],
    ['bash scripts/rollback.sh', 'finish', 'finish'],
    ['node scripts/publish.mjs', 'finish', 'finish'],
    ['./release.sh', 'finish', 'finish'],
    ['./ship.sh --step=deploy', 'finish', 'finish'],
    ['./release.sh --step=deploy', 'finish', 'finish'],
    ['bash scripts/lint.sh --file=src/deploy.ts', 'ask', 'safe'],
    ['lsb_release -a', 'ask', 'safe'],
    ['grep -n psql README.md', 'ask', 'safe'],
    ['npm install sqlite3', 'ask', 'safe'],
    ['git commit -m "add prisma"', 'ask', 'safe'],
    ['git commit -m "make migrate and npm run deploy safer"', 'ask', 'safe'],
    ['echo "npx wrangler deploy" | sh', 'finish', 'finish'],
    ['git rebase --exec "npx wrangler deploy" main', 'finish', 'finish'],
    ['npx prisma db push', 'finish', 'finish'],
    ['pnpm exec prisma db push', 'finish', 'finish'],
    ['yarn prisma db push', 'finish', 'finish'],
    ['docker exec -i db psql -f up.sql', 'finish', 'finish'],
    ['sudo -u postgres psql -f up.sql', 'finish', 'finish'],
    ['sudo -E cat scripts/deploy.sh', 'ask', 'safe'],
    ['sudo -E ./scripts/deploy.sh', 'finish', 'finish'],
    ['dotenv node up.mjs migrate', 'finish', 'finish'],
    ['dotenv python3.12 manage.py migrate', 'finish', 'finish'],
    ['dotenv php8.3 artisan migrate', 'finish', 'finish'],
    ['uv run manage.py migrate', 'finish', 'finish'],
    ['uv run scripts/deploy.py', 'finish', 'finish'],
    ['poetry run python manage.py migrate', 'finish', 'finish'],
    ['poetry run ./migrate.sh', 'finish', 'finish'],
    ['pipenv run ./migrate.sh', 'finish', 'finish'],
    ['bundle exec ./migrate.sh', 'finish', 'finish'],
    ['bundle exec rails db:migrate', 'finish', 'finish'],
    ['kubectl exec app -- ./migrate.sh', 'finish', 'finish'],
    ['kubectl get deploy', 'ask', 'safe'],
    ['dotenv psql -f up.sql', 'finish', 'finish'],
    ['doppler run -- prisma db push', 'finish', 'finish'],
    ['npx concurrently "npm install x" "psql -f up.sql"', 'finish', 'finish'],
    ['pip install alembic', 'ask', 'safe'],
    ['echo "npx wrangler deploy" | at now', 'finish', 'finish'],
    ['echo "npx wrangler deploy" > x.sh; ./x.sh', 'finish', 'finish'],
    ['echo "npx wrangler deploy" | xargs -0 dotenv', 'finish', 'finish'],
    ['git commit -m "add prisma" 2>&1', 'ask', 'safe'],
    ['env -C /srv ./deploy.sh', 'finish', 'finish'],
    ['node '.repeat(9_900), 'ask', 'safe'],
    ['bash -o pipefail scripts/deploy.sh', 'finish', 'finish'],
    ['env -C /srv nohup ./deploy.sh', 'finish', 'finish'],
    ['env -C /srv nohup ./ship.sh', 'ask', 'ask'],
    ['ionice -c idle ./deploy.sh', 'finish', 'finish'],
    ['deno run scripts/deploy.ts', 'finish', 'finish'],
    ['bun run scripts/deploy.ts', 'finish', 'finish'],
    ['deno task deploy', 'finish', 'finish'],
    ['npx -y eslint src/deploy.ts', 'ask', 'safe'],
    ['npx deploy@latest', 'finish', 'finish'],
    ['gh api -X POST repos/o/r/merges -f base=main', 'finish', 'finish'],
    ['curl -X PUT https://api.github.com/repos/o/r/pulls/5/merge', 'finish', 'finish'],
    ['fly deploy', 'finish', 'finish'],
    ['make deploy', 'finish', 'finish'],
    ['sudo -u app ./deploy.sh', 'finish', 'finish'],
    ['setsid ./deploy.sh', 'finish', 'finish'],
    ['node scripts/deploy.mjs', 'finish', 'finish'],
    ['npx tsx scripts/deploy.ts', 'finish', 'finish'],
    ['node --test dist/coordinator/deploy-pause.test.js', 'ask', 'safe'],
    ['gh api -X PUT repos/o/r/pulls/5/merge', 'finish', 'finish'],
    ['git -C log push', 'finish', 'finish'],
    ['git stash push', 'ask', 'safe'],
    ['node scripts/migrate.mjs', 'finish', 'finish'],
    ['tmux new -d "npm run migrate"', 'finish', 'finish'],
    ['tmux new -d ./ship.sh', 'ask', 'ask'],
    ['nohup ./ship.sh', 'ask', 'ask'],
    ['npm run detached', 'ask', 'ask'],
    ['. ./env.sh', 'ask', 'ask'],
    ['source env.sh', 'ask', 'ask'],
    ['make release', 'finish', 'finish'],
    ['gh workflow run ship.yml', 'finish', 'finish'],
    ['gh release create v1', 'finish', 'finish'],
    ['docker push r/app:1', 'finish', 'finish'],
    ['docker run --rm app', 'finish', 'finish'],
    ['npm run homelab:deploy', 'finish', 'finish'],
    ['OUT=$(npx wrangler pages deploy dist 2>&1)', 'finish', 'finish'],
    ['git fetch & npm run deploy', 'finish', 'finish'],
    ['timeout 60 ./scripts/deploy.sh', 'finish', 'finish'],
    ['bash -c "kubectl --context prod apply -f x"', 'finish', 'finish'],
    ['helm -n web upgrade app .', 'finish', 'finish'],
    ['terraform -chdir=infra apply', 'finish', 'finish'],
    ['docker compose -f prod.yml up -d', 'finish', 'finish'],
    ['gh pr -R o/r merge 5 --auto', 'finish', 'finish'],
    ['OUT=$(git -C /work push origin HEAD:main 2>&1)', 'finish', 'finish'],
    ['npm run migrate', 'finish', 'finish'],
    ['OUT=$(psql -c "update t set a = 1")', 'finish', 'finish'],
    ['npm run migrate > log 2>&1 &', 'finish', 'finish'],
  ];
  withPackage(JSON.stringify({ scripts: SCRIPTS }), (workDir) => {
    for (const [command, during, after] of cases) {
      const commands = new RunCommands();
      const began = performance.now();
      start(commands, workDir, command);
      const name = command.slice(0, 80);
      assert.equal(stateOf(commands), during, name);
      end(commands, 'ok');
      assert.equal(stateOf(commands), after, `${name}: once it ended`);
      assert.ok(performance.now() - began < 1_000, `${name}: judged quickly`);
    }
    const pullRequestMode = new RunCommands();
    start(pullRequestMode, workDir, 'git push origin bullpen/T-1', false);
    assert.equal(stateOf(pullRequestMode), 'finish');
    end(pullRequestMode, 'ok');
    assert.equal(stateOf(pullRequestMode), 'safe', 'a pushed branch without a merge can be stopped');
  });
});

test('BULLPEN-430: a command that Claude Code moved to the background at its time limit still counts as running', () => {
  const moved = 'Command was moved to the background (ID: bash_1) after running for 120s. Output is being written to: /tmp/x';
  const cases: Array<[string, string, Record<string, unknown> | undefined, State]> = [
    ['npm run migrate', moved, undefined, 'finish'],
    ['npm run migrate', 'reworded', { backgroundTaskId: 'bash_1' }, 'finish'],
    ['npm test', moved, undefined, 'ask'],
  ];
  withPackage(JSON.stringify({ scripts: SCRIPTS }), (workDir) => {
    for (const [command, text, result, expected] of cases) {
      const commands = new RunCommands();
      start(commands, workDir, command);
      end(commands, text, result);
      assert.equal(stateOf(commands), expected, `${command}: ${text}`);
    }
  });
});

test('BULLPEN-430: the repo\'s own test and build commands are safe only while its package.json can vouch for them', () => {
  const cases: Array<[string, string | undefined, State?]> = [
    ['no package.json', undefined],
    ['not JSON', '{'],
    ['no such script', '{"scripts":{}}'],
    ['too large', `${JSON.stringify({ scripts: SCRIPTS })}${' '.repeat(2_000_000)}`],
    ['a script file', '{"scripts":{"build":"tsc && node scripts/build.mjs"}}'],
    ['an unknown program', '{"scripts":{"build":"make-it"}}'],
    ['a post script that is not known', '{"scripts":{"build":"tsc","postbuild":"./after.sh"}}'],
    ['a background step', '{"scripts":{"build":"tsc & vite build"}}'],
    ['a pipe', '{"scripts":{"build":"tsc | tee log"}}'],
    ['a redirect', '{"scripts":{"build":"tsc > log"}}'],
    ['a substitution', '{"scripts":{"build":"tsc $(ship)"}}'],
    ['a loaded module', '{"scripts":{"build":"node --test --import ./ship.mjs"}}'],
    ['a module mocha loads', '{"scripts":{"build":"mocha --require ./deploy.mjs"}}'],
    ['a setup file jest runs', '{"scripts":{"build":"jest --globalSetup ./deploy.mjs"}}'],
    ['a file node runs as a test', '{"scripts":{"build":"node --test scripts/ship.mjs"}}'],
    ['a deploy file node runs as a test', '{"scripts":{"build":"node --test scripts/deploy.mjs"}}', 'finish'],
    ['another config', '{"scripts":{"build":"eslint -c ./ship.mjs ."}}'],
  ];
  for (const [name, content, expected = 'ask'] of cases) {
    withPackage(content, (workDir) => {
      const commands = new RunCommands();
      start(commands, workDir, 'npm run build');
      assert.equal(stateOf(commands), expected, name);
    });
  }
  withPackage(undefined, (workDir) => {
    writeFileSync(join(workDir, 'real.json'), JSON.stringify({ scripts: SCRIPTS }));
    symlinkSync(join(workDir, 'real.json'), join(workDir, 'package.json'));
    const commands = new RunCommands();
    start(commands, workDir, 'npm run build');
    assert.equal(stateOf(commands), 'ask', 'a link');
  });
  withPackage(JSON.stringify({ scripts: SCRIPTS }), (workDir) => {
    const moves = [['cd other', 'safe'], ['command pushd web', 'safe'], ['if cd web; then ls; fi', 'ask'], ['{ cd web; }', 'ask']] as const;
    for (const [move, after] of moves) {
      const commands = new RunCommands();
      start(commands, workDir, move);
      end(commands, 'ok');
      assert.equal(stateOf(commands), after, move);
      start(commands, workDir, 'npm run build');
      assert.equal(stateOf(commands), 'ask', `${move}: the run left the folder the package.json is in`);
    }
  });
});

test('BULLPEN-430: the project\'s own deploy command is a deploy, also when it looks like a build', () => {
  withPackage('{"scripts":{"build":"vite build"}}', (checkoutDir) => {
    const commands = new RunCommands();
    commands.started({ id: 'tu_1', command: 'npm run build', background: false }, { deployCommand: ['npm', 'run', 'build'], pushesToMain: true, checkoutDir });
    assert.equal(stateOf(commands), 'finish');
  });
});

test('BULLPEN-430: a tool other than Bash counts as a command too, unless it is known to run none', () => {
  const cases: Array<[string, Record<string, unknown>, State, State]> = [
    ['Monitor', { command: './ship.sh' }, 'ask', 'ask'],
    ['Monitor', { command: './deploy.sh' }, 'finish', 'finish'],
    ['Monitor', { command: 'cat log' }, 'ask', 'ask'],
    ['mcp__keg__deploy', {}, 'finish', 'finish'],
    ['mcp__workbench__task', { task_id: 'T-1' }, 'ask', 'safe'],
    ['SomethingNew', {}, 'ask', 'safe'],
    ['Read', { file_path: 'a.ts' }, 'safe', 'safe'],
    ['Edit', { file_path: 'a.ts' }, 'safe', 'safe'],
  ];
  withPackage(undefined, (checkoutDir) => {
    for (const [name, input, during, after] of cases) {
      const commands = new RunCommands();
      const parsed = parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name, input }] } }));
      for (const command of parsed.startedCommands) commands.started(command, { deployCommand: undefined, pushesToMain: true, checkoutDir });
      const label = `${name} ${JSON.stringify(input)}`;
      assert.equal(stateOf(commands), during, label);
      end(commands, 'ok');
      assert.equal(stateOf(commands), after, `${label}: once it ended`);
    }
  });
});

test('BULLPEN-430: after EnterWorktree the first package.json no longer vouches for npm test', () => {
  withPackage(JSON.stringify({ scripts: SCRIPTS }), (workDir) => {
    const commands = new RunCommands();
    const parsed = parseStreamLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_1', name: 'EnterWorktree', input: { name: 'x' } }] } }));
    for (const command of parsed.startedCommands) commands.started(command, { deployCommand: undefined, pushesToMain: true, checkoutDir: workDir });
    end(commands, 'ok');
    assert.equal(stateOf(commands), 'safe');
    start(commands, workDir, 'npm test');
    assert.equal(stateOf(commands), 'ask');
  });
});

test('BULLPEN-430: every command not known to be safe is reported on its own, and one too long to check says so', () => {
  const commands = new RunCommands();
  withPackage(undefined, (workDir) => {
    const long = `echo ${'x'.repeat(60_000)}`;
    for (const command of ['./one.sh &', './two.sh &', './two.sh &', long]) start(commands, workDir, command);
    assert.deepEqual(commands.notKnownSafe(), [{ text: './one.sh &', tooLong: false }, { text: './two.sh &', tooLong: false }, { text: long, tooLong: true }]);
  });
});
