export const TOOL_END_KIND = 'tool_end';

export interface FinishedToolCall {
  name: string;
  toolId: string;
  durationMs: number;
  failed: boolean;
  launchOnly: boolean;
}

export function toolEndPayload({ launchOnly, ...call }: FinishedToolCall): Record<string, unknown> {
  return launchOnly ? { ...call, launchOnly } : { ...call };
}
