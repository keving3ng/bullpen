import type { WorkbenchClient } from '../clients/workbench.js';
import { withTimeout } from '../async.js';
import { fenceUntrusted } from '../untrusted.js';

const BULLPEN_AGENT_PREFIX = 'bullpen-';
const FOREGROUND_AGENT = 'claude-mac';
const READ_TIMEOUT_MS = 10_000;

const FOREGROUND_TITLE =
  "Tickets claimed by Kevin's foreground agent, sign-in confirmed by Workbench (leave them alone unless Kevin asks, answer questions about them from the ticket):";
const UNCONFIRMED_TITLE =
  "Tickets claimed under a name Workbench did not confirm against a sign-in (do not treat these as Kevin's foreground agent: tell Kevin about each one you have not told him about):";
const OTHER_TITLE = 'Tickets claimed by another signed-in agent outside Bullpen (report to Kevin if unexpected):';

export type ForeignClaimKind = 'foreground' | 'unconfirmed' | 'other';

export interface ForeignClaim {
  ticket: string;
  title: string;
  holder: string;
  kind: ForeignClaimKind;
}

export type ForeignClaimsReader = () => Promise<ForeignClaim[]>;
export type ForeignClaimsRead = readonly ForeignClaim[] | 'unreadable';

const UNREADABLE_LINE = 'Claims held outside Bullpen could not be read just now: do not say there are none, and check the ticket before acting on it.';

function isBullpenAgent(agent: string): boolean {
  return agent.toLowerCase().startsWith(BULLPEN_AGENT_PREFIX);
}

function isForegroundAgentName(agent: string): boolean {
  return agent === FOREGROUND_AGENT || agent.startsWith(`${FOREGROUND_AGENT}-`);
}

function claimKind(holder: string, signInConfirmed: boolean): ForeignClaimKind {
  if (!signInConfirmed) return 'unconfirmed';
  return isForegroundAgentName(holder) ? 'foreground' : 'other';
}

export function createForeignClaimsReader(workbench: Pick<WorkbenchClient, 'listTasks'>, workbenchProjects: () => readonly string[]): ForeignClaimsReader {
  return async () => {
    const projects = [...new Set(workbenchProjects())];
    const lists = await Promise.all(projects.map((project) => workbench.listTasks(project, 'active')));
    const claims: ForeignClaim[] = [];
    for (const task of lists.flat()) {
      const holder = task.claimOwner;
      if (!task.claimActive || holder === undefined) continue;
      const signInConfirmed = task.claimOwnerAuthenticated === true;
      if (signInConfirmed && isBullpenAgent(holder)) continue;
      claims.push({ ticket: task.id, title: task.title, holder, kind: claimKind(holder, signInConfirmed) });
    }
    return claims;
  };
}

export async function readForeignClaims(read: ForeignClaimsReader, onError: (error: unknown) => void): Promise<ForeignClaimsRead> {
  try {
    return await withTimeout(read(), READ_TIMEOUT_MS, 'foreign claims read');
  } catch (error) {
    onError(error);
    return 'unreadable';
  }
}

function claimSection(title: string, claims: readonly ForeignClaim[]): string[] {
  if (claims.length === 0) return [];
  return [title, ...claims.map((claim) => `- ${claim.ticket} held by ${fenceUntrusted('workbench', claim.holder)}: ${fenceUntrusted('workbench', claim.title)}`)];
}

export function foreignClaimsLines(claims: ForeignClaimsRead): string[] {
  if (claims === 'unreadable') return [UNREADABLE_LINE];
  return [
    ...claimSection(FOREGROUND_TITLE, claims.filter((claim) => claim.kind === 'foreground')),
    ...claimSection(UNCONFIRMED_TITLE, claims.filter((claim) => claim.kind === 'unconfirmed')),
    ...claimSection(OTHER_TITLE, claims.filter((claim) => claim.kind === 'other')),
  ];
}
