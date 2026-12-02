/**
 * One-shot operator check for plan Task B4a Step 0 (run on Jonas, never by the app):
 *   docker exec bullpen node dist/usage/probe-check.js
 * Builds the real usage probe with Leon's environment and the vault OAuth token (as the app does),
 * prints the stored readings, probes twice ~20 s apart and prints a verdict. Writes nothing to the
 * Bullpen database (opened read-only; the probe's own failure events go to a throwaway in-memory
 * log) and never prints a secret: every secret read is registered with the redactor, and every
 * printed line is redacted. Exit 0 = enable, 2 = keep-disabled, 1 = error.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../config.js';
import { hardenProcess } from '../isolation.js';
import { prepareLeonEnv } from '../leon/env.js';
import { createSecretReader } from '../secrets.js';
import { DB_FILE_NAME, openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createUsageProbe } from './probe.js';
import { EXIT_ERROR, runProbeCheck } from './probe-verdict.js';
import { latestReadings } from './readings.js';

const PROJECTS_FILE = new URL('../../config/projects.json', import.meta.url);
const SCRATCH_DB = ':memory:';

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The probe's own error events (in the scratch log), already redacted by appendEvent. */
function printProbeErrors(scratch: DatabaseSync): void {
  const rows = scratch.prepare("SELECT json_extract(payload, '$.message') AS message FROM events WHERE kind = 'error' ORDER BY id").all();
  for (const row of rows) print(`probe error: ${String(row['message'])}`);
}

async function main(): Promise<number> {
  hardenProcess(process);
  const config = loadConfig(process.env, readFileSync(PROJECTS_FILE, 'utf8'));
  const secrets = createSecretReader({
    baoAddr: config.baoAddr,
    roleId: config.baoRoleId,
    readSecretId: async () => (await readFile(config.baoSecretIdFile, 'utf8')).trim(),
    fetch,
    redactor,
  });
  const oauthToken = await secrets.getSecret('claude-oauth-token');
  const env = prepareLeonEnv({ oauthToken, processEnv: process.env, dataDir: config.dataDir });
  const stored = new DatabaseSync(join(config.dataDir, DB_FILE_NAME), { readOnly: true });
  const scratch = openDatabase(SCRATCH_DB);
  const probe = createUsageProbe({ query, env: () => env, cwd: config.dataDir, db: scratch, redactor, now: () => new Date() });
  const code = await runProbeCheck({
    storedReadings: () => latestReadings(stored, new Date()),
    probe,
    wait: async (ms) => {
      await sleep(ms);
    },
    print,
  });
  printProbeErrors(scratch);
  stored.close();
  return code;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`probe-check: error: ${redactor.redact(messageOf(error)).split('\n').join(' | ')}\n`);
    process.exit(EXIT_ERROR);
  },
);
