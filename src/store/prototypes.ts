import type { DatabaseSync } from 'node:sqlite';

export type PrototypeState = 'active' | 'dropped' | 'released';
/** `connected`: botkit has a bot Kevin started, so updates go there instead of Leon's chat. */
export type PrototypeBotStatus = 'none' | 'connected' | 'released';

export interface Prototype {
  name: string;
  workbenchProject: string;
  state: PrototypeState;
  botStatus: PrototypeBotStatus;
  /** BULLPEN-83: the full hash of the brief in Keg's last active record (NULL on rows from before it was kept). */
  briefHash: string | undefined;
}

/** BULLPEN-179: a button botkit shows under a message; a tap comes back to Bullpen as a reply whose text is `reply`. */
export interface PrototypeButton {
  label: string;
  reply: string;
}

export interface PrototypeMessage {
  id: string;
  text: string;
  buttons?: PrototypeButton[];
}

function toPrototype(row: Record<string, unknown>): Prototype {
  return {
    name: String(row['name']),
    workbenchProject: String(row['workbench_project']),
    state: String(row['state']) as PrototypeState,
    botStatus: String(row['bot_status']) as PrototypeBotStatus,
    briefHash: typeof row['brief_hash'] === 'string' ? row['brief_hash'] : undefined,
  };
}

/** Adds the prototype, or updates its project, state and brief hash; its bot status is left alone. */
export function savePrototype(db: DatabaseSync, prototype: Omit<Prototype, 'botStatus' | 'briefHash'> & { briefHash?: string }, now: Date): void {
  db.prepare(`INSERT INTO prototypes (name, workbench_project, state, created_at, brief_hash) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET workbench_project = excluded.workbench_project, state = excluded.state,
      brief_hash = excluded.brief_hash`)
    .run(prototype.name, prototype.workbenchProject, prototype.state, now.toISOString(), prototype.briefHash ?? null);
}

export function findPrototype(db: DatabaseSync, name: string): Prototype | undefined {
  const row = db.prepare('SELECT * FROM prototypes WHERE name = ?').get(name);
  return row === undefined ? undefined : toPrototype(row);
}

export function listPrototypes(db: DatabaseSync): Prototype[] {
  return db.prepare('SELECT * FROM prototypes ORDER BY name').all().map(toPrototype);
}

export function setPrototypeState(db: DatabaseSync, name: string, state: PrototypeState): void {
  db.prepare('UPDATE prototypes SET state = ? WHERE name = ?').run(state, name);
}

export function setPrototypeBotStatus(db: DatabaseSync, name: string, status: PrototypeBotStatus): void {
  db.prepare('UPDATE prototypes SET bot_status = ? WHERE name = ?').run(status, name);
}

export function queuePrototypeMessage(db: DatabaseSync, name: string, text: string, now: Date, buttons?: readonly PrototypeButton[]): void {
  db.prepare('INSERT INTO prototype_messages (name, text, created_at, buttons) VALUES (?, ?, ?, ?)')
    .run(name, text, now.toISOString(), buttons === undefined ? null : JSON.stringify(buttons));
}

function toMessage(row: Record<string, unknown>): PrototypeMessage {
  return {
    id: String(row['id']),
    text: String(row['text']),
    ...(typeof row['buttons'] === 'string' ? { buttons: JSON.parse(row['buttons']) as PrototypeButton[] } : {}),
  };
}

/** Messages botkit has not confirmed delivering, oldest first. */
export function listUnackedMessages(db: DatabaseSync, name: string, limit: number): PrototypeMessage[] {
  return db.prepare('SELECT id, text, buttons FROM prototype_messages WHERE name = ? AND acked_at IS NULL ORDER BY id LIMIT ?')
    .all(name, limit)
    .map(toMessage);
}

export function newestPrototypeMessage(db: DatabaseSync, name: string): PrototypeMessage | undefined {
  const row = db.prepare('SELECT id, text, buttons FROM prototype_messages WHERE name = ? ORDER BY id DESC LIMIT 1').get(name);
  return row === undefined ? undefined : toMessage(row);
}

export function ackPrototypeMessages(db: DatabaseSync, ids: readonly string[], now: Date): void {
  const ack = db.prepare('UPDATE prototype_messages SET acked_at = ? WHERE id = ? AND acked_at IS NULL');
  for (const id of ids) ack.run(now.toISOString(), Number(id));
}

export function isReplyHandled(db: DatabaseSync, id: string): boolean {
  return db.prepare('SELECT 1 FROM prototype_replies WHERE id = ?').get(id) !== undefined;
}

export function recordReplyHandled(db: DatabaseSync, id: string, name: string, now: Date): void {
  db.prepare('INSERT OR IGNORE INTO prototype_replies (id, name, at) VALUES (?, ?, ?)').run(id, name, now.toISOString());
}

export function recordPrototypeChange(db: DatabaseSync, ticket: string, name: string, now: Date): void {
  db.prepare('INSERT OR IGNORE INTO prototype_changes (ticket, name, at) VALUES (?, ?, ?)').run(ticket, name, now.toISOString());
}

export function isPrototypeChange(db: DatabaseSync, ticket: string): boolean {
  return db.prepare('SELECT 1 FROM prototype_changes WHERE ticket = ?').get(ticket) !== undefined;
}

export type PrototypeStep = 'plan' | 'build' | 'smoke';

export interface PrototypeTicket {
  name: string;
  step: PrototypeStep;
  /** The fingerprint of the text Bullpen filed from the approved brief. */
  fingerprint: string;
  /** BULLPEN-83: the full hash of the brief it was filed from (undefined on rows from before it was kept). */
  briefHash: string | undefined;
}

export function recordPrototypeTicket(db: DatabaseSync, ticket: string, filed: PrototypeTicket): void {
  db.prepare('INSERT OR REPLACE INTO prototype_tickets (ticket, name, step, fingerprint, brief_hash) VALUES (?, ?, ?, ?, ?)')
    .run(ticket, filed.name, filed.step, filed.fingerprint, filed.briefHash ?? null);
}

export function findPrototypeTicket(db: DatabaseSync, ticket: string): PrototypeTicket | undefined {
  const row = db.prepare('SELECT name, step, fingerprint, brief_hash FROM prototype_tickets WHERE ticket = ?').get(ticket);
  if (row === undefined) return undefined;
  return {
    name: String(row['name']),
    step: String(row['step']) as PrototypeStep,
    fingerprint: String(row['fingerprint']),
    briefHash: typeof row['brief_hash'] === 'string' ? row['brief_hash'] : undefined,
  };
}

/** The tickets Bullpen filed for the prototype from the brief with this hash. */
export function listPrototypeTickets(db: DatabaseSync, name: string, briefHash: string): { ticket: string; step: PrototypeStep }[] {
  return db.prepare('SELECT ticket, step FROM prototype_tickets WHERE name = ? AND brief_hash = ?').all(name, briefHash)
    .map((row) => ({ ticket: String(row['ticket']), step: String(row['step']) as PrototypeStep }));
}

/**
 * BULLPEN-83: a row from before brief hashes were kept takes the hash of the brief whose text it was filed from: only
 * a row whose step and fingerprint are in `filed` (the fingerprints of the text that brief gives) is adopted.
 */
export function adoptLegacyPrototypeTickets(db: DatabaseSync, name: string, briefHash: string, filed: ReadonlyMap<PrototypeStep, string>): void {
  const rows = db.prepare('SELECT ticket, step, fingerprint FROM prototype_tickets WHERE name = ? AND brief_hash IS NULL').all(name);
  const adopt = db.prepare('UPDATE prototype_tickets SET brief_hash = ? WHERE ticket = ? AND brief_hash IS NULL');
  for (const row of rows) {
    if (filed.get(String(row['step']) as PrototypeStep) === String(row['fingerprint'])) adopt.run(briefHash, String(row['ticket']));
  }
}

/** BULLPEN-83: the tickets Bullpen filed for the prototype from any other brief (or before the hash was kept). */
export function listOtherBriefTickets(db: DatabaseSync, name: string, briefHash: string): string[] {
  return db.prepare('SELECT ticket FROM prototype_tickets WHERE name = ? AND (brief_hash IS NULL OR brief_hash != ?)')
    .all(name, briefHash).map((row) => String(row['ticket']));
}

export function listPrototypeChanges(db: DatabaseSync, name: string): string[] {
  return db.prepare('SELECT ticket FROM prototype_changes WHERE name = ?').all(name).map((row) => String(row['ticket']));
}

export function wasTold(db: DatabaseSync, key: string): boolean {
  return db.prepare('SELECT 1 FROM prototype_told WHERE key = ?').get(key) !== undefined;
}

export function recordTold(db: DatabaseSync, key: string, now: Date): void {
  db.prepare('INSERT OR IGNORE INTO prototype_told (key, at) VALUES (?, ?)').run(key, now.toISOString());
}

/** BULLPEN-197: a ticket Workbench reported done or cancelled, and when the sync should read it again. */
export interface FinishedPrototypeTicket {
  status: string;
  nextCheckAt: Date;
}

/** BULLPEN-197: the final status Workbench reported for the ticket; undefined while it is open. */
export function findFinishedPrototypeTicket(db: DatabaseSync, ticket: string): FinishedPrototypeTicket | undefined {
  const row = db.prepare('SELECT status, next_check_at FROM prototype_finished_tickets WHERE ticket = ?').get(ticket);
  if (row === undefined) return undefined;
  return { status: String(row['status']), nextCheckAt: new Date(String(row['next_check_at'])) };
}

/** Records (or refreshes) the ticket's final status and the time of its next check. */
export function recordFinishedPrototypeTicket(db: DatabaseSync, ticket: string, finished: FinishedPrototypeTicket, now: Date): void {
  db.prepare(`INSERT INTO prototype_finished_tickets (ticket, status, at, next_check_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(ticket) DO UPDATE SET status = excluded.status, at = excluded.at, next_check_at = excluded.next_check_at`)
    .run(ticket, finished.status, now.toISOString(), finished.nextCheckAt.toISOString());
}

/** A reopened ticket is open again: the sync follows it on every pass. */
export function forgetFinishedPrototypeTicket(db: DatabaseSync, ticket: string): void {
  db.prepare('DELETE FROM prototype_finished_tickets WHERE ticket = ?').run(ticket);
}
