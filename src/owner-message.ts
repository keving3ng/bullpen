import type { DatabaseSync } from 'node:sqlite';
import type { OwnerMessageRecord, WorkbenchClient } from './clients/workbench.js';
import { NEXT_AGENT_NOTE } from './clients/comment-parts.js';
import { hasSecretShape } from './coordinator/live-check.js';
import { errorMessage } from './errors.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { fenceUntrusted } from './untrusted.js';
import { cutCredentialShapes } from './web/client-json.js';

const ACTOR = 'bullpen';
const NO_OWNER_MESSAGE = 'No owner message: this ticket was not filed from a message Kevin sent.';
const FORMS: Readonly<Record<OwnerMessageRecord['form'], string>> = {
  typed: 'typed',
  voice: 'transcript of a voice message',
  forwarded: "forwarded by Kevin, not Kevin's own words",
};

function nameOf(message: OwnerMessageRecord): string {
  return `Telegram message ${message.messageId}, sent ${message.sentAt ?? 'at an unrecorded time'}`;
}

function recordText(message: OwnerMessageRecord, redactor: Redactor): string {
  const name = `${nameOf(message)}, ${FORMS[message.form]}`;
  if (message.text === undefined) return `Owner message could not be read (${name}).`;
  if (message.text.trim() === '') return `Owner message had no words (${name}).`;
  const cut = cutCredentialShapes(redactor.redact(message.text));
  if (hasSecretShape(cut)) return `Owner message not copied, it matches a secret pattern (${name}).`;
  return `Owner message, word for word (${name}):\n${message.form === 'forwarded' ? fenceUntrusted('forwarded', cut) : cut}`;
}

export function recordingOwnerMessage(client: WorkbenchClient, db: DatabaseSync, redactor: Redactor, now: () => Date): WorkbenchClient {
  const logFailure = (ticket: string, error: unknown): void => {
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', ticket, payload: { stage: 'owner_message', message: errorMessage(error) } });
  };

  const noteFailure = async (ticket: string, message: OwnerMessageRecord): Promise<void> => {
    try {
      await client.comment(ticket, `Owner message could not be saved on this ticket (${nameOf(message)}).`, NEXT_AGENT_NOTE);
    } catch (error) {
      logFailure(ticket, error);
    }
  };

  const record = async (ticket: string, message: OwnerMessageRecord | undefined): Promise<void> => {
    if (db.prepare('SELECT 1 FROM ticket_owner_messages WHERE ticket = ?').get(ticket) !== undefined) return;
    try {
      if (message === undefined) await client.comment(ticket, NO_OWNER_MESSAGE);
      else await client.comment(ticket, recordText(message, redactor), NEXT_AGENT_NOTE);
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
