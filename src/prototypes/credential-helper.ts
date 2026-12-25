import { readFileSync } from 'node:fs';
import { createKegPrototypesClient } from '../clients/keg-prototypes.js';

const [name, operation] = process.argv.slice(2);
const kegUrl = process.env['KEG_URL'];
const tokenFile = process.env['KEG_TOKEN_FILE'];

if (operation === 'get' && name !== undefined && kegUrl !== undefined && tokenFile !== undefined) {
  try {
    const client = createKegPrototypesClient({ baseUrl: kegUrl, agent: process.env['KEG_AGENT'] ?? 'bullpen', getToken: async () => '', fetch });
    const token = await client.repoToken(name, readFileSync(tokenFile, 'utf8').trim());
    process.stdout.write(`username=x-access-token\npassword=${token}\n`);
  } catch (error) {
    process.stderr.write(`keg gave no repo token: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
