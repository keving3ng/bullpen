export interface Reading {
  weekUsed: number;
  windowUsed: number;
  windowResetsAt: number;
  weekResetsAt: number;
  usageAllowed: boolean;
  hasCredits: boolean;
}

export interface Decision {
  run: boolean;
  reason: string;
  early?: boolean;
}

export const PERCENT = 100;
export const WEEK_HELD_BACK = 10;
export const RESET_JITTER_SECONDS = 300;
const WINDOW_SHARE = 12;
const WINDOW_HOURS = 5;
const MARGIN_HOURS = 5;
const WINDOW_STOP = 80;
const WEEK_STOP = PERCENT - WEEK_HELD_BACK;
const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

export function stopReason(reading: Reading, startedResetsAt?: number): string | undefined {
  if (startedResetsAt !== undefined && Math.abs(reading.weekResetsAt - startedResetsAt) > RESET_JITTER_SECONDS) return 'the weekly allowance reset';
  if (!reading.usageAllowed) return 'ChatGPT says usage is not allowed';
  if (reading.hasCredits) return 'the account has purchased credits, which a run could spend';
  if (reading.weekUsed >= WEEK_STOP) return `week ${reading.weekUsed}% used, stop is ${WEEK_STOP}%`;
  if (reading.windowUsed >= WINDOW_STOP) return `5-hour window ${reading.windowUsed}% used, stop is ${WINDOW_STOP}%`;
  return undefined;
}

export function decide(reading: Reading, now: Date): Decision {
  const stop = stopReason(reading);
  if (stop !== undefined) return { run: false, reason: stop };
  const spare = PERCENT - reading.weekUsed - WEEK_HELD_BACK;
  const startHours = WINDOW_HOURS * Math.ceil(spare / WINDOW_SHARE) + MARGIN_HOURS;
  const hoursLeft = (reading.weekResetsAt - now.getTime() / MS_PER_SECOND) / SECONDS_PER_HOUR;
  if (hoursLeft <= 0) return { run: false, reason: 'the weekly reset time has passed' };
  const reason = `${spare}% spare, ${hoursLeft.toFixed(1)} h to reset, starts at ${startHours} h`;
  return { run: hoursLeft <= startHours, reason, early: hoursLeft > startHours };
}
