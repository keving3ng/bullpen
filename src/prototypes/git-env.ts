/** The git env of a prototype's coordinator: the Keg credential helper instead of a token in the environment. */
import { fileURLToPath } from 'node:url';

const HELPER_SCRIPT = fileURLToPath(new URL('./credential-helper.js', import.meta.url));

export function prototypeCredentialHelper(name: string): string {
  return `!"${process.execPath}" "${HELPER_SCRIPT}" ${name}`;
}
