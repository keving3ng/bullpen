import { giveUpRef } from '../healing/healer.js';

export const DATA_DISK_FULL = giveUpRef('disk', 'data');
export const KEG_UNREACHABLE = giveUpRef('unreachable', 'Keg');
/** BULLPEN (Kevin, 24 Dec 2026): every give-up that holds all dispatch until it recovers, so it rings once. */
export const MEMORY_HIGH = giveUpRef('memory', 'container');
export const WORKBENCH_UNREACHABLE = giveUpRef('unreachable', 'Workbench');
export const GITHUB_UNREACHABLE = giveUpRef('unreachable', 'GitHub');
export const EMERGENCY_REFS: readonly string[] = [DATA_DISK_FULL, KEG_UNREACHABLE, MEMORY_HIGH, WORKBENCH_UNREACHABLE, GITHUB_UNREACHABLE];

/** BULLPEN (Kevin, 24 Dec 2026): a recovery notice rings as it did in c9cca0f, so he hears that a stop is over. */
const RECOVERED_PREFIX = 'healing:recovered:';

/** BULLPEN-420: a give-up ref ends in its outage's start (`<emergency ref>:<startedAt>`); a bare one is an older row. */
function isEmergencyGiveUp(ref: string): boolean {
  return EMERGENCY_REFS.some((base) => ref === base || ref.startsWith(`${base}:`));
}

export function isEmergency(ref: string | undefined): boolean {
  return ref !== undefined && (isEmergencyGiveUp(ref) || ref.startsWith(RECOVERED_PREFIX));
}
