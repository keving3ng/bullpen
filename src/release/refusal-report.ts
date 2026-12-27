import { cutCredentialShapes } from '../web/client-json.js';

export const REFUSAL_COMMENT_PREFIX = 'Bullpen release refusal (machine note):';
const FAILED_TEST = /^test\| +✖ (?!failing tests:)(.+?)(?: \([\d.]+m?s\))?$/gm;
const MAX_FAILED_TESTS = 10;
const MAX_FAILED_TEST_CHARS = 200;

export function failedTests(output: string): string[] {
  const names = [...output.matchAll(FAILED_TEST)].map((match) => cutCredentialShapes(match[1] ?? '').slice(0, MAX_FAILED_TEST_CHARS));
  return [...new Set(names)].slice(0, MAX_FAILED_TESTS);
}

export function refusalCause(output: string): string {
  const last = cutCredentialShapes(output.trim().split('\n').at(-1) ?? '');
  const failed = failedTests(output);
  return failed.length === 0 ? last : `${last}; failing tests: ${failed.join('; ')}`;
}
