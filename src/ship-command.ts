export type ShipRequest = { kind: 'after_runs' } | { kind: 'urgent' } | { kind: 'confirm'; runs: string[] };

export const SHIP_CONFIRM_COMMAND = '/ship confirm';
const CONFIRM_PATTERN = /^\/ship confirm((?: run-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})+)$/;
export const SHIP_COMMAND_WORD = 'ship';
export const SHIP_SYNTAX_REPLY = 'Type exactly /ship to release Bullpen once the active runs end, or /ship now to see which runs can be stopped to release at once. Confirm those with a /ship confirm line it gives you.';
export const SHIP_UNAVAILABLE_REPLY = "Bullpen's release job is not set up here, so nothing was started.";

export function shipRequestOf(text: string): ShipRequest | undefined {
  if (text === '/ship') return { kind: 'after_runs' };
  if (text === '/ship now') return { kind: 'urgent' };
  const runs = CONFIRM_PATTERN.exec(text)?.[1];
  return runs === undefined ? undefined : { kind: 'confirm', runs: runs.trim().split(' ') };
}
