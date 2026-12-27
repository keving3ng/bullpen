import type { DatabaseSync } from 'node:sqlite';
import type { Notice } from './notifier.js';
import type { Redactor } from '../store/redact.js';
import type { OwnerMessage, OwnerPhoto, OwnerVoice, TelegramOptions } from '../telegram.js';

export interface InboundLedgerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
}

export interface InboundLedger {
  admit(message: OwnerMessage): boolean;
  settle(message: OwnerMessage): void;
  reportInterrupted(notify: (notice: Notice) => Promise<unknown>): Promise<void>;
}

const PRIVATE_CHAT = 'private';
const KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const QUOTE_LENGTH = 120;

function chatOf(message: OwnerMessage): string {
  return message.group === undefined ? PRIVATE_CHAT : String(message.group.chatId);
}

function quoted(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= QUOTE_LENGTH ? `"${oneLine}"` : `"${oneLine.slice(0, QUOTE_LENGTH)}…"`;
}

function interruptedText(texts: readonly string[]): string {
  const lines = texts.map((text) => `- ${quoted(text)}`);
  return ['I restarted before I finished answering:', ...lines, 'Send it again if you still need it.'].join('\n');
}

export function createInboundLedger(deps: InboundLedgerDeps): InboundLedger {
  function forgetOld(): void {
    const cutoff = new Date(deps.now().getTime() - KEEP_MS).toISOString();
    deps.db.prepare('DELETE FROM inbound_messages WHERE received_at < ?').run(cutoff);
  }

  return {
    admit(message) {
      forgetOld();
      const inserted = deps.db
        .prepare('INSERT OR IGNORE INTO inbound_messages (chat, message_id, text, received_at) VALUES (?, ?, ?, ?)')
        .run(chatOf(message), message.messageId, deps.redactor.redact(message.text), deps.now().toISOString());
      return Number(inserted.changes) > 0;
    },
    settle(message) {
      deps.db.prepare('UPDATE inbound_messages SET settled = 1 WHERE chat = ? AND message_id = ?').run(chatOf(message), message.messageId);
    },
    async reportInterrupted(notify) {
      const rows = deps.db.prepare('SELECT chat, message_id, text FROM inbound_messages WHERE settled = 0 ORDER BY received_at, message_id').all();
      if (rows.length === 0) return;
      await notify({ kind: 'command_reply', text: interruptedText(rows.map((row) => String(row['text']))) });
      const markTold = deps.db.prepare('UPDATE inbound_messages SET settled = 1 WHERE chat = ? AND message_id = ?');
      for (const row of rows) markTold.run(String(row['chat']), Number(row['message_id']));
    },
  };
}

const VOICE_ENTRY_TEXT = '(a voice message)';

function photoEntryText(photo: OwnerPhoto): string {
  if (photo.forwarded === true) return '(a forwarded picture)';
  return `(a picture) ${photo.caption}`.trim();
}

export interface InboundQueue {
  message: (message: OwnerMessage, settle: () => void) => void;
  voice: (voice: OwnerVoice, settle: () => void) => void;
  photo: (photo: OwnerPhoto, settle: () => void) => void;
}

export function answerEachOnce(ledger: InboundLedger, queue: InboundQueue): Pick<TelegramOptions, 'onMessage' | 'onVoice' | 'onPhoto'> {
  return {
    onMessage: async (message) => {
      if (!ledger.admit(message)) return;
      queue.message(message, () => ledger.settle(message));
    },
    onVoice: async (voice) => {
      const entry: OwnerMessage = { text: VOICE_ENTRY_TEXT, messageId: voice.messageId };
      if (!ledger.admit(entry)) return;
      queue.voice(voice, () => ledger.settle(entry));
    },
    onPhoto: async (photo) => {
      const entry: OwnerMessage = { text: photoEntryText(photo), messageId: photo.messageId };
      if (!ledger.admit(entry)) return;
      queue.photo(photo, () => ledger.settle(entry));
    },
  };
}
