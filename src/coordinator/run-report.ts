import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { AgentRunReport, WorkbenchRunReporter } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { RELEASE_STOP_OUTCOME } from '../run-outcomes.js';
import type { Decision } from './finalize.js';

export interface RunTally {
  turns: number;
  toolCalls: number;
  atMs: number;
}

export type RunReportOutcome = AgentRunReport['outcome'];

function runReportOutcome(decision: Decision): RunReportOutcome {
  if (decision.kind === 'done') return 'succeeded';
  return decision.kind === 'blocked' && (decision.releaseWait !== undefined || decision.alreadyLive === true) ? 'succeeded' : 'failed';
}

export interface RunReports {
  open(run: { runId: string; agent: string; ticketId: string; startedAtMs: number }): void;
  checkpoint(runId: string, tally: RunTally): void;
  close(runId: string, outcome: RunReportOutcome): void;
  discard(runId: string): void;
  flush(): Promise<void>;
}

export function endRunReport(reports: Pick<RunReports, 'close' | 'discard'> | undefined, runId: string, decision: Decision): void {
  if (decision.kind === RELEASE_STOP_OUTCOME) reports?.discard(runId);
  else reports?.close(runId, runReportOutcome(decision));
}

export interface RunReportsDeps {
  db: DatabaseSync;
  reporter: (agent: string) => WorkbenchRunReporter;
  onError: (message: string) => void;
  now: () => Date;
}

const MILLISECONDS_PER_SECOND = 1000;
const REFUSALS = new Set([400, 413, 422]);
const STATUS_UNREACHABLE = 0;

interface PendingReport {
  agent: string;
  report: AgentRunReport;
}

function pendingOf(row: Record<string, unknown>): PendingReport {
  const startedAtMs = Number(row['started_at_ms']);
  return {
    agent: String(row['agent']),
    report: {
      runKey: String(row['run_id']),
      taskId: String(row['ticket']),
      turns: Number(row['turns']),
      toolCalls: Number(row['tool_calls']),
      outcome: String(row['outcome']) as RunReportOutcome,
      durationSeconds: Math.max(0, Number(row['seen_at_ms']) - startedAtMs) / MILLISECONDS_PER_SECOND,
      startedAt: startedAtMs / MILLISECONDS_PER_SECOND,
    },
  };
}

export function createRunReports(deps: RunReportsDeps): RunReports {
  const { db } = deps;
  let round: Promise<void> | undefined;
  let again = false;

  const tell = (message: string): void => {
    try {
      deps.onError(message);
    } catch {
      return;
    }
  };

  const settle = (runId: string, column: 'posted_at' | 'refused_at'): void => {
    db.prepare(`UPDATE run_reports SET ${column} = ? WHERE run_id = ?`).run(deps.now().toISOString(), runId);
  };

  const post = async ({ agent, report }: PendingReport): Promise<boolean> => {
    try {
      await deps.reporter(agent).report(report);
    } catch (error) {
      tell(`run ${report.runKey} not reported: ${errorMessage(error)}`);
      if (!(error instanceof WorkbenchError) || error.status === STATUS_UNREACHABLE) return false;
      if (REFUSALS.has(error.status)) settle(report.runKey, 'refused_at');
      return true;
    }
    settle(report.runKey, 'posted_at');
    return true;
  };

  const postPending = async (): Promise<boolean> => {
    const rows = db.prepare('SELECT * FROM run_reports WHERE outcome IS NOT NULL AND posted_at IS NULL AND refused_at IS NULL ORDER BY started_at_ms').all();
    for (const row of rows) {
      if (!(await post(pendingOf(row)))) return false;
    }
    return true;
  };

  const postAll = async (): Promise<void> => {
    let answering: boolean;
    do {
      again = false;
      answering = await postPending();
    } while (answering && again);
  };

  const flush = (): Promise<void> => {
    if (round !== undefined) {
      again = true;
      return round;
    }
    round = postAll()
      .catch((error: unknown) => { tell(`run reports not posted: ${errorMessage(error)}`); })
      .finally(() => { round = undefined; });
    return round;
  };

  const stored = (runId: string, write: () => void): void => {
    try {
      write();
    } catch (error) {
      tell(`run ${runId} report not stored: ${errorMessage(error)}`);
    }
  };

  return {
    open: (run) => stored(run.runId, () => {
      db.prepare('INSERT OR IGNORE INTO run_reports (run_id, agent, ticket, turns, tool_calls, started_at_ms, seen_at_ms) VALUES (?, ?, ?, 0, 0, ?, ?)')
        .run(run.runId, run.agent, run.ticketId, run.startedAtMs, run.startedAtMs);
    }),
    checkpoint: (runId, tally) => stored(runId, () => {
      db.prepare('UPDATE run_reports SET turns = ?, tool_calls = ?, seen_at_ms = ? WHERE run_id = ? AND outcome IS NULL')
        .run(Math.trunc(tally.turns), Math.trunc(tally.toolCalls), tally.atMs, runId);
    }),
    close: (runId, outcome) => {
      stored(runId, () => { db.prepare('UPDATE run_reports SET outcome = ? WHERE run_id = ? AND outcome IS NULL').run(outcome, runId); });
      void flush();
    },
    discard: (runId) => stored(runId, () => { db.prepare('DELETE FROM run_reports WHERE run_id = ? AND outcome IS NULL').run(runId); }),
    flush,
  };
}
