import { fileURLToPath } from 'node:url';

const HELPER_SCRIPT = fileURLToPath(new URL('./credential-helper.js', import.meta.url));

export function prototypeCredentialHelper(name: string): string {
  return `!"${process.execPath}" "${HELPER_SCRIPT}" ${name}`;
}
