import { cutCredentialShapes } from '../web/client-json.js';

const EXTRA_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40}/,
  /\bsk-(proj-)?[A-Za-z0-9_-]{32,}/,
  /\bwbt_[A-Za-z0-9_-]{20,}/,
  /\bxox[bapr]-[A-Za-z0-9-]{20,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/,
];

export function hasSecretShape(text: string): boolean {
  return cutCredentialShapes(text) !== text || EXTRA_SHAPES.some((shape) => shape.test(text));
}
