import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime, summarizePayload } from '../format.js';

export const CHAT_ACTORS = ['kevin', 'leon'] as const;
const MESSAGE_KIND = 'message';
const MAX_CHAT_MESSAGES = 200;
/** Within this many pixels of the bottom counts as "following" the chat, so a new message scrolls into view. */
const FOLLOW_THRESHOLD_PX = 40;
const ACTOR_LABELS = new Map<string, string>([
  ['kevin', 'Kevin'],
  ['leon', 'Leon'],
]);

/** True for Kevin's and Leon's `message` events, the ones the chat mirrors. */
export function isChatEvent(event: WebEvent): boolean {
  return event.kind === MESSAGE_KIND && ACTOR_LABELS.has(event.actor);
}

/** One chat bubble: who, when, and the message as text. */
export function renderChatMessage(event: WebEvent): HTMLElement {
  const label = ACTOR_LABELS.get(event.actor) ?? event.actor;
  const header = el('div', { className: 'chat-meta' }, [el('span', { className: 'chat-who', text: label }), el('time', { text: formatTime(event.ts) })]);
  const body = el('div', { className: 'chat-text', text: summarizePayloadForChat(event) });
  return el('li', { className: `chat-msg chat-msg--${event.actor}` }, [header, body]);
}

/** The full message text when there is one (not cut like the event list), else the payload's summary. */
function summarizePayloadForChat(event: WebEvent): string {
  const text = event.payload['text'];
  if (typeof text === 'string') return text;
  return summarizePayload(event.payload);
}

const SIGNED_OUT_TEXT = "The chat needs a sign-in. Send /web to Leon's bot and open the link it sends.";

/** The read-only chat mirror: oldest at the top, newest at the bottom. */
export class ChatPanel {
  private messages: WebEvent[] = [];
  private readonly list: HTMLElement;

  constructor(private readonly container: HTMLElement) {
    this.list = el('ol', { className: 'chat-list', attrs: { 'aria-live': 'polite' } });
    replaceContent(container, [this.list]);
  }

  /** Replaces the history (from /api/chat, oldest first). */
  setHistory(events: readonly WebEvent[]): void {
    this.messages = events.filter(isChatEvent).slice(-MAX_CHAT_MESSAGES);
    this.render(true);
  }

  /** No session: the chat stays behind Kevin's /web login link (BULLPEN-89), so say how to see it. */
  showSignedOut(): void {
    this.messages = [];
    replaceContent(this.list, [el('li', { className: 'empty', text: SIGNED_OUT_TEXT })]);
  }

  /** Appends a live event if it is a chat message not already shown. */
  addLive(event: WebEvent): void {
    if (!isChatEvent(event)) return;
    if (this.messages.some((message) => message.id === event.id)) return;
    const following = this.isFollowing();
    this.messages = [...this.messages, event].sort((a, b) => a.id - b.id).slice(-MAX_CHAT_MESSAGES);
    this.render(following);
  }

  private isFollowing(): boolean {
    const box = this.container;
    return box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_THRESHOLD_PX;
  }

  private render(scrollToBottom: boolean): void {
    if (this.messages.length === 0) {
      replaceContent(this.list, [el('li', { className: 'empty', text: 'No messages yet.' })]);
      return;
    }
    replaceContent(this.list, this.messages.map(renderChatMessage));
    if (scrollToBottom) this.container.scrollTop = this.container.scrollHeight;
  }
}
