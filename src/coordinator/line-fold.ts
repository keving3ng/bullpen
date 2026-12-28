import type { ProjectConfig } from '../config.js';
import { deliveryModeOf } from '../config.js';
import { isOpusModel } from '../models.js';
import { TOOL_END_EVENT } from '../store/tool-calls.js';
import { readingsFromRateLimitInfo } from '../usage/readings.js';
import type { WindowReading } from '../usage/readings.js';
import { SIGNAL_EXIT_CODE } from './attempt.js';
import type { ChildExit } from './attempt.js';
import type { RunContext } from './first-call.js';
import { isVisualPath } from './model.js';
import type { OpenToolCalls } from './open-tool-calls.js';
import type { RunCommands } from './run-commands.js';
import { safeCommandSummary } from './run-diagnostic.js';
import type { RunUsage } from './run-usage.js';
import { parseStreamLine } from './stream.js';
import type { OutcomeTracker, ParsedEvent, ParsedLine, RunOutcome } from './stream.js';
import { SUITE_RUN_EVENT } from './suite-runs.js';
import type { SuiteRuns } from './suite-runs.js';

const MILESTONE_KINDS: ReadonlySet<string> = new Set(['commit', 'push', 'test', 'deploy']);

export interface FoldTarget {
  lastOutputAtMs: number;
  lastMilestone: string | undefined;
  lastCommand: string | undefined;
  deployCommandsSeen: number;
  visualSwitch: string | undefined;
  outputCutShort: boolean;
  commands: RunCommands;
  suiteRuns: SuiteRuns;
  toolCalls: OpenToolCalls;
  usage: RunUsage;
}

export interface FoldContext {
  runId: string;
  project: ProjectConfig;
  atMs: number;
  activeRuns: number;
  model: string | undefined;
  visualAllowed?: boolean;
  ending: boolean;
  checkoutDir: string | undefined;
  redact: (text: string) => string;
}

export interface LineSink {
  event(event: ParsedEvent): void;
  notice(kind: 'warn' | 'error', payload: Record<string, unknown>): void;
  visualEdit(path: string): void;
  readings(readings: WindowReading[]): void;
  checkpoint(): void;
}

function noteVisualEdit(target: FoldTarget, context: FoldContext, paths: readonly string[], sink: LineSink): void {
  if (target.visualSwitch !== undefined || context.model === undefined || context.visualAllowed === true || isOpusModel(context.model) || context.ending) return;
  const path = paths.find(isVisualPath);
  if (path === undefined) return;
  target.visualSwitch = path;
  sink.visualEdit(path);
}

function noteCommands(target: FoldTarget, context: FoldContext, parsed: ParsedLine): void {
  const { deploy } = context.project;
  const deployCommand = deploy.kind === 'keg' ? deploy.deployCommand : undefined;
  const rules = { deployCommand, pushesToMain: deliveryModeOf(context.project) !== 'pr', checkoutDir: context.checkoutDir };
  for (const command of parsed.startedCommands) target.commands.started(command, rules);
  for (const toolId of parsed.toolResultIds) target.commands.ended(toolId, parsed.backgroundedIds.includes(toolId));
}

function noteSuiteRuns(target: FoldTarget, context: FoldContext, parsed: ParsedLine, sink: LineSink): void {
  const testCommand = context.project.testCommand.join(' ');
  for (const record of target.suiteRuns.observe(parsed, testCommand, context.atMs, context.activeRuns)) {
    sink.event({ kind: SUITE_RUN_EVENT, payload: { runId: context.runId, ...record } });
  }
}

function noteProgress(target: FoldTarget, context: FoldContext, event: ParsedEvent): void {
  if (MILESTONE_KINDS.has(event.kind)) target.lastMilestone = event.kind;
  if (event.kind !== 'tool_use') return;
  const name = String(event.payload['name'] ?? 'unknown');
  const command = event.payload['command'];
  target.lastCommand = typeof command === 'string' ? `${name}: ${safeCommandSummary(command, context.redact)}` : name;
}

function noteUsage(target: FoldTarget, context: FoldContext, payload: Record<string, unknown>, sink: LineSink): void {
  const readings = readingsFromRateLimitInfo(payload, 'coordinator', new Date(context.atMs).toISOString());
  target.usage.observeReadings(readings);
  sink.readings(readings);
}

function withRunId(event: ParsedEvent, runId: string): ParsedEvent {
  return event.payload['callId'] === undefined ? event : { ...event, payload: { ...event.payload, runId } };
}

function recordToolEnds(ends: readonly Record<string, unknown>[], sink: Pick<LineSink, 'event'>): void {
  for (const payload of ends) sink.event({ kind: TOOL_END_EVENT, payload });
}

export function recordRunContext(context: RunContext | undefined, runId: string, sink: Pick<LineSink, 'event'>): void {
  if (context !== undefined) sink.event({ kind: 'run_context', payload: { runId, ...context } });
}

export function foldLine(target: FoldTarget, tracker: OutcomeTracker, context: FoldContext, safeLine: string, sink: LineSink): void {
  const { testCommand, deploy } = context.project;
  const parsed = parseStreamLine(safeLine, { testCommand, deployCommand: deploy.kind === 'keg' ? deploy.deployCommand : undefined });
  noteVisualEdit(target, context, parsed.editedPaths, sink);
  const inferred = tracker.observe(parsed, safeLine);
  noteCommands(target, context, parsed);
  noteSuiteRuns(target, context, parsed, sink);
  target.usage.observeLine(parsed);
  recordRunContext(target.usage.firstCall.observe(parsed), context.runId, sink);
  if (parsed.events.length > 0 || parsed.result !== undefined) sink.checkpoint();
  recordToolEnds(target.toolCalls.ended(parsed.toolResults, context.atMs), sink);
  for (const event of [...parsed.events, ...inferred].map((parsedEvent) => withRunId(parsedEvent, context.runId))) {
    target.toolCalls.started(event, context.atMs);
    noteProgress(target, context, event);
    if (event.kind === 'usage') noteUsage(target, context, event.payload, sink);
    if (event.kind === 'deploy') target.deployCommandsSeen += 1;
    sink.event(event);
  }
}

export function foldAttemptEnd(target: FoldTarget, grantedUsd: number | undefined, started: boolean, sink: Pick<LineSink, 'event'>): void {
  recordToolEnds(target.toolCalls.attemptEnded(), sink);
  target.commands.attemptEnded();
  target.suiteRuns.attemptEnded();
  target.usage.chargeAttempt(grantedUsd, started);
  target.outputCutShort ||= started && !target.usage.attemptResultSeen;
  target.usage.recordCost(started);
}

export function exitOutcome(exit: ChildExit, tracker: OutcomeTracker, context: { runId: string; offSubscription: boolean }, sink: Pick<LineSink, 'notice'>): RunOutcome {
  const { runId } = context;
  if (exit.spawnError !== undefined) return { kind: 'error', message: `could not start claude: ${exit.spawnError}` };
  if (exit.stdoutError !== undefined) return { kind: 'error', message: `lost claude's output: ${exit.stdoutError}` };
  if (exit.stderrError !== undefined) sink.notice('warn', { runId, stage: 'stderr_lost', message: `stderr lost: ${exit.stderrError}` });
  if (exit.code !== 0 && exit.code !== SIGNAL_EXIT_CODE && exit.stderrTail !== '') {
    sink.notice('error', { runId, message: 'claude stderr', stderr: exit.stderrTail });
  }
  return tracker.outcome(exit.code, context.offSubscription);
}
