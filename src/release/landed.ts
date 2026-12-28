import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { isCommitSha, namingPattern } from '../coordinator/landed-commits.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { isRevertSubject, RELEASE_TICKET_PREFIX } from './plan.js';
import { ticketStateAt } from './still-present.js';
import type { TicketState } from './still-present.js';
import { runInSeed } from './ticket-diff.js';

export interface LandedTicket {
  state: TicketState;
  commits: string[];
}

export type LandedTickets = Record<string, LandedTicket>;

interface LoggedCommit {
  sha: string;
  subject: string;
  message: string;
}

const FIELD_END = '\0';
const FIELDS_PER_COMMIT = 3;
const LEADING_TICKETS = new RegExp(`^(?:${RELEASE_TICKET_PREFIX}-\\d+(?:\\s*\\([^)]*\\))?[\\s,+&/]*)+`);

async function commitsUpTo(git: GitRunner, repo: string, head: string): Promise<LoggedCommit[]> {
  if (!isCommitSha(head)) throw new Error('not a full commit id');
  const fields = (await runInSeed(git, repo, ['log', '--reverse', '-z', '--format=%H%x00%s%x00%B', '--end-of-options', head])).split(FIELD_END);
  const commits: LoggedCommit[] = [];
  for (let at = 0; at + FIELDS_PER_COMMIT - 1 < fields.length; at += FIELDS_PER_COMMIT) {
    commits.push({ sha: (fields[at] ?? '').trim(), subject: fields[at + 1] ?? '', message: fields[at + 2] ?? '' });
  }
  return commits;
}

function workCommits(ticketId: string, naming: readonly LoggedCommit[]): LoggedCommit[] {
  const named = new RegExp(namingPattern(ticketId));
  const kept = naming.filter((commit) => !isRevertSubject(commit.subject));
  const leading = kept.filter((commit) => named.test(LEADING_TICKETS.exec(commit.subject)?.[0] ?? ''));
  return leading.length > 0 ? leading : kept;
}

async function stateOf(git: GitRunner, repo: string, head: string, commits: readonly string[]): Promise<TicketState> {
  if (commits.length === 0) return 'unknown';
  try {
    return await ticketStateAt(git, repo, head, commits);
  } catch {
    return 'unknown';
  }
}

export async function landedTickets(git: GitRunner, seedDir: string, head: string, ticketIds: readonly string[]): Promise<LandedTickets> {
  const repo = join(seedDir, SEED_REPO_NAME);
  const log = await commitsUpTo(git, repo, head);
  const landed: LandedTickets = {};
  for (const ticketId of ticketIds) {
    const named = new RegExp(namingPattern(ticketId));
    const naming = log.filter((commit) => named.test(commit.message));
    if (naming.length === 0) continue;
    const work = workCommits(ticketId, naming).map((commit) => commit.sha);
    landed[ticketId] = { state: await stateOf(git, repo, head, work), commits: work.length > 0 ? work : naming.map((commit) => commit.sha) };
  }
  return landed;
}
