import type { DatabaseSync } from 'node:sqlite';

/**
 * BULLPEN-326: Kevin's exact list of Bullpen tickets that may start without a per-ticket keg-stamper approval, until
 * SELF_START_WINDOW_ENDS. Each entry binds a ticket id to the digest of its current text (ticketFingerprint), so an
 * edited ticket drops off the list. The list is only ever changed by a reviewed commit that Kevin approved by name.
 */
type WindowStartStatus = 'approved' | 'unasked' | 'waiting' | 'unavailable';

export interface SelfStartGrant {
  readonly ticket: string;
  readonly digest: string;
}

export const SELF_START_WINDOW_ENDS = new Date('2026-12-25T07:00:00Z');

export const SELF_START_WINDOW_EVENT = 'self_start_window';

/** Kevin's approval (22 Dec 2026, 06:39 UTC) of these six ids, each bound to its text digest. */
export const SELF_START_GRANTS: readonly SelfStartGrant[] = [
  { ticket: 'BULLPEN-239', digest: '41ec78f7d9f1f4864335814b1684e99fa1173ed430c9344498dd4c9cd8b74c1c' },
  { ticket: 'BULLPEN-252', digest: 'f1d1fdbf8742790d3d298645e48e0b8995329dd9f5aaafda2b5768b8a3ca2d79' },
  { ticket: 'BULLPEN-253', digest: '3448db05428abca2919b9faecb4c41d6e01cb801114eaac006d1951ca15a85d1' },
  { ticket: 'BULLPEN-263', digest: '76c5e15067a53562f26d1a04e41ba2e61cc863ef2c5b358cd3a1182d79ace485' },
  { ticket: 'BULLPEN-267', digest: '91fb0a8cde941cd08cded128e8003c925b396a97f92db93112fa3b688c472221' },
  { ticket: 'BULLPEN-271', digest: '124981cb412ea0d6ed6d89ac2133c1f82713265f998e5a878e1ab5a679c9daba' },
];

/**
 * Whether a granted Bullpen ticket may start without its approval now. Refuses: after the window, an unlisted ticket, a
 * text that no longer matches the digest, and any ticket with an open decision (a denial or a pending request, which
 * the status reports as waiting). An approved status is never reached here.
 */
export function selfStartWindowAllows(
  grants: readonly SelfStartGrant[],
  ticket: { readonly id: string; readonly digest: string; readonly status: WindowStartStatus; readonly denied: boolean },
  now: Date,
): boolean {
  if (now.getTime() >= SELF_START_WINDOW_ENDS.getTime()) return false;
  if (ticket.status !== 'unasked' || ticket.denied) return false;
  return grants.some((grant) => grant.ticket === ticket.id && grant.digest === ticket.digest);
}

/**
 * Whether a claimed window start may still run: the window is open, no denial is recorded, and the text matches its grant.
 * A read error throws, and the claim is then refused.
 */
export function windowAllowsClaim(db: DatabaseSync, ticket: { readonly id: string; readonly digest: string }, now: Date): boolean {
  return selfStartWindowAllows(SELF_START_GRANTS, { id: ticket.id, digest: ticket.digest, status: 'unasked', denied: hasRecordedDenial(db, ticket.id) }, now);
}

/** The ticket-start outcomes that record a denial by Kevin (ticket-starts.ts applyDenial), whatever the text now is. */
const DENIAL_STATES = ['denied', 'denied_ticket_changed'] as const;

/**
 * Whether Kevin ever denied this ticket's start, at any text. Kevin's "no" always wins, so a denied ticket never starts
 * in the window. Throws when the record cannot be read; the caller treats that as a refusal.
 */
export function hasRecordedDenial(db: DatabaseSync, ticket: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = 'ticket_start' AND ticket = ? AND json_extract(payload, '$.state') IN (?, ?) LIMIT 1`)
    .get(ticket, DENIAL_STATES[0], DENIAL_STATES[1]);
  return row !== undefined;
}
