import type { CoordUser } from '../config.js';
import { processCpu } from '../trace/process-cpu.js';
import type { StepTimer } from '../trace/spans.js';
import { runAsCoord } from './run-as.js';
import type { CoordCommand, CoordResult } from './run-as.js';

export function runTimed(steps: StepTimer, step: string, command: CoordCommand, user: CoordUser | undefined, signal: AbortSignal): Promise<CoordResult> {
  const cpu = processCpu();
  return steps.time(step, () => runAsCoord({ ...command, onStart: cpu.watch }, user, signal), cpu.spentMs);
}
