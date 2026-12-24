export type ShipRequest = 'after_runs' | 'urgent';

const SHIP_REQUESTS: ReadonlyMap<string, ShipRequest> = new Map([['/ship', 'after_runs'], ['/ship now', 'urgent']]);
export const SHIP_COMMAND_WORD = 'ship';
export const SHIP_SYNTAX_REPLY = 'Type exactly /ship to release Bullpen once the active runs end, or /ship now to stop them and release at once.';
export const SHIP_UNAVAILABLE_REPLY = "Bullpen's release job is not set up here, so nothing was started.";

export function shipRequestOf(text: string): ShipRequest | undefined {
  return SHIP_REQUESTS.get(text);
}
