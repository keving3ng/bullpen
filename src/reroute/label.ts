import type { WorkbenchTicket } from '../clients/workbench.js';

const REROUTE_LABEL_PREFIX = 'handoff:';
export const FOREGROUND_AGENT = 'foreground';

export function rerouteLabel(agent: string): string {
  return `${REROUTE_LABEL_PREFIX}${agent}`;
}

export const FOREGROUND_LABEL = rerouteLabel(FOREGROUND_AGENT);

export function reroutedTo(labels: readonly string[] | undefined): string | undefined {
  const label = (labels ?? []).map((value) => value.trim().toLowerCase()).find((value) => value.startsWith(REROUTE_LABEL_PREFIX));
  return label?.slice(REROUTE_LABEL_PREFIX.length);
}

export function isForegroundHandoff(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return (ticket.labels ?? []).some((label) => reroutedTo([label]) === FOREGROUND_AGENT);
}

export function withoutRerouteLabels(labels: readonly string[]): string[] {
  return labels.filter((label) => [undefined, FOREGROUND_AGENT].includes(reroutedTo([label])));
}
