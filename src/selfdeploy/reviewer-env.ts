import { join } from 'node:path';
import { realFsOps } from '../fs-ops.js';
import { OPENROUTER_BASE_URL } from '../usage/failover.js';

const CLAUDE_CONFIG_DIR_NAME = '.claude';
const CLAUDE_CREDENTIAL_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;
const OPENROUTER_TOKEN_KEY = 'ANTHROPIC_AUTH_TOKEN';

type CredentialKey = (typeof CLAUDE_CREDENTIAL_KEYS)[number];

export const REVIEWER_AUTH_FILE_ENV = 'BULLPEN_REVIEWER_AUTH_FILE';
export const MAX_REVIEWER_AUTH_FILE_BYTES = 4096;

export function reviewerAuthFileContent(credential: { key: string; value: string }): string {
  return `${credential.key}=${credential.value}\n`;
}

export type ReviewerAuthFileReader = (path: string, maxBytes: number) => string;

interface FileCredential {
  key: CredentialKey;
  value: string;
}

function isCredentialKey(key: string): key is CredentialKey {
  return (CLAUDE_CREDENTIAL_KEYS as readonly string[]).includes(key);
}

function readAuthFileText(path: string, readFile: ReviewerAuthFileReader): string {
  let text: string;
  try {
    text = readFile(path, MAX_REVIEWER_AUTH_FILE_BYTES + 1);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${REVIEWER_AUTH_FILE_ENV} file could not be read (${reason})`);
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_REVIEWER_AUTH_FILE_BYTES) {
    throw new Error(`${REVIEWER_AUTH_FILE_ENV} file is larger than ${MAX_REVIEWER_AUTH_FILE_BYTES} bytes`);
  }
  return text;
}

function parseAuthFile(text: string): FileCredential {
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  const line = lines[0] ?? '';
  if (lines.length !== 1) throw new Error(`${REVIEWER_AUTH_FILE_ENV} file must hold exactly one line`);
  const separator = line.indexOf('=');
  const key = separator < 0 ? '' : line.slice(0, separator);
  const value = separator < 0 ? '' : line.slice(separator + 1);
  if (!isCredentialKey(key)) throw new Error(`${REVIEWER_AUTH_FILE_ENV} file must name ${CLAUDE_CREDENTIAL_KEYS.join(' or ')}`);
  if (value === '') throw new Error(`${REVIEWER_AUTH_FILE_ENV} file has an empty value`);
  return { key, value };
}

function credentialFromProcessEnv(processEnv: NodeJS.ProcessEnv): FileCredential | undefined {
  for (const key of CLAUDE_CREDENTIAL_KEYS) {
    const value = processEnv[key];
    if (value !== undefined && value !== '') return { key, value };
  }
  return undefined;
}

function resolveCredential(processEnv: NodeJS.ProcessEnv, readFile: ReviewerAuthFileReader): FileCredential {
  const fromEnv = credentialFromProcessEnv(processEnv);
  if (fromEnv !== undefined) return fromEnv;
  const authFile = processEnv[REVIEWER_AUTH_FILE_ENV];
  if (authFile === undefined || authFile === '') {
    throw new Error(`no Claude credential: none of ${CLAUDE_CREDENTIAL_KEYS.join(', ')} is in the environment, and ${REVIEWER_AUTH_FILE_ENV} is not set`);
  }
  return parseAuthFile(readAuthFileText(authFile, readFile));
}

export function buildReviewerEnv(
  processEnv: NodeJS.ProcessEnv,
  dir: string,
  readFile: ReviewerAuthFileReader = realFsOps.readFile,
): Record<string, string> {
  const credential = resolveCredential(processEnv, readFile);
  const env: Record<string, string> = { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, CLAUDE_CONFIG_DIR_NAME) };
  const path = processEnv['PATH'];
  if (path !== undefined) env['PATH'] = path;
  if (credential.key === OPENROUTER_TOKEN_KEY) {
    env['ANTHROPIC_BASE_URL'] = OPENROUTER_BASE_URL;
    env['ANTHROPIC_API_KEY'] = '';
  }
  env[credential.key] = credential.value;
  return env;
}

export function registerReviewerCredentials(env: Record<string, string>, register: (value: string) => void): void {
  for (const key of CLAUDE_CREDENTIAL_KEYS) {
    const value = env[key];
    if (value !== undefined) register(value);
  }
}
