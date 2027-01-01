import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from './clients/workbench.js';
import type { OwnerMessageRecord, WorkbenchClient } from './clients/workbench.js';
import { COMMENT_FIELD_CHARS, splitAtSpaces } from './clients/comment-parts.js';
import { hasSecretShape as hasPageSecretShape } from './coordinator/live-check.js';
import { errorMessage } from './errors.js';
import { hasSecretShape as hasCredentialShape } from './leftover/scan.js';
import { OWNER_RECORD_PREFIX } from './owner-record-prefix.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { inTransaction } from './store/transaction.js';
import { fenceUntrusted, neutraliseTag } from './untrusted.js';
import { cutCredentialShapes } from './web/client-json.js';
import type { OutboxAnswer, WorkbenchOutbox } from './workbench-outbox.js';

const ACTOR = 'bullpen';
const NO_OWNER_MESSAGE = `${OWNER_RECORD_PREFIX} none, this ticket was not filed from a message Kevin sent.`;
const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 404, 409, 410, 413, 422]);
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

export function unsentOwnerMessageTimes(db: DatabaseSync): string[] {
  return db.prepare('SELECT MIN(at) AS at FROM owner_message_parts GROUP BY ticket').all().map((row) => String(row['at']));
}

export interface OwnerMessageRecordsDeps {
  db: DatabaseSync;
  redactor: Redactor;
  outbox: WorkbenchOutbox;
  clientFor: (agent: string) => WorkbenchClient;
  now: () => Date;
}

export interface OwnerMessageRecords {
  recording(agent: string): WorkbenchClient;
}

interface WaitingPart {
  id: number;
  agent: string;
  text: string;
  tried: boolean;
}

function waitingParts(db: DatabaseSync, ticket: string): WaitingPart[] {
  return db.prepare('SELECT id, agent, text, tried FROM owner_message_parts WHERE ticket = ? ORDER BY id').all(ticket)
    .map((row) => ({ id: Number(row['id']), agent: String(row['agent']), text: String(row['text']), tried: Number(row['tried']) === 1 }));
}

interface WaitingRecord {
  ticket: string;
  agent: string;
  name: string | undefined;
}

function waitingRecords(db: DatabaseSync, limit: number): WaitingRecord[] {
  return db.prepare('SELECT ticket, agent, message FROM owner_message_parts GROUP BY ticket ORDER BY MIN(id) LIMIT ?').all(limit)
    .map((row) => ({ ticket: String(row['ticket']), agent: String(row['agent']), name: row['message'] === null ? undefined : String(row['message']) }));
}

function lostWith({ ticket, name }: WaitingRecord): string {
  return name === undefined ? `the note that ${ticket} was not filed from a message` : `the exact words of the message behind ${ticket}`;
}

function isRefused(error: unknown): boolean {
  return error instanceof WorkbenchError && REFUSED_STATUSES.has(error.status);
}

async function isOnTicket(client: WorkbenchClient, ticket: string, text: string): Promise<boolean> {
  const comments = await client.listComments(ticket, Number.MAX_SAFE_INTEGER);
  return comments.some(({ body }) => body.trim() === text.trim());
}

export function createOwnerMessageRecords(deps: OwnerMessageRecordsDeps): OwnerMessageRecords {
  const { db, redactor, clientFor } = deps;
  const sending = new Map<string, Promise<OutboxAnswer>>();

  const logFailure = (ticket: string | undefined, error: unknown): void => {
    appendEvent(db, redactor, { actor: ACTOR, kind: 'error', ...(ticket === undefined ? {} : { ticket }), payload: { stage: 'owner_message', message: errorMessage(error) } });
  };

  const noteLoss = async ({ ticket, agent, name }: WaitingRecord): Promise<void> => {
    if (name === undefined) return;
    try {
      await clientFor(agent).comment(ticket, `${OWNER_RECORD_PREFIX} could not be saved in full on this ticket (${name}).`);
    } catch (error) {
      logFailure(ticket, error);
    }
  };

  const store = ({ ticket, agent, name }: WaitingRecord, message: OwnerMessageRecord | undefined): void => {
    const texts = message === undefined ? [NO_OWNER_MESSAGE] : recordTexts(message, redactor);
    const at = deps.now().toISOString();
    inTransaction(db, () => {
      const { changes } = db.prepare('INSERT OR IGNORE INTO ticket_owner_messages (ticket, at) VALUES (?, ?)').run(ticket, at);
      if (changes === 0) return;
      const insert = db.prepare('INSERT INTO owner_message_parts (ticket, agent, message, text, at) VALUES (?, ?, ?, ?, ?)');
      for (const text of texts) insert.run(ticket, agent, name ?? null, text, at);
    });
  };

  const sendPart = async (ticket: string, { id, agent, text, tried }: WaitingPart): Promise<void> => {
    const client = clientFor(agent);
    db.prepare('UPDATE owner_message_parts SET tried = 1 WHERE id = ?').run(id);
    if (!tried || !(await isOnTicket(client, ticket, text))) await client.comment(ticket, text);
    db.prepare('DELETE FROM owner_message_parts WHERE id = ?').run(id);
  };

  const sendParts = async (ticket: string): Promise<OutboxAnswer> => {
    try {
      for (const part of waitingParts(db, ticket)) await sendPart(ticket, part);
      return 'settled';
    } catch (error) {
      logFailure(ticket, error);
      return isRefused(error) ? 'kept' : 'unanswered';
    }
  };

  const send = (ticket: string): Promise<OutboxAnswer> => {
    const running = sending.get(ticket);
    if (running !== undefined) return running;
    const started = sendParts(ticket).finally(() => { sending.delete(ticket); });
    sending.set(ticket, started);
    return started;
  };

  const giveUp = (waiting: WaitingRecord): void => {
    db.prepare('DELETE FROM owner_message_parts WHERE ticket = ?').run(waiting.ticket);
    void noteLoss(waiting);
  };

  deps.outbox.add({
    pending: (limit) => waitingRecords(db, limit).map((waiting) => ({
      key: `owner_message:${waiting.ticket}`,
      lost: lostWith(waiting),
      send: () => send(waiting.ticket),
      giveUp: () => giveUp(waiting),
    })),
    tell: (message) => logFailure(undefined, message),
  });

  const record = async (ticket: string, agent: string, message: OwnerMessageRecord | undefined): Promise<void> => {
    const waiting = { ticket, agent, name: message === undefined ? undefined : nameOf(message) };
    try {
      store(waiting, message);
    } catch (error) {
      logFailure(ticket, error);
      await noteLoss(waiting);
      return;
    }
    await send(ticket);
  };

  return {
    recording(agent) {
      const client = clientFor(agent);
      return {
        ...client,
        async createTicket(input) {
          const ticket = await client.createTicket(input);
          await record(ticket.id, agent, input.ownerMessage);
          return ticket;
        },
      };
    },
  };
}
