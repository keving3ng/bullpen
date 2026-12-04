import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { flattenDirectiveText } from '../directive-notice.js';

/**
 * The morning brief's self-deploy lines (Task B5): counts over Keg's last 24 h, then one line per
 * self-deploy. Revert buttons stay in keg-approver; the brief only reports.
 */

export const SELF_DEPLOY_WINDOW_MS = 24 * 60 * 60 * 1000;
const ROUTINE = 'routine';
const SUCCEEDED_STATES: readonly string[] = ['succeeded', 'live'];
const ROLLED_BACK = 'rolled_back';
const RELEASE_SHORT_LENGTH = 8;
/** A release id's type prefix (`rel_`), dropped so the short form keeps 8 identifying characters. */
const RELEASE_PREFIX = /^[a-z]+_/;
const MAX_FIELD_LENGTH = 40;
const UNKNOWN = '?';
const NONE = '-';

interface SelfDeployCounts {
  routine: number;
  approved: number;
  rolledBack: number;
  /** Everything else (refused, failed, pending, an unapproved non-routine success): keeps the counts adding up. */
  other: number;
}

function field(text: string): string {
  return flattenDirectiveText(text, MAX_FIELD_LENGTH);
}

function countOf(rows: readonly KegSelfDeployRow[]): SelfDeployCounts {
  const counts: SelfDeployCounts = { routine: 0, approved: 0, rolledBack: 0, other: 0 };
  for (const row of rows) {
    if (row.state === ROLLED_BACK) counts.rolledBack += 1;
    else if (row.approved) counts.approved += 1;
    else if (SUCCEEDED_STATES.includes(row.state) && (row.classification ?? ROUTINE) === ROUTINE) counts.routine += 1;
    else counts.other += 1;
  }
  return counts;
}

function count(value: number | null): string {
  return value === null ? UNKNOWN : String(value);
}

/** `<ticket> <files>f/<lines>l <release short> <watch result>`; the state stands in for a missing watch result. */
function selfDeployLine(row: KegSelfDeployRow): string {
  const ticket = row.ticket === null ? NONE : field(row.ticket);
  const release = row.releaseId === null ? NONE : field(row.releaseId.replace(RELEASE_PREFIX, '').slice(0, RELEASE_SHORT_LENGTH));
  const result = field(row.watchResult ?? row.state);
  return `- ${ticket} ${count(row.files)}f/${count(row.lines)}l ${release} ${result}`;
}

/** No lines when Keg listed no self-deploy in the window. */
export function selfDeployBriefLines(rows: readonly KegSelfDeployRow[]): string[] {
  if (rows.length === 0) return [];
  const counts = countOf(rows);
  const other = counts.other === 0 ? '' : `, ${counts.other} other`;
  const head = `Self-deploys (24 h): ${counts.routine} routine, ${counts.approved} approved, ${counts.rolledBack} rolled back${other}`;
  return [head, ...rows.map(selfDeployLine)];
}
