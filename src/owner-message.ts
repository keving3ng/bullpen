import type { DatabaseSync } from 'node:sqlite';
import type { OwnerMessageRecord, WorkbenchClient } from './clients/workbench.js';
import { COMMENT_FIELD_CHARS, splitAtSpaces } from './clients/comment-parts.js';
import { hasSecretShape as hasPageSecretShape } from './coordinator/live-check.js';
import { errorMessage } from './errors.js';
import { hasSecretShape as hasCredentialShape } from './leftover/scan.js';
import { OWNER_RECORD_PREFIX } from './owner-record-prefix.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { fenceUntrusted, neutraliseTag } from './untrusted.js';
import { cutCredentialShapes } from './web/client-json.js';

const ACTOR = 'bullpen';
const NO_OWNER_MESSAGE = `${OWNER_RECORD_PREFIX} none, this ticket was not filed from a message Kevin sent.`;
const PART_LABEL_ROOM = ', part 9999 of 9999';
const FORMS: Readonly<Record<OwnerMessageRecord['form'], string>> = {
  typed: 'typed',
  voice: 'transcript of a voice message',
  forwarded: "forwarded by Kevin, not Kevin's own words",
};

function nameOf(message: OwnerMessageRecord): string {
  return `Telegram message ${message.messageId}, sent ${message.sentAt ?? 'at an unrecorded time'}`;
}

function secretShaped(text: string): boolean {
  return hasPageSecretShape(text) || hasCredentialShape(text);
}

function wordsRecord(name: string, message: OwnerMessageRecord, words: string): string[] {
  const forwarded = message.form === 'forwarded';
  const safe = forwarded ? neutraliseTag(words, 'untrusted') : words;
  const header = (part: string): string => `${OWNER_RECORD_PREFIX} word for word (${name})${part}:\n`;
  const size = COMMENT_FIELD_CHARS - header(PART_LABEL_ROOM).length - (forwarded ? fenceUntrusted('forwarded', '').length : 0);
  const chunks = splitAtSpaces(safe, size);
  return chunks.map((chunk, index) => {
    const part = chunks.length === 1 ? '' : `, part ${index + 1} of ${chunks.length}`;
    return `${header(part)}${forwarded ? fenceUntrusted('forwarded', chunk) : chunk}`;
  });
}

function recordTexts(message: OwnerMessageRecord, redactor: Redactor): string[] {
  const name = `${nameOf(message)}, ${FORMS[message.form]}`;
  if (message.text === undefined) return [`${OWNER_RECORD_PREFIX} could not be read (${name}).`];
  if (message.text.trim() === '') return [`${OWNER_RECORD_PREFIX} no words (${name}).`];
  const cut = cutCredentialShapes(redactor.redact(message.text));
  if (secretShaped(cut)) return [`${OWNER_RECORD_PREFIX} not copied, it matches a secret pattern (${name}).`];
  return wordsRecord(name, message, cut.replaceAll('\0', '').trim());
}

export function recordingOwnerMessage(client: WorkbenchClient, db: DatabaseSync, redactor: Redactor, now: () => Date): WorkbenchClient {
  const logFailure = (ticket: string, error: unknown): void => {
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', ticket, payload: { stage: 'owner_message', message: errorMessage(error) } });
  };

  const noteFailure = async (ticket: string, message: OwnerMessageRecord): Promise<void> => {
    try {
      await client.comment(ticket, `${OWNER_RECORD_PREFIX} could not be saved on this ticket (${nameOf(message)}).`);
    } catch (error) {
      logFailure(ticket, error);
    }
  };

  const record = async (ticket: string, message: OwnerMessageRecord | undefined): Promise<void> => {
    if (db.prepare('SELECT 1 FROM ticket_owner_messages WHERE ticket = ?').get(ticket) !== undefined) return;
    try {
      const texts = message === undefined ? [NO_OWNER_MESSAGE] : recordTexts(message, redactor);
      for (const text of texts) await client.comment(ticket, text);
      db.prepare('INSERT OR IGNORE INTO ticket_owner_messages (ticket, at) VALUES (?, ?)').run(ticket, now().toISOString());
    } catch (error) {
      logFailure(ticket, error);
      if (message !== undefined) await noteFailure(ticket, message);
    }
  };

  return {
    ...client,
    async createTicket(input) {
      const ticket = await client.createTicket(input);
      await record(ticket.id, input.ownerMessage);
      return ticket;
    },
  };
}
