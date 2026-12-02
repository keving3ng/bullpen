import type { DatabaseSync } from 'node:sqlite';

/** The SDK session a conversation resumes, if one has been stored. */
export function getConversationSession(db: DatabaseSync, conversationId: string): string | undefined {
  const row = db.prepare('SELECT sdk_session_id FROM conversations WHERE id = ?').get(conversationId);
  const sessionId = row?.['sdk_session_id'];
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined;
}

export function saveConversationSession(db: DatabaseSync, conversationId: string, sessionId: string): void {
  db.prepare(
    'INSERT INTO conversations (id, sdk_session_id, updated_at) VALUES (?, ?, ?) '
      + 'ON CONFLICT(id) DO UPDATE SET sdk_session_id = excluded.sdk_session_id, updated_at = excluded.updated_at',
  ).run(conversationId, sessionId, new Date().toISOString());
}

/** Forgets the stored session so the next turn starts fresh. */
export function clearConversationSession(db: DatabaseSync, conversationId: string): void {
  db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId);
}
