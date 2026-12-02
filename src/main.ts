import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { decideIsolationAtStartup, hardenProcess } from './isolation.js';

const DEFAULT_PORT = 8410;
const MAX_PORT = 65_535;
const PROJECTS_FILE = new URL('../config/projects.json', import.meta.url);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failStartup(error: unknown): never {
  process.stderr.write(`bullpen: startup failed: ${messageOf(error).split('\n').join(' | ')}\n`);
  process.exit(1);
}

function portFromEnv(): number {
  const raw = process.env['PORT'];
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) throw new Error(`PORT is not a valid port: ${raw}`);
  return port;
}

async function main(): Promise<void> {
  hardenProcess(process);
  const config = loadConfig(process.env, readFileSync(PROJECTS_FILE, 'utf8'));
  const isolation = decideIsolationAtStartup({ getuid: () => process.getuid?.(), coordUser: config.coordUser, allowUnisolated: config.allowUnisolated });
  if (!isolation.ok) failStartup(new Error(isolation.reason));
  if (isolation.warning !== undefined) process.stderr.write(`bullpen: warning: ${isolation.warning}\n`);
  const app = await buildApp(config, {
    fetch,
    readSecretId: async () => (await readFile(config.baoSecretIdFile, 'utf8')).trim(),
    processEnv: process.env,
    port: portFromEnv(),
  });
  await app.start();

  const stop = (): void => {
    app.shutdown().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`bullpen: shutdown error: ${messageOf(error)}\n`);
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch(failStartup);
