/**
 * Tickets whose questions Kevin already settled (answered in the project chat on 24 Dec 2026, or decided by the
 * coordinator). The one-time queue clear withdraws only the questions about these tickets.
 */
export const SETTLED_QUEUE_TICKETS: ReadonlySet<string> = new Set([
  'BULLPEN-419', 'BULLPEN-352', 'BULLPEN-360', 'BULLPEN-361', 'BENCH-277', 'BENCH-280', 'VBALL-85', 'BULLPEN-430',
  'BULLPEN-359', 'BOTKIT-58', 'BOTKIT-60', 'BULLPEN-233',
]);
