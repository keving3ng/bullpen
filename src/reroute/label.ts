const REROUTE_LABEL_PREFIX = 'handoff:';

export function rerouteLabel(agent: string): string {
  return `${REROUTE_LABEL_PREFIX}${agent}`;
}

export function reroutedTo(labels: readonly string[] | undefined): string | undefined {
  const label = (labels ?? []).map((value) => value.trim().toLowerCase()).find((value) => value.startsWith(REROUTE_LABEL_PREFIX));
  return label?.slice(REROUTE_LABEL_PREFIX.length);
}

export function withoutRerouteLabels(labels: readonly string[]): string[] {
  return labels.filter((label) => reroutedTo([label]) === undefined);
}
