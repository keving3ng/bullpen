import { cutCredentialShapes } from './client-json.js';

const MARKER = '[redacted]';
const MAX_MASKED_CHARS = 4_096;
const WORD_END = String.raw`(?:[\s,;&|)}\]]|$)`;
const FIRST_PIECE = String.raw`(?:\\"[\s\S]*?(?:\\"|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]|[^\s"'\\])`;
const NEXT_PIECE = String.raw`(?:\\(?!["']${WORD_END})[\s\S]|"(?!${WORD_END})(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?!${WORD_END})[^']*(?:'|$)|[^\s"'\\])`;
const VALUE = `${FIRST_PIECE}${NEXT_PIECE}*`;
const SECRET_NAME = String.raw`(?:pass(?:word|wd|phrase|code)?|pwd|secret|token|credentials?|auth(?!or)|api[_-]?key|key)[\w-]*`;
const NEXT_ARGUMENT = String.raw`(?:\s+|["']\s*,\s*)`;

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_LOGIN = /:\/\/(?:[^\s:/@]*:\S*|[^\s:/@]{16,})@/g;
const URL_LOGIN_CUT = /:\/\/[^\s:/@]*:(?!\d{1,5}(?:\D|$))\S*$/;
const LOGIN_HEADER = /\b((?:proxy-)?authorization|cookie)(\\?["']?\s*[:=]\s*\\?["']?)[^"'\n]+/gi;
const USER_FLAG = new RegExp(String.raw`(?<![\w-])(-[a-z]{0,6}u|--(?:proxy-)?user)(${NEXT_ARGUMENT}|=|)(${VALUE})`, 'gi');
const SECRET_FLAG = new RegExp(String.raw`(?<![\w-])(--?[\w-]{0,40}?${SECRET_NAME})(${NEXT_ARGUMENT})(?!-)${VALUE}`, 'gi');
const SECRET_ASSIGNMENT = new RegExp(String.raw`(${SECRET_NAME}\\?["']?\s*[:=]\s*)${VALUE}`, 'gi');
const PROVIDER_KEYS = [
  /(?<![A-Za-z0-9])(?:sk-|[srp]k_(?:live|test)_|whsec_|AIza|xox[a-z]-|xapp-|glpat-|npm_|hf_|gsk_|xai-|wbt_|rt_|dop_v1_|pypi-|r8_|shp[a-z]{2}_|lin_api_|SG\.)[A-Za-z0-9._-]{16,}/g,
  /(?<![A-Za-z0-9])ASIA[0-9A-Z]{16}/g,
  /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]{10,}/g,
];

export function maskCommandSecrets(command: string): string {
  const named = command
    .slice(0, MAX_MASKED_CHARS)
    .replace(PRIVATE_KEY, MARKER)
    .replace(URL_LOGIN, `://${MARKER}@`)
    .replace(URL_LOGIN_CUT, `://${MARKER}`)
    .replace(LOGIN_HEADER, `$1$2${MARKER}`)
    .replace(USER_FLAG, (whole, flag: string, gap: string, value: string) => (value.includes(':') ? `${flag}${gap}${MARKER}` : whole))
    .replace(SECRET_FLAG, `$1$2${MARKER}`)
    .replace(SECRET_ASSIGNMENT, `$1${MARKER}`);
  return PROVIDER_KEYS.reduce((masked, shape) => masked.replace(shape, MARKER), cutCredentialShapes(named));
}
