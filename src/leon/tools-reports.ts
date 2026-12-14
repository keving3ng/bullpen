import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { latestReport } from '../store/report-details.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** BULLPEN-169: the full detail behind the last morning brief or weekly digest, for Kevin's follow-up questions. */
export const REPORT_DETAILS_SHAPE = {
  kind: z.enum(['brief', 'digest']).optional().describe('brief (morning) or digest (weekly); omit for the latest of either'),
};

export function buildReportTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  return [
    defineTool(
      deps,
      'report_details',
      'The full detail behind the last morning brief or weekly digest Kevin got (what finished, what is stuck and why, alerts, holds, usage), stored when it was sent. Use it to answer his follow-up ("details", "more on X", "what shipped?"), with only the part he asked about.',
      REPORT_DETAILS_SHAPE,
      async (input) => {
        const report = latestReport(deps.db, input.kind);
        if (report === undefined) return 'none: no brief or digest has been sent yet';
        // Titles and phrases come from ticket text: fenced like the event log they were built from.
        return fenceUntrusted('events', JSON.stringify({ kind: report.kind, sent_at: report.at, summary_sent: report.summary, detail: report.detail }));
      },
    ),
  ];
}
