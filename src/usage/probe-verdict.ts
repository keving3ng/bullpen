import type { UsageWindow, WindowReading } from './readings.js';

export const PROBE_INTERVAL_MS = 20_000;
const FIVE_HOUR_TOLERANCE = 0.01;
const DELTA_DECIMALS = 4;
const PRINTED_WINDOWS: readonly UsageWindow[] = ['five_hour', 'seven_day'];

export const EXIT_ENABLE = 0;
export const EXIT_ERROR = 1;
export const EXIT_KEEP_DISABLED = 2;

export interface ProbeVerdict {
  rateLimits: 'non-null' | 'null';
  fiveHourDelta: number | undefined;
  enable: boolean;
}

export interface ProbeCheckDeps {
  storedReadings: () => WindowReading[];
  probe: () => Promise<WindowReading[] | undefined>;
  wait: (ms: number) => Promise<void>;
  print: (line: string) => void;
}

function fiveHourOf(readings: WindowReading[]): number | undefined {
  return readings.find((reading) => reading.window === 'five_hour')?.utilization;
}

export function decideProbeVerdict(first: WindowReading[] | undefined, second: WindowReading[] | undefined): ProbeVerdict {
  if (first === undefined || second === undefined) return { rateLimits: 'null', fiveHourDelta: undefined, enable: false };
  const before = fiveHourOf(first);
  const after = fiveHourOf(second);
  if (before === undefined || after === undefined) return { rateLimits: 'non-null', fiveHourDelta: undefined, enable: false };
  const fiveHourDelta = Math.abs(after - before);
  return { rateLimits: 'non-null', fiveHourDelta, enable: fiveHourDelta < FIVE_HOUR_TOLERANCE };
}

function storedLines(readings: WindowReading[]): string[] {
  return PRINTED_WINDOWS.map((window) => {
    const reading = readings.find((candidate) => candidate.window === window);
    if (reading === undefined) return `stored ${window}: none`;
    return `stored ${window}: ${reading.utilization} (observed ${reading.observedAt}, source ${reading.source})`;
  });
}

function probeLine(index: number, readings: WindowReading[] | undefined): string {
  if (readings === undefined) return `probe ${index}: null`;
  const parts = PRINTED_WINDOWS.map((window) => `${window}=${readings.find((reading) => reading.window === window)?.utilization ?? 'none'}`);
  return `probe ${index}: ${parts.join(' ')}`;
}

function verdictLines(verdict: ProbeVerdict): string[] {
  const delta = verdict.fiveHourDelta === undefined ? 'n/a' : String(Number(verdict.fiveHourDelta.toFixed(DELTA_DECIMALS)));
  return [`rate_limits: ${verdict.rateLimits}`, `five_hour delta: ${delta}`, `VERDICT: ${verdict.enable ? 'enable' : 'keep-disabled'}`];
}

export async function runProbeCheck(deps: ProbeCheckDeps): Promise<number> {
  for (const line of storedLines(deps.storedReadings())) deps.print(line);
  const first = await deps.probe();
  deps.print(probeLine(1, first));
  await deps.wait(PROBE_INTERVAL_MS);
  const second = await deps.probe();
  deps.print(probeLine(2, second));
  const verdict = decideProbeVerdict(first, second);
  for (const line of verdictLines(verdict)) deps.print(line);
  return verdict.enable ? EXIT_ENABLE : EXIT_KEEP_DISABLED;
}
