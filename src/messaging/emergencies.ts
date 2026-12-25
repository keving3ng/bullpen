import { giveUpRef } from '../healing/healer.js';

export const DATA_DISK_FULL = giveUpRef('disk', 'data');
export const KEG_UNREACHABLE = giveUpRef('unreachable', 'Keg');
export const MEMORY_HIGH = giveUpRef('memory', 'container');
export const WORKBENCH_UNREACHABLE = giveUpRef('unreachable', 'Workbench');
export const GITHUB_UNREACHABLE = giveUpRef('unreachable', 'GitHub');
export const EMERGENCY_REFS: readonly string[] = [DATA_DISK_FULL, KEG_UNREACHABLE, MEMORY_HIGH, WORKBENCH_UNREACHABLE, GITHUB_UNREACHABLE];

const RECOVERED_PREFIX = 'healing:recovered:';

function isEmergencyGiveUp(ref: string): boolean {
  return EMERGENCY_REFS.some((base) => ref === base || ref.startsWith(`${base}:`));
}

export function isEmergency(ref: string | undefined): boolean {
  return ref !== undefined && (isEmergencyGiveUp(ref) || ref.startsWith(RECOVERED_PREFIX));
}
