import { giveUpRef } from '../healing/healer.js';

export const DATA_DISK_FULL = giveUpRef('disk', 'data');
export const KEG_UNREACHABLE = giveUpRef('unreachable', 'Keg');
/** BULLPEN (Kevin, 24 Dec 2026): every give-up that holds all dispatch until it recovers, so it rings once. */
export const MEMORY_HIGH = giveUpRef('memory', 'container');
export const WORKBENCH_UNREACHABLE = giveUpRef('unreachable', 'Workbench');
export const GITHUB_UNREACHABLE = giveUpRef('unreachable', 'GitHub');
export const EMERGENCY_REFS: readonly string[] = [DATA_DISK_FULL, KEG_UNREACHABLE, MEMORY_HIGH, WORKBENCH_UNREACHABLE, GITHUB_UNREACHABLE];

export function isEmergency(ref: string | undefined): boolean {
  return ref !== undefined && EMERGENCY_REFS.includes(ref);
}
