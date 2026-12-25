import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { hardenProcess } from '../isolation.js';
import { readProjectsFile } from '../projects-file.js';
import { createSecretReader } from '../secrets.js';
import { Redactor } from '../store/redact.js';
import { CMS_SECRET_NAME } from './publish.js';
import { EXIT_FAIL, runPublishCheck } from './publish-check.js';
import { errorMessage } from '../errors.js';


const redactor = new Redactor();

function print(line: string): void {
  process.stdout.write(`${redactor.redact(line)}\n`);
}

async function main(): Promise<number> {
  hardenProcess(process);
  const config = loadConfig(process.env, readProjectsFile(process.env));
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
    process.stderr.write(`publish-check: error: ${redactor.redact(errorMessage(error)).split('\n').join(' | ')}\n`);
    process.exit(EXIT_FAIL);
  },
);
