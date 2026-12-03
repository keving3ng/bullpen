/**
 * One-shot operator check for BULLPEN-21 (run on Jonas, never by the app):
 *   docker exec bullpen node dist/blog/publish-check-cli.js
 * Reads the CMS secret from the vault as the app does, writes the fixed check post with
 * `published: false`, and confirms it is not public (see publish-check.ts). Prints status codes only;
 * the secret is registered with the redactor and every printed line is redacted.
 * Exit 0 = pass, 1 = fail or error, 3 = the check post is public.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { hardenProcess } from '../isolation.js';
import { createSecretReader } from '../secrets.js';
import { Redactor } from '../store/redact.js';
import { CMS_SECRET_NAME } from './publish.js';
import { EXIT_FAIL, runPublishCheck } from './publish-check.js';

const PROJECTS_FILE = new URL('../../config/projects.json', import.meta.url);

const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(): Promise<number> {
  hardenProcess(process);
  const config = loadConfig(process.env, readFileSync(PROJECTS_FILE, 'utf8'));
  if (config.blogPublishUrl === undefined) {
    print('verdict: FAIL (BULLPEN_BLOG_PUBLISH_URL is not set in this container)');
    return EXIT_FAIL;
  }
  const secrets = createSecretReader({
    baoAddr: config.baoAddr,
    roleId: config.baoRoleId,
    readSecretId: async () => (await readFile(config.baoSecretIdFile, 'utf8')).trim(),
    fetch,
    redactor,
  });
  const secret = await secrets.getSecret(CMS_SECRET_NAME);
  redactor.register(secret);
  return runPublishCheck({ baseUrl: config.blogPublishUrl, fetch, secret, print });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`publish-check: error: ${redactor.redact(messageOf(error)).split('\n').join(' | ')}\n`);
    process.exit(EXIT_FAIL);
  },
);
