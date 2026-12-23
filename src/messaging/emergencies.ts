import { giveUpRef } from '../healing/healer.js';

export const DATA_DISK_FULL = giveUpRef('disk', 'data');
export const KEG_UNREACHABLE = giveUpRef('unreachable', 'Keg');
export const EMERGENCY_REFS: readonly string[] = [DATA_DISK_FULL, KEG_UNREACHABLE];

export function isEmergency(ref: string | undefined): boolean {
  return ref !== undefined && EMERGENCY_REFS.includes(ref);
}
