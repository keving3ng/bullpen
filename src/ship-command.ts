export const SHIP_COMMAND = '/ship';
export const SHIP_COMMAND_WORD = 'ship';
export const SHIP_SYNTAX_REPLY = 'Use exactly /ship to release Bullpen now.';
export const SHIP_UNAVAILABLE_REPLY = "Bullpen's release job is not set up here, so nothing was started.";

export function isShipCommand(text: string): boolean {
  return text === SHIP_COMMAND;
}
