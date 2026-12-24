import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';

/**
 * BULLPEN-54: the highest Workbench version each ticket had right after one of Bullpen's own writes (claims, PATCHes,
 * releases, comments, by any agent: coordinators, Leon, Tess, the brief). A ticket whose version is past this one was
 * changed by someone else since, which resets the autonomous dispatch cap (dispatch-authority.ts).
 */
export function noteOwnVersion(db: DatabaseSync, ticket: string, version: number, now: Date): void {
  db.prepare(`INSERT INTO ticket_own_versions (ticket, version, at) VALUES (?, ?, ?)
    ON CONFLICT(ticket) DO UPDATE SET version = MAX(version, excluded.version), at = excluded.at`)
    .run(ticket.toUpperCase(), version, now.toISOString());
}

/** The highest version Bullpen left the ticket at; undefined when Bullpen never wrote it (or before BULLPEN-54). */
export function ownVersion(db: DatabaseSync, ticket: string): number | undefined {
  const row = db.prepare('SELECT version FROM ticket_own_versions WHERE ticket = ?').get(ticket.toUpperCase());
  return row === undefined ? undefined : Number(row['version']);
}

/**
 * A Workbench client that notes the version after each of Bullpen's own ticket writes. A write that returns the ticket
 * notes its version; a release, comment or heartbeat (no body) is followed by one read, best effort. The supervisor
 * also notes the version at every run end, so whatever happened during a run (lease expiry, a lost write) is Bullpen's.
 * A human edit landing between a write and its read is taken as Bullpen's (it can only keep the cap, never lift it).
 */
export function recordingOwnVersions(client: WorkbenchClient, db: DatabaseSync, now: () => Date): WorkbenchClient {
  const note = (ticket: WorkbenchTicket): void => noteOwnVersion(db, ticket.id, ticket.version, now());
  const reread = async (id: string): Promise<void> => {
    try {
      const ticket = await client.getTicket(id);
      noteOwnVersion(db, id, ticket.version, now());
    } catch {
      // Best effort: an unrecorded write leaves the next change looking like someone else's, until Bullpen writes again.
    }
  };
  return {
    ...client,
    async createTicket(input) {
      const ticket = await client.createTicket(input);
      note(ticket);
      return ticket;
    },
    async updateTicket(id, version, patch, claimToken) {
      const ticket = await client.updateTicket(id, version, patch, claimToken);
      note(ticket);
      return ticket;
    },
    // BULLPEN-418: every argument goes through, so the BULLPEN-188 recovery claim keeps its reason (Workbench
    // refused it with "reason is required" while this wrapper dropped it).
    async claim(...args) {
      const claimed = await client.claim(...args);
      note(claimed.ticket);
      return claimed;
    },
    async release(id, claimToken, reason, blocker) {
      await client.release(id, claimToken, reason, blocker);
      await reread(id);
    },
    async heartbeat(id, claimToken) {
      await client.heartbeat(id, claimToken);
      await reread(id);
    },
    async comment(id, body) {
      await client.comment(id, body);
      await reread(id);
    },
  };
}
