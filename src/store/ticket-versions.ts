import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';

export function noteOwnVersion(db: DatabaseSync, ticket: string, version: number, now: Date): void {
  db.prepare(`INSERT INTO ticket_own_versions (ticket, version, at) VALUES (?, ?, ?)
    ON CONFLICT(ticket) DO UPDATE SET version = MAX(version, excluded.version), at = excluded.at`)
    .run(ticket.toUpperCase(), version, now.toISOString());
}

export function ownVersion(db: DatabaseSync, ticket: string): number | undefined {
  const row = db.prepare('SELECT version FROM ticket_own_versions WHERE ticket = ?').get(ticket.toUpperCase());
  return row === undefined ? undefined : Number(row['version']);
}

export function recordingOwnVersions(client: WorkbenchClient, db: DatabaseSync, now: () => Date): WorkbenchClient {
  const note = (ticket: WorkbenchTicket): void => noteOwnVersion(db, ticket.id, ticket.version, now());
  const reread = async (id: string): Promise<void> => {
    try {
      const ticket = await client.getTicket(id);
      noteOwnVersion(db, id, ticket.version, now());
    } catch {}
  };
  const { kevinHold } = client;
  return {
    ...client,
    ...(kevinHold === undefined ? {} : {
      kevinHold: {
        async place(id: string, reason: string, action: string) {
          const placed = await kevinHold.place(id, reason, action);
          await reread(id);
          return placed;
        },
        async lift(id: string, version: number) {
          const lifted = await kevinHold.lift(id, version);
          noteOwnVersion(db, id, lifted, now());
          return lifted;
        },
      },
    }),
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
    async comment(id, text, shape) {
      await client.comment(id, text, shape);
      await reread(id);
    },
  };
}
