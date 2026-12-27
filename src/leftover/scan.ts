import { cutCredentialShapes } from '../web/client-json.js';

const EXTRA_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40}/,
  /\bsk-(proj-)?[A-Za-z0-9_-]{32,}/,
  /\bwbt_[A-Za-z0-9_-]{20,}/,
  /\brt_[A-Za-z0-9._-]{20,}/,
  /\bxox[bapr]-[A-Za-z0-9-]{20,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/,
];

const SECRET_LENGTH = 20;

export function hasSecretShape(text: string, known: readonly string[] = []): boolean {
  return cutCredentialShapes(text) !== text || EXTRA_SHAPES.some((shape) => shape.test(text)) || known.some((secret) => text.includes(secret));
}

export function signInValues(authFile: string): string[] {
  const values: string[] = [];
  try {
    JSON.parse(authFile, (_key, value: unknown) => {
      if (typeof value === 'string' && value.length >= SECRET_LENGTH) values.push(value);
      return value;
    });
  } catch {
    throw new Error('the sign-in file is not valid JSON');
  }
  return values;
}
