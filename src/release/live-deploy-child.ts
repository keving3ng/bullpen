import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sleepUnlessAborted } from '../async.js';
import { errorMessage } from '../errors.js';
import { abortableFetch } from '../clients/abortable-fetch.js';
import { createReviewer, gitRunner } from '../selfdeploy/process.js';
import { holdForInfraGuard } from '../selfdeploy/infra-guard.js';
import { lastSucceededCommit, listRecentSelfDeploys, liveReleaseCommit } from '../selfdeploy/submit.js';
import { ATTEMPT_FILE_NAME, runSelfDeploy } from '../selfdeploy/run.js';
import type { SelfDeployDeps } from '../selfdeploy/run.js';
import type { ReviewedCommit, Signing } from '../selfdeploy/reviewer-attestation.js';
import { Redactor } from '../store/redact.js';
import type { CandidateTests, LiveDeployJob, LiveDeployResult, ParentMessage, ReviewMessage, SwapAnswer } from './live-deploy.js';
import { untrustedLines } from './untrusted-lines.js';

const HELD_IN_MEMORY_DIR = 'in-memory';
const TOKEN_NAME = 'keg-token';

function virtualFiles(input: LiveDeployJob): { tokenFile: string; replaceToken: (token: string) => void; read: (path: string) => Promise<string> } {
  const dir = join(dirname(input.recordFile), HELD_IN_MEMORY_DIR);
  const tokenFile = join(dir, TOKEN_NAME);
  const files = new Map([[tokenFile, input.kegToken], [join(dir, ATTEMPT_FILE_NAME), input.attempt]]);
  return {
    tokenFile,
    replaceToken: (token) => void files.set(tokenFile, token),
    read: async (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`the release job holds no file at ${path}`);
      return content;
    },
  };
}

interface Parent {
  runTests: () => Promise<CandidateTests>;
  awaitSwap: () => Promise<SwapAnswer>;
  attest: (reviewed: ReviewedCommit) => Promise<Signing | undefined>;
}

async function runLiveDeploy(input: LiveDeployJob, { runTests, awaitSwap, attest }: Parent, signal: AbortSignal): Promise<LiveDeployResult> {
  const redactor = new Redactor();
  redactor.register(input.kegToken);
  redactor.register(input.reviewerCredential.value);
  const testLines: string[] = [];
  const lines: string[] = [];
  const print = (line: string): void => void lines.push(redactor.redact(line));
  const register = (value: string): void => void redactor.register(value);
  const source = { PATH: process.env['PATH'], [input.reviewerCredential.key]: input.reviewerCredential.value };
  const reviewer = createReviewer({ source, register, signal, workRoot: dirname(input.recordFile), budgetUsd: input.reviewerCredential.budgetUsd, ...(input.reviewerModel === undefined ? {} : { model: input.reviewerModel }) });
  const files = virtualFiles(input);
  const git = gitRunner({ cwd: input.liveDir, env: input.gitEnv, globalArgs: ['--no-replace-objects'], signal });
  const toKeg = abortableFetch(fetch, signal);
  const connection = { kegUrl: input.selfDeployEnv['KEG_URL'] ?? '', agent: input.selfDeployEnv['KEG_AGENT'] ?? '', token: input.kegToken };
  const deps: SelfDeployDeps = {
    git,
    runTests: async () => {
      const tests = await runTests();
      signal.throwIfAborted();
      testLines.push(untrustedLines('test', redactor.redact(tests.output)));
      return tests.passed;
    },
    claude: async (prompt) => {
      const startMs = Date.now();
      try {
        return await reviewer.run(prompt);
      } finally {
        void send({ kind: 'answered', startMs, endMs: Date.now() }).catch((error: unknown) => console.error(`review time not sent: ${errorMessage(error)}`));
      }
    },
    beforeSubmit: async () => {
      const answer = await awaitSwap();
      signal.throwIfAborted();
      if (!answer.go) return answer;
      redactor.register(answer.kegToken);
      files.replaceToken(answer.kegToken);
      connection.token = answer.kegToken;
      return answer;
    },
    attest: async (reviewed) => {
      const signing = await attest(reviewed);
      signal.throwIfAborted();
      return signing;
    },
    fetch: holdForInfraGuard(toKeg, git, async () => [await liveReleaseCommit(connection, toKeg), lastSucceededCommit(await listRecentSelfDeploys(connection, toKeg))]),
    env: { ...input.selfDeployEnv, KEG_TOKEN_FILE: files.tokenFile, BULLPEN_SELF_DEPLOY_FILE: input.recordFile },
    readTextFile: files.read,
    writeTextFile: (path, content) => writeFile(path, content, 'utf8'),
    registerSecret: register,
    print,
    reportUsage: () => void send({ kind: 'reviewed', reviewer: reviewer.report() }).catch((error: unknown) => console.error(`reviewer report not sent: ${errorMessage(error)}`)),
    announceLoosening: (notice) => send({ kind: 'announce', notice }),
    poll: {
      sleep: async (ms) => {
        await sleepUnlessAborted(ms, signal);
        signal.throwIfAborted();
      },
      ...(input.pollIntervalMs === undefined ? {} : { intervalMs: input.pollIntervalMs }),
    },
  };
  try {
    const code = await runSelfDeploy(deps);
    return { code, output: [...testLines, ...lines].join('\n'), reviewer: reviewer.report() };
  } catch (error) {
    return { code: 1, output: `self-deploy failed: ${errorMessage(error)}`, reviewer: reviewer.report() };
  }
}

function send(message: ReviewMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.send === undefined) return reject(new Error('the release job is not listening'));
    process.send(message, undefined, {}, (error) => (error === null ? resolve() : reject(error)));
  });
}

async function review(job: LiveDeployJob, parent: Parent, signal: AbortSignal): Promise<void> {
  let result: LiveDeployResult;
  try {
    result = await runLiveDeploy(job, parent, signal);
  } catch (error) {
    result = { code: 1, output: `self-deploy failed: ${errorMessage(error)}` };
  }
  await send({ kind: 'done', ...result });
  process.disconnect();
}

function listen(): void {
  const stop = new AbortController();
  let tested: (tests: CandidateTests) => void = () => undefined;
  let swapped: (answer: SwapAnswer) => void = () => undefined;
  const awaitSwap = async (): Promise<SwapAnswer> => {
    const answer = new Promise<SwapAnswer>((resolve) => {
      swapped = resolve;
    });
    await send({ kind: 'passed' });
    return answer;
  };
  const runTests = async (): Promise<CandidateTests> => {
    const answer = new Promise<CandidateTests>((resolve) => {
      tested = resolve;
    });
    await send({ kind: 'test' });
    return answer;
  };
  let attested: (signing: Signing | undefined) => void = () => undefined;
  const attest = async (reviewed: ReviewedCommit): Promise<Signing | undefined> => {
    const answer = new Promise<Signing | undefined>((resolve) => {
      attested = resolve;
    });
    await send({ kind: 'attest', reviewed });
    return answer;
  };
  process.on('disconnect', () => stop.abort());
  process.on('message', (message: ParentMessage) => {
    if (message.kind === 'abort') return stop.abort();
    if (message.kind === 'tested') return tested(message);
    if (message.kind === 'swap') return swapped(message.answer);
    if (message.kind === 'attested') return attested(message.signing);
    void review(message.job, { runTests, awaitSwap, attest }, stop.signal).finally(() => process.exit());
  });
}

listen();
