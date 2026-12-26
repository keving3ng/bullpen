import { closeSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';

const TOKEN_VARIABLE = 'BULLPEN_RUN_TOKEN';
const FIELDS_BEFORE_ENV_START = 47;

function environRange(): { start: number; length: number } {
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const afterName = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const [start, end] = afterName.slice(FIELDS_BEFORE_ENV_START).map(Number);
  if (!start || !end) throw new Error('cannot find this process environment to erase the run token');
  return { start, length: end - start };
}

function eraseFromProcessMemory(token: string): void {
  const { start, length } = environRange();
  const memory = openSync('/proc/self/mem', 'r+');
  try {
    const environ = Buffer.alloc(length);
    readSync(memory, environ, 0, length, start);
    const blank = Buffer.alloc(Buffer.byteLength(token));
    for (let at = environ.indexOf(token); at !== -1; at = environ.indexOf(token, at + blank.length)) {
      writeSync(memory, blank, 0, blank.length, start + at);
    }
  } finally {
    closeSync(memory);
  }
}

export function takeRunToken(): string | undefined {
  const token = process.env[TOKEN_VARIABLE];
  delete process.env[TOKEN_VARIABLE];
  if (!token) return undefined;
  for (const [name, value] of Object.entries(process.env)) {
    if (value?.includes(token)) delete process.env[name];
  }
  if (process.platform === 'linux') eraseFromProcessMemory(token);
  return token;
}
