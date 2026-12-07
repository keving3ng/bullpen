import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';

/**
 * The morning brief's self-deploy line (Task B5, reworked in BULLPEN-50): routine self-deploys are not news,
 * so the brief only says how many of Keg's last 24 h were rolled back, failed, or went out but failed the
 * health watch (which never reverts). Revert buttons stay in
 * keg-approver; the brief only reports.
 */

export const SELF_DEPLOY_WINDOW_MS = 24 * 60 * 60 * 1000;
const ROLLED_BACK = 'rolled_back';
/** Keg states that mean the self-deploy did not go out (refused, rejected, failed, error, ...). */
const FAILED_STATE = /fail|refus|reject|error|cancel/;
/** Watch results that mean the release went out but did not stay healthy (the watch never reverts). */
const FAILED_WATCH = /fail|unhealthy|error|timeout|timed_out/;

/** One plain line when something went wrong; undefined when every self-deploy went fine (or there were none). */
export function selfDeployTroubleLine(rows: readonly KegSelfDeployRow[]): string | undefined {
  const rolledBack = rows.filter((row) => row.state === ROLLED_BACK).length;
  const rest = rows.filter((row) => row.state !== ROLLED_BACK);
  const failed = rest.filter((row) => FAILED_STATE.test(row.state.toLowerCase())).length;
  const unhealthy = rest.filter((row) => !FAILED_STATE.test(row.state.toLowerCase()) && FAILED_WATCH.test((row.watchResult ?? '').toLowerCase())).length;
  const parts: string[] = [];
  if (rolledBack > 0) parts.push(`${rolledBack} rolled back`);
  if (failed > 0) parts.push(`${failed} did not go out`);
  if (unhealthy > 0) parts.push(`${unhealthy} went out but failed the health watch and ${unhealthy === 1 ? 'is' : 'are'} still live`);
  return parts.length === 0 ? undefined : `Bullpen's own deploys in the last day: ${parts.join(', ')}.`;
}
