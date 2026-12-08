import type { StoredEvent } from '../store/events.js';

/**
 * BULLPEN-89 (Kevin's directive #23): the page is open on the home network and Tailscale, but Kevin's chat with
 * Leon stays behind a login. Chat is every `message` event (Kevin's, Leon's and system turns), every question
 * Leon asks Kevin (`ask`), and everything recorded as Kevin's own action (his answers, taps and decisions carry
 * his words). Without a session these are left out of /api/events and the stream, and /api/chat is refused.
 */
const CHAT_KINDS: ReadonlySet<string> = new Set(['message', 'ask']);
const KEVIN_ACTOR = 'kevin';

export function isChatEvent(event: Pick<StoredEvent, 'actor' | 'kind'>): boolean {
  return CHAT_KINDS.has(event.kind) || event.actor === KEVIN_ACTOR;
}
