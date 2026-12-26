import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sleepUnlessAborted } from '../async.js';
import { createReviewer, gitRunner } from '../selfdeploy/process.js';
import { ATTEMPT_FILE_NAME, runSelfDeploy } from '../selfdeploy/run.js';
import type { SelfDeployDeps } from '../selfdeploy/run.js';
import { Redactor } from '../store/redact.js';

const TEST_LINE_PREFIX = 'test| ';
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/;
const HELD_IN_MEMORY_DIR = 'in-memory';
const TOKEN_NAME = 'keg-token';

export interface CandidateTests {
  passed: boolean;
  output: string;
}

export interface LooseningNotice {
  commitSha: string;
  text: string;
}

export interface LiveDeployInput {
  liveDir: string;
  gitEnv: Record<string, string>;
  selfDeployEnv: Record<string, string>;
  recordFile: string;
  kegToken: string;
  attempt: string;
  reviewerCredential: { key: string; value: string };
  runTests: (signal: AbortSignal) => Promise<CandidateTests>;
  fetch: typeof fetch;
  pollIntervalMs?: number;
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  signal: AbortSignal;
}

function asTestOutput(output: string): string[] {
  return output.split(LINE_BREAKS).map((line) => `${TEST_LINE_PREFIX}${line}`);
}

function virtualFiles(input: LiveDeployInput): { tokenFile: string; read: (path: string) => Promise<string> } {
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

export async function runLiveDeploy(input: LiveDeployInput): Promise<{ code: number; output: string }> {
  const { signal } = input;
  const redactor = new Redactor();
  redactor.register(input.kegToken);
  redactor.register(input.reviewerCredential.value);
  const testLines: string[] = [];
  const lines: string[] = [];
  const print = (line: string): void => void lines.push(redactor.redact(line));
  const register = (value: string): void => void redactor.register(value);
  const source = { PATH: process.env['PATH'], [input.reviewerCredential.key]: input.reviewerCredential.value };
  const reviewer = createReviewer({ source, register, signal });
  const files = virtualFiles(input);
  const deps: SelfDeployDeps = {
    git: gitRunner({ cwd: input.liveDir, env: input.gitEnv, globalArgs: ['--no-replace-objects'], signal }),
    runTests: async () => {
      const tests = await input.runTests(signal);
      signal.throwIfAborted();
      testLines.push(...asTestOutput(redactor.redact(tests.output)));
      return tests.passed;
    },
    claude: reviewer.run,
    fetch: (url, init) => input.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
    env: { ...input.selfDeployEnv, KEG_TOKEN_FILE: files.tokenFile, BULLPEN_SELF_DEPLOY_FILE: input.recordFile },
    readTextFile: files.read,
    writeTextFile: (path, content) => writeFile(path, content, { encoding: 'utf8', signal }),
    registerSecret: register,
    print,
    reportUsage: () => lines.push(...reviewer.takeUsageLines()),
    announceLoosening: input.announceLoosening,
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
