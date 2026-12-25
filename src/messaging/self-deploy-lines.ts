import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';

export const SELF_DEPLOY_WINDOW_MS = 24 * 60 * 60 * 1000;
const ROLLED_BACK = 'rolled_back';
const FAILED_STATE = /fail|refus|reject|error|cancel/;
const FAILED_WATCH = /fail|unhealthy|error|timeout|timed_out/;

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
