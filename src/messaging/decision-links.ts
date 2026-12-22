import type { DatabaseSync } from 'node:sqlite';
import { askNoticeRef } from '../leon/ticket-decisions.js';
import { groupChatId } from './topics.js';

export interface SentDecision {
  ticket: string;
  link: string | undefined;
}

const SUPERGROUP_PREFIX = '-100';

function groupMessageLink(chatId: number, messageId: number): string | undefined {
  const id = String(chatId);
  if (!id.startsWith(SUPERGROUP_PREFIX)) return undefined;
  return `https://t.me/c/${id.slice(SUPERGROUP_PREFIX.length)}/${messageId}`;
}

export function sentDecision(db: DatabaseSync, eventId: number, ticket: string): SentDecision | undefined {
  const row = db.prepare('SELECT message_id, topic FROM notices WHERE ref = ? AND (sent = 1 OR pending_send IS NOT NULL) ORDER BY id DESC LIMIT 1').get(askNoticeRef(eventId));
  if (row === undefined) return undefined;
  const chatId = groupChatId(db);
  const inGroup = row['topic'] !== null && row['message_id'] !== null && chatId !== undefined;
  return { ticket, link: inGroup ? groupMessageLink(chatId, Number(row['message_id'])) : undefined };
}
