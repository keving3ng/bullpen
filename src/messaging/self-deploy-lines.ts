import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';

const ROLLED_BACK = 'rolled_back';
const FAILED_STATE = /fail|refus|reject|error|cancel/;
const FAILED_WATCH = /fail|unhealthy|error|timeout|timed_out/;

export function didNotGoOut(row: KegSelfDeployRow): boolean {
  return row.state !== ROLLED_BACK && FAILED_STATE.test(row.state.toLowerCase());
}

export function selfDeployTroubleLine(rows: readonly KegSelfDeployRow[]): string | undefined {
  const rolledBack = rows.filter((row) => row.state === ROLLED_BACK).length;
  const rest = rows.filter((row) => row.state !== ROLLED_BACK);
  const failed = rows.filter(didNotGoOut).length;
  const unhealthy = rest.filter((row) => !didNotGoOut(row) && FAILED_WATCH.test((row.watchResult ?? '').toLowerCase())).length;
  const parts: string[] = [];
  if (rolledBack > 0) parts.push(`${rolledBack} rolled back`);
  if (failed > 0) parts.push(`${failed} did not go out`);
  if (unhealthy > 0) parts.push(`${unhealthy} went out but failed the health watch and ${unhealthy === 1 ? 'is' : 'are'} still live`);
  return parts.length === 0 ? undefined : `Bullpen's own deploys since the last report: ${parts.join(', ')}.`;
}
