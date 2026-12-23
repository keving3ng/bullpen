/** Bots Leon proposed, waiting for botkit to collect them. Kevin approves or ignores each one in botkit. */
import type { DatabaseSync } from 'node:sqlite';

export interface BotProposal {
  id: string;
  specYaml: string;
  persona: string;
}

export function queueBotProposal(db: DatabaseSync, specYaml: string, persona: string, now: Date): void {
  db.prepare('INSERT INTO bot_proposals (spec_yaml, persona, created_at) VALUES (?, ?, ?)').run(specYaml, persona, now.toISOString());
}

/** Proposals botkit has not confirmed receiving, oldest first. */
export function listUnackedBotProposals(db: DatabaseSync, limit: number): BotProposal[] {
  return db.prepare('SELECT id, spec_yaml, persona FROM bot_proposals WHERE acked_at IS NULL ORDER BY id LIMIT ?')
    .all(limit)
    .map((row) => ({ id: String(row['id']), specYaml: String(row['spec_yaml']), persona: String(row['persona']) }));
}

export function ackBotProposals(db: DatabaseSync, ids: readonly string[], now: Date): void {
  const ack = db.prepare('UPDATE bot_proposals SET acked_at = ? WHERE id = ? AND acked_at IS NULL');
  for (const id of ids) ack.run(now.toISOString(), Number(id));
}
