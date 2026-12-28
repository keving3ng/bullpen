import { flattenDirectiveText } from '../directive-notice.js';
import { REPRODUCE_LABEL } from '../selfdeploy/run.js';
import { cutCredentialShapes } from '../web/client-json.js';
import type { StoredFinding } from './store.js';

export const REFUSAL_COMMENT_PREFIX = 'Bullpen release refusal (machine note):';
export const FINDING_PATH = /[\w@-]+(?:\/[\w.@-]+)*\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|html|css|sql)\b|Dockerfile|keg\.json/;
const FINDING_PLACE = new RegExp(`^(?:${FINDING_PATH.source})(?::\\d+(?:-\\d+)?)?: `);
const MAX_SHOWN_FINDINGS = 3;
const MAX_SHOWN_FINDING_CHARS = 300;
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

export function headline(finding: StoredFinding): string {
  return finding.text.split(REPRODUCE_LABEL)[0] ?? finding.text;
}

function blockingFindingLine(finding: StoredFinding): string {
  const about = finding.ticket === undefined ? '' : ` on ${finding.ticket}`;
  const words = cutCredentialShapes(headline(finding)).replace(FINDING_PLACE, '');
  return `\nThe reviewer's blocking finding${about}: "${flattenDirectiveText(words, MAX_SHOWN_FINDING_CHARS)}"`;
}

export function blockingFindingLines(findings: readonly StoredFinding[]): string {
  const more = findings.length - MAX_SHOWN_FINDINGS;
  const rest = more > 0 ? `\nIt blocked on ${more} more; Leon has the details.` : '';
  return `${findings.slice(0, MAX_SHOWN_FINDINGS).map(blockingFindingLine).join('')}${rest}`;
}
