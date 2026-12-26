import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sleepUnlessAborted } from '../async.js';
import { errorMessage } from '../errors.js';
import { abortableFetch } from '../clients/abortable-fetch.js';
import { createReviewer, gitRunner } from '../selfdeploy/process.js';
import { ATTEMPT_FILE_NAME, runSelfDeploy } from '../selfdeploy/run.js';
import type { SelfDeployDeps } from '../selfdeploy/run.js';
import { Redactor } from '../store/redact.js';
import type { LiveDeployJob, LiveDeployResult, ParentMessage, ReviewMessage } from './live-deploy.js';
import { runAsCoord } from './run-as.js';
import { untrustedLines } from './untrusted-lines.js';

const HELD_IN_MEMORY_DIR = 'in-memory';
const TOKEN_NAME = 'keg-token';

function virtualFiles(input: LiveDeployJob): { tokenFile: string; read: (path: string) => Promise<string> } {
  const dir = join(dirname(input.recordFile), HELD_IN_MEMORY_DIR);
  const tokenFile = join(dir, TOKEN_NAME);
  const files = new Map([[tokenFile, input.kegToken], [join(dir, ATTEMPT_FILE_NAME), input.attempt]]);
  return {
    tokenFile,
    read: async (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`the release job holds no file at ${path}`);
      return content;
    },
  };
}

async function runLiveDeploy(input: LiveDeployJob, signal: AbortSignal): Promise<LiveDeployResult> {
  const redactor = new Redactor();
  redactor.register(input.kegToken);
  redactor.register(input.reviewerCredential.value);
  const testLines: string[] = [];
  const lines: string[] = [];
  const print = (line: string): void => void lines.push(redactor.redact(line));
  const register = (value: string): void => void redactor.register(value);
  const source = { PATH: process.env['PATH'], [input.reviewerCredential.key]: input.reviewerCredential.value };
  const reviewer = createReviewer({ source, register, signal, workRoot: dirname(input.recordFile) });
  const files = virtualFiles(input);
  const deps: SelfDeployDeps = {
    git: gitRunner({ cwd: input.liveDir, env: input.gitEnv, globalArgs: ['--no-replace-objects'], signal }),
    runTests: async () => {
      const tests = await runAsCoord(input.tests, input.user, signal);
      signal.throwIfAborted();
      testLines.push(untrustedLines('test', redactor.redact(tests.output)));
      return tests.code === 0;
    },
    claude: reviewer.run,
    fetch: abortableFetch(fetch, signal),
    env: { ...input.selfDeployEnv, KEG_TOKEN_FILE: files.tokenFile, BULLPEN_SELF_DEPLOY_FILE: input.recordFile },
    readTextFile: files.read,
    writeTextFile: (path, content) => writeFile(path, content, 'utf8'),
    registerSecret: register,
    print,
    reportUsage: () => lines.push(...reviewer.takeUsageLines()),
    announceLoosening: (notice) => send({ kind: 'announce', notice }),
    poll: {
      sleep: async (ms) => {
        await sleepUnlessAborted(ms, signal);
        signal.throwIfAborted();
      },
      ...(input.pollIntervalMs === undefined ? {} : { intervalMs: input.pollIntervalMs }),
    },
  };
  const code = await runSelfDeploy(deps);
  deps.reportUsage();
  return { code, output: [...testLines, ...lines].join('\n') };
}

function send(message: ReviewMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.send === undefined) return reject(new Error('the release job is not listening'));
    process.send(message, undefined, {}, (error) => (error === null ? resolve() : reject(error)));
  });
}

async function review(job: LiveDeployJob, signal: AbortSignal): Promise<void> {
  let result: LiveDeployResult;
  try {
    result = await runLiveDeploy(job, signal);
  } catch (error) {
    result = { code: 1, output: `self-deploy failed: ${errorMessage(error)}` };
  }
  await send({ kind: 'done', ...result });
  process.disconnect();
}

function listen(): void {
  const stop = new AbortController();
  process.on('disconnect', () => stop.abort());
  process.on('message', (message: ParentMessage) => {
    if (message.kind === 'abort') return stop.abort();
    void review(message.job, stop.signal).finally(() => process.exit());
  });
}

listen();
