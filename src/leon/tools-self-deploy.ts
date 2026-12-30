import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { KegSelfDeployRow } from '../clients/keg-self-deploys.js';
import { parkedSelfDeploys } from '../coordinator/awaiting-deploy.js';
import { refusedReleases } from '../release/store.js';
import { fenceUntrusted } from '../untrusted.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

const DEFAULT_HOURS = 24;
const MAX_HOURS = 7 * 24;
const MS_PER_HOUR = 60 * 60 * 1000;

export const SELF_DEPLOY_STATUS_SHAPE = {
  ticket: z.string().min(1).optional().describe('Only self-deploys of this Workbench ticket (e.g. BULLPEN-48); all when omitted'),
  hours: z.number().int().min(1).max(MAX_HOURS).default(DEFAULT_HOURS).describe('How far back to look, in hours'),
};

function rowForLeon(row: KegSelfDeployRow): Record<string, unknown> {
  return {
    id: row.id,
    state: row.state,
    ticket: row.ticket,
    commit: row.commitSha,
    createdAt: new Date(row.createdAtMs).toISOString(),
    releaseId: row.releaseId,
    watch: row.watchResult,
    classification: row.classification,
    approved: row.approved,
  };
}

function sameTicket(a: string | null, b: string | undefined): boolean {
  return b === undefined || (a !== null && a.toUpperCase() === b.trim().toUpperCase());
}

export function buildSelfDeployStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'self_deploy_status',
    { ownerWord: 'none' },
    "Read Keg's record of Bullpen's own self-deploys (newest first: state, ticket, commit, release, health watch, approved), which tickets Bullpen still holds parked for Kevin's keg-stamper approval, and what the release reviewer found when it refused a whole-main release. Read-only. Check it before telling Kevin a self-deploy is still waiting for him.",
    SELF_DEPLOY_STATUS_SHAPE,
    async (input) => {
      const now = deps.now?.() ?? new Date();
      const since = new Date(now.getTime() - input.hours * MS_PER_HOUR).toISOString();
      const listed = await deps.selfDeploys(since);
      const rows = listed.items.filter((row) => sameTicket(row.ticket, input.ticket));
      const parked = parkedSelfDeploys(deps.db)
        .filter((entry) => sameTicket(entry.ticket, input.ticket))
        .map((entry) => ({ ticket: entry.ticket, selfDeployId: entry.selfDeployId, parkedAt: entry.parkedAt }));
      return [
        `Keg self-deploys since ${since}:`,
        fenceUntrusted('keg', JSON.stringify(rows.map(rowForLeon))),
        ...(listed.cutAt === undefined ? [] : [`and more: Keg lists only its newest ${listed.cutAt} self-deploys, so older ones since then are missing here.`]),
        'Parked in Bullpen, waiting for Kevin\'s keg-stamper approval (empty: none):',
        fenceUntrusted('coordinator', JSON.stringify(parked)),
        'Whole-main releases the reviewer refused, with its blocking findings (empty: none):',
        fenceUntrusted('events', JSON.stringify(refusedReleases(deps.db, since).filter((release) => input.ticket === undefined || release.tickets.includes(input.ticket.trim().toUpperCase())))),
      ].join('\n');
    },
  );
}
