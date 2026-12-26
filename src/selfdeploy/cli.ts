import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { Redactor } from '../store/redact.js';
import { createReviewer, gitRunner } from './process.js';
import { EXIT_FAIL, runSelfDeploy } from './run.js';
import { errorMessage } from '../errors.js';

const TEST_COMMAND = 'npm';
const TEST_ARGS = ['test'];
const STDERR_FD = 2;

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function runTests(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(TEST_COMMAND, TEST_ARGS, { stdio: ['ignore', STDERR_FD, STDERR_FD] });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

const reviewer = createReviewer({ source: process.env, register: (value) => redactor.register(value) });

function reportUsage(): void {
  for (const line of reviewer.takeUsageLines()) console.error(line);
}

async function deploy(): Promise<number> {
  return runSelfDeploy({
    git: gitRunner(),
    runTests,
    claude: reviewer.run,
    fetch,
    env: process.env,
    readTextFile: (path) => readFile(path, 'utf8'),
    writeTextFile: (path, content) => writeFile(path, content, 'utf8'),
    registerSecret: (value) => redactor.register(value),
    print,
    reportUsage,
  });
}

async function main(): Promise<number> {
  try {
    return await deploy();
  } finally {
    reportUsage();
  }
}

function exitWith(code: number): never {
  process.exit(code);
}

function exitOnError(error: unknown): never {
  process.stderr.write(`self-deploy: error: ${redactor.redact(errorMessage(error))}\n`);
  process.exit(EXIT_FAIL);
}

main().then(exitWith, exitOnError);
