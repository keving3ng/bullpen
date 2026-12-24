import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { errorMessage } from './errors.js';
import { HAIKU, OPUS, SONNET } from './models.js';
import { pricesFor } from './usage/token-cost.js';
import type { TokenPrices } from './usage/token-cost.js';

const run = promisify(execFile);

const CLI_PACKAGE = '@anthropic-ai/claude-code';
const PROBE_WORD = 'bullpen-model-probe';
const PROBE_PROMPT = `Run the shell command \`echo ${PROBE_WORD}\` with the Bash tool and return exactly what it printed.`;
const PROBE_SCHEMA = JSON.stringify({ type: 'object', properties: { output: { type: 'string' } }, required: ['output'] });
const PROBE_ENV_NAMES = ['PATH', 'HOME', 'USER', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];
const UNRECOGNIZED = 'claude-code:unrecognized_model';
const MIN_RELEASE_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 180_000;
const PROBE_ERROR_CHARS = 400;
const PRICE_TOLERANCE = 1.01;
const TOKENS_PER_MTOK = 1_000_000;
const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;
const HAIKU_PRICES: TokenPrices = { inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01 };

export const EXIT_UP_TO_DATE = 0;
export const EXIT_FAILED = 1;
export const EXIT_NEWER = 10;

export interface ModelClass {
  alias: 'opus' | 'sonnet' | 'haiku';
  current: string;
  prices: TokenPrices;
}

export const MODEL_CLASSES: readonly ModelClass[] = [
  { alias: 'opus', current: OPUS, prices: pricesFor(OPUS) },
  { alias: 'sonnet', current: SONNET, prices: pricesFor(SONNET) },
  { alias: 'haiku', current: HAIKU, prices: HAIKU_PRICES },
];

const usageSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadInputTokens: z.number(),
  cacheCreationEphemeral5mInputTokens: z.number(),
  cacheCreationEphemeral1hInputTokens: z.number(),
  costUSD: z.number(),
});

const resultSchema = z.object({
  is_error: z.boolean(),
  num_turns: z.number(),
  structured_output: z.object({ output: z.string() }).optional(),
  modelUsage: z.record(z.string(), usageSchema),
});

export interface ProbeRun {
  stdout: string;
  stderr: string;
}

export interface Verdict {
  status: 'current' | 'newer' | 'failed';
  line: string;
}

export function installEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return { PATH: env['PATH'], HOME: home };
}

export function probeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(PROBE_ENV_NAMES.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
}

function ceilingUsd({ prices }: ModelClass, usage: z.infer<typeof usageSchema>): number {
  const writes = usage.cacheCreationEphemeral5mInputTokens * CACHE_WRITE_5M_MULTIPLIER + usage.cacheCreationEphemeral1hInputTokens * CACHE_WRITE_1H_MULTIPLIER;
  const dollars =
    (usage.inputTokens + writes) * prices.inputPerMTok +
    usage.outputTokens * prices.outputPerMTok +
    usage.cacheReadInputTokens * prices.cacheReadPerMTok;
  return dollars / TOKENS_PER_MTOK;
}

function isLaterVersion(model: string, current: string): boolean {
  const version = (id: string): string => id.replace(/^claude-[a-z]+-/, '').replace(/-\d{8}$/, '').replaceAll('-', '.');
  return version(model).localeCompare(version(current), 'en', { numeric: true }) > 0;
}

function failed(modelClass: ModelClass, why: string): Verdict {
  return { status: 'failed', line: `${modelClass.alias}: stay on ${modelClass.current}: ${why}` };
}

export function judgeProbe(modelClass: ModelClass, probe: ProbeRun): Verdict {
  if (probe.stderr.includes(UNRECOGNIZED)) return failed(modelClass, 'the CLI does not recognise the model');
  const result = resultSchema.parse(JSON.parse(probe.stdout));
  const used = Object.entries(result.modelUsage).find(([model]) => model.startsWith(`claude-${modelClass.alias}-`));
  if (used === undefined) return failed(modelClass, `no ${modelClass.alias} model ran`);
  const [used1m, usage] = used;
  const model = used1m.replace(/\[1m\]$/, '');
  if (model !== modelClass.current && !isLaterVersion(model, modelClass.current)) return { status: 'current', line: `${modelClass.alias}: nothing newer than ${modelClass.current}; this CLI gives ${model}` };
  if (result.is_error) return failed(modelClass, `${model} returned an error`);
  if (result.num_turns < 2 || result.structured_output?.output.trim() !== PROBE_WORD) return failed(modelClass, `${model} did not use the tool and return structured output`);
  if (usage.costUSD > ceilingUsd(modelClass, usage) * PRICE_TOLERANCE) return failed(modelClass, `${model} costs more than ${modelClass.current}`);
  if (model === modelClass.current) return { status: 'current', line: `${modelClass.alias}: ${model} is the newest` };
  return { status: 'newer', line: `${modelClass.alias}: ${model} passed; move from ${modelClass.current}` };
}

function probeError(error: unknown): string {
  const printed = z.object({ stdout: z.string() }).safeParse(error);
  const reason = printed.success ? /"result":"((?:[^"\\]|\\.)*)"/.exec(printed.data.stdout)?.[1] : undefined;
  return reason ?? errorMessage(error).slice(0, PROBE_ERROR_CHARS);
}

async function probeAlias(claude: string, cwd: string, modelClass: ModelClass): Promise<Verdict> {
  const args = ['-p', PROBE_PROMPT, '--model', modelClass.alias, '--output-format', 'json', '--json-schema', PROBE_SCHEMA, '--tools', 'Bash', '--allowedTools', 'Bash', '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence'];
  try {
    const probing = run(claude, args, { cwd, env: probeEnv(process.env), timeout: PROBE_TIMEOUT_MS });
    probing.child.stdin?.end();
    return judgeProbe(modelClass, await probing);
  } catch (error) {
    return failed(modelClass, `the probe did not run: ${probeError(error)}`);
  }
}

export function exitCodeFor(verdicts: readonly Verdict[]): number {
  if (verdicts.some((verdict) => verdict.status === 'failed')) return EXIT_FAILED;
  return verdicts.some((verdict) => verdict.status === 'newer') ? EXIT_NEWER : EXIT_UP_TO_DATE;
}

async function main(): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), 'bullpen-model-check-'));
  try {
    const env = installEnv(process.env, dir);
    await run('npm', ['install', '--prefix', dir, `--before=${new Date(Date.now() - MIN_RELEASE_AGE_MS).toISOString()}`, CLI_PACKAGE], { env, timeout: INSTALL_TIMEOUT_MS });
    const claude = join(dir, 'node_modules', '.bin', 'claude');
    const version = await run(claude, ['--version'], { env, timeout: PROBE_TIMEOUT_MS });
    console.log(`newest CLI at least 3 days old: ${version.stdout.trim()}`);
    const verdicts: Verdict[] = [];
    for (const modelClass of MODEL_CLASSES) verdicts.push(await probeAlias(claude, dir, modelClass));
    for (const verdict of verdicts) console.log(verdict.line);
    return exitCodeFor(verdicts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
