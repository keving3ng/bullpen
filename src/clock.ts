/**
 * BULLPEN-180 ("Unhobbling agent harnesses", docs/unhobbling-agent-harnesses.md): an agent cannot plan around a time it
 * cannot see. This is the wall-clock line Bullpen shows Leon and the coordinators, in Kevin's time zone.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  const cached = formatters.get(tz);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  formatters.set(tz, created);
  return created;
}

/** For example "Thu 17 Dec 2026, 16:20 (America/Toronto)". */
export function localClock(date: Date, tz: string): string {
  const parts = Object.fromEntries(formatterFor(tz).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts['weekday']} ${parts['day']} ${parts['month']} ${parts['year']}, ${parts['hour']}:${parts['minute']} (${tz})`;
}
