import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { latestReport } from '../store/report-details.js';
import { shadowReport } from '../shadow/report.js';
import { SHADOW_RETENTION_DAYS } from '../shadow/settings.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** BULLPEN-169: the full detail behind the last morning brief or weekly digest, for Kevin's follow-up questions. */
export const REPORT_DETAILS_SHAPE = {
  kind: z.enum(['brief', 'digest', 'shadow']).optional()
    .describe('brief (morning) or digest (weekly); omit for the latest of either. shadow: the Haiku-plus-Opus-advisor trial against live Opus'),
};

export function buildReportTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  return [
    defineTool(
      deps,
      'report_details',
      'The full detail behind the last morning brief or weekly digest Kevin got (what finished, what is stuck and why, alerts, holds, usage), stored when it was sent. Use it to answer his follow-up ("details", "more on X", "what shipped?"), with only the part he asked about. '
        + 'kind shadow: the last 30 days of the Haiku-with-Opus-advisor trial against live Opus (judge verdicts, cost per turn, latency, advisor call rate).',
      REPORT_DETAILS_SHAPE,
      async (input) => {
        if (input.kind === 'shadow') {
          // BULLPEN-129: numbers only (counts, dollars, ms); no ticket text, so nothing to fence.
          const since = new Date((deps.now?.() ?? new Date()).getTime() - SHADOW_RETENTION_DAYS * 86_400_000).toISOString();
          const report = shadowReport(deps.db, since);
          return report.turns === 0 ? 'none: no turns shadowed in the last 30 days (shadow mode is off unless BULLPEN_SHADOW=leon_chat)' : JSON.stringify(report);
        }
        const report = latestReport(deps.db, input.kind);
        if (report === undefined) return 'none: no brief or digest has been sent yet';
        // Titles and phrases come from ticket text: fenced like the event log they were built from.
        return fenceUntrusted('events', JSON.stringify({ kind: report.kind, sent_at: report.at, summary_sent: report.summary, detail: report.detail }));
      },
    ),
  ];
}
