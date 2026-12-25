/**
 * BULLPEN-222: one report per coordinator run for Workbench's POST /api/agent-runs, keyed by the run id.
 *
 * The report is stored in `run_reports` first, then posted. While the run works its row is open (no outcome) and is
 * checkpointed; the end closes it once and freezes it, so every post of it (a retry, a replay after a restart) sends
 * the same key and the same numbers. Workbench answers a key it already holds with 409, which counts as posted.
 * A run Bullpen could not end itself (a restart or crash) is closed at its last checkpoint, never at the later
 * startup: the time Bullpen was down is not run time.
 */
import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { AgentRunReport, WorkbenchRunReporter } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import type { Decision } from './finalize.js';

/** The counts a run has gathered from its stream lines so far, and when. */
export interface RunTally {
  /** Turns the run's claude processes reported (each attempt's result line), summed. */
  turns: number;
  toolCalls: number;
  atMs: number;
}

export type RunReportOutcome = AgentRunReport['outcome'];

/**
 * Workbench knows two outcomes. A run succeeded when its work was delivered: a done, or work Bullpen saw merged to main
 * that waits only for its release (BULLPEN-427; its ticket is blocked, its run is over). Everything else failed.
 */
export function runReportOutcome(decision: Decision): RunReportOutcome {
  if (decision.kind === 'done') return 'succeeded';
  return decision.kind === 'blocked' && decision.releaseWait !== undefined ? 'succeeded' : 'failed';
}

export interface RunReports {
  open(run: { runId: string; agent: string; ticketId: string; startedAtMs: number }): void;
  /** Notes how far an open run is; a closed one is left as it is. */
  checkpoint(runId: string, tally: RunTally): void;
  /** Closes an open run at its last checkpoint and starts a post round. Closing it again changes nothing. */
  close(runId: string, outcome: RunReportOutcome): void;
  /** Drops an open run that is not to be reported (stopped for a release: it neither succeeded nor failed). */
  discard(runId: string): void;
  /** Posts every closed report Workbench does not hold yet; single flight. Never rejects. */
  flush(): Promise<void>;
}

export interface RunReportsDeps {
  db: DatabaseSync;
  /** The writer for the run's own agent: Workbench keys a run by agent and run id. */
  reporter: (agent: string) => WorkbenchRunReporter;
  onError: (message: string) => void;
  now: () => Date;
}

const MILLISECONDS_PER_SECOND = 1000;
/** Workbench read the report and will never take it (bad shape, too large). */
const REFUSALS = new Set([400, 413, 422]);
/** WorkbenchError's status when no answer came. */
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
  /** A report was closed while a round ran: another round follows. */
  let again = false;

  /** The reporter of a failure writes to the same database: when that fails too (closed at shutdown), the rows still wait for the next start. */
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

  /** False when Workbench did not answer at all: the next report would fail the same way. */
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

  /** False when the round should stop: Workbench is not answering. */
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

  /** A full or locked database must not fail the run: it is told, and the work goes on. */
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
