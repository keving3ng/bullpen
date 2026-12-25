import { el, replaceContent } from '../escape.js';
import type { WebEvent } from '../events.js';
import { formatTime, summarizePayload } from '../format.js';

const MESSAGE_KIND = 'message';
const MAX_CHAT_MESSAGES = 200;
const FOLLOW_THRESHOLD_PX = 40;
const ACTOR_LABELS = new Map<string, string>([
  ['kevin', 'Kevin'],
  ['leon', 'Leon'],
]);

export function isChatEvent(event: WebEvent): boolean {
  return event.kind === MESSAGE_KIND && ACTOR_LABELS.has(event.actor);
}

export function renderChatMessage(event: WebEvent): HTMLElement {
  const label = ACTOR_LABELS.get(event.actor) ?? event.actor;
  const header = el('div', { className: 'chat-meta' }, [el('span', { className: 'chat-who', text: label }), el('time', { text: formatTime(event.ts) })]);
  const body = el('div', { className: 'chat-text', text: summarizePayloadForChat(event) });
  return el('li', { className: `chat-msg chat-msg--${event.actor}` }, [header, body]);
}

function summarizePayloadForChat(event: WebEvent): string {
  const text = event.payload['text'];
  if (typeof text === 'string') return text;
  return summarizePayload(event.payload);
}

const SIGNED_OUT_TEXT = "The chat needs a sign-in. Send /web to Leon's bot and open the link it sends.";

export class ChatPanel {
  private messages: WebEvent[] = [];
  private readonly list: HTMLElement;

  constructor(private readonly container: HTMLElement) {
    this.list = el('ol', { className: 'chat-list', attrs: { 'aria-live': 'polite' } });
    replaceContent(container, [this.list]);
  }

  setHistory(events: readonly WebEvent[]): void {
    this.messages = events.filter(isChatEvent).slice(-MAX_CHAT_MESSAGES);
    this.render(true);
  }

  showSignedOut(): void {
    this.messages = [];
    replaceContent(this.list, [el('li', { className: 'empty', text: SIGNED_OUT_TEXT })]);
  }

  addLive(event: WebEvent): void {
    if (!isChatEvent(event)) return;
    if (this.messages.some((message) => message.id === event.id)) return;
    const following = this.isFollowing();
    this.messages = [...this.messages, event].sort((a, b) => a.id - b.id).slice(-MAX_CHAT_MESSAGES);
    this.render(following);
  }

  scrollToLatest(): void {
    this.container.scrollTop = this.container.scrollHeight;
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
    if (scrollToBottom) this.scrollToLatest();
  }
}
