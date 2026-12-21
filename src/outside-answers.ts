/**
 * BULLPEN-198: the answers to a question about tickets from outside ("Work it?" asked which of two things?). Kevin
 * read "Work them" as "queue them" while Leon read it as "start them now". The options now say which:
 * - "Add to the queue": approved; the heartbeat starts them in its normal cycle. Nobody dispatches them by hand.
 * - "Start now": approved and started right away, within every usual limit.
 * - "Not now": nothing changes.
 * Tess's provenance question (src/triage/provenance.ts) and Leon's ask_kevin about Ready tickets from outside use the
 * same labels; a tap on one is read in code (src/triage/tap.ts, src/leon/tools-runs.ts), never guessed from wording.
 */
export const ADD_TO_QUEUE_OPTION = 'Add to the queue';
export const START_NOW_OPTION = 'Start now';
export const NOT_NOW_OPTION = 'Not now';
export const OUTSIDE_START_OPTIONS: readonly string[] = [ADD_TO_QUEUE_OPTION, START_NOW_OPTION, NOT_NOW_OPTION];

/** The code-written line that tells Leon what Kevin's tap on one of these options lets him do; undefined for any other option. */
export function outsideAnswerNote(option: string): string | undefined {
  if (option === ADD_TO_QUEUE_OPTION) {
    return `Bullpen: Kevin chose "${ADD_TO_QUEUE_OPTION}": record it with add_to_queue for the tickets the question named, so the heartbeat starts them in its normal cycle. Do not dispatch them by hand.`;
  }
  if (option === START_NOW_OPTION) {
    return `Bullpen: Kevin chose "${START_NOW_OPTION}": approve the tickets the question named with add_to_queue, then dispatch them now (every usual limit still applies).`;
  }
  if (option === NOT_NOW_OPTION) return `Bullpen: Kevin chose "${NOT_NOW_OPTION}": leave those tickets as they are (no add_to_queue, no dispatch).`;
  return undefined;
}

/** BULLPEN-198: the code-written turn Leon gets when Kevin taps "Start now" on Tess's question about a ticket from outside. */
export function startNowTurnText(ticketId: string): string {
  return `Kevin tapped "${START_NOW_OPTION}" on Tess's question about ${ticketId}, a ticket from outside. Bullpen moved it to Ready with his approval. `
    + 'Dispatch it now (every usual limit still applies); if dispatch refuses, tell him why in one plain line.';
}

/** Why a tool may not act on Kevin's tapped option, or undefined. `dispatch` needs "Start now"; `add_to_queue` refuses "Not now". */
export function outsideAnswerRefusal(tool: 'dispatch' | 'add_to_queue', tappedOption: string | undefined): string | undefined {
  if (tappedOption === NOT_NOW_OPTION) return `Kevin tapped "${NOT_NOW_OPTION}": leave those tickets as they are`;
  if (tool === 'dispatch' && tappedOption === ADD_TO_QUEUE_OPTION) {
    return `Kevin tapped "${ADD_TO_QUEUE_OPTION}", not "${START_NOW_OPTION}": use add_to_queue so the heartbeat starts them in its normal cycle; never dispatch them by hand`;
  }
  return undefined;
}
