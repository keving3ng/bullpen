import { join } from 'node:path';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { isCommitSha, namingPattern } from '../coordinator/landed-commits.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { isRevertSubject, RELEASE_TICKET_PREFIX, releaseTickets } from './plan.js';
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
  isMerge: boolean;
}

const FIELD_END = '\0';
const FIELDS_PER_COMMIT = 4;
const LEADING_TICKETS = new RegExp(`^(?:${RELEASE_TICKET_PREFIX}-\\d+(?:/\\d+)*(?:\\s*\\([^)]*\\))?[\\s,+&/]*)+`);
const UNDOING_WORK = /^[\s:]*(revert|remove|back out|undo)\b/i;

async function commitsUpTo(git: GitRunner, repo: string, head: string): Promise<LoggedCommit[]> {
  if (!isCommitSha(head)) throw new Error('not a full commit id');
  const fields = (await runInSeed(git, repo, ['log', '--reverse', '-z', '--format=%H%x00%P%x00%s%x00%B', '--end-of-options', head])).split(FIELD_END);
  const commits: LoggedCommit[] = [];
  for (let at = 0; at + FIELDS_PER_COMMIT - 1 < fields.length; at += FIELDS_PER_COMMIT) {
    const isMerge = (fields[at + 1] ?? '').trim().includes(' ');
    commits.push({ sha: (fields[at] ?? '').trim(), isMerge, subject: fields[at + 2] ?? '', message: fields[at + 3] ?? '' });
  }
  return commits;
}

function isLedBy(ticketId: string, subject: string): boolean {
  return releaseTickets([LEADING_TICKETS.exec(subject)?.[0] ?? '']).includes(ticketId);
}

function isUndoing(subject: string): boolean {
  return isRevertSubject(subject) || UNDOING_WORK.test(subject.replace(LEADING_TICKETS, ''));
}

function workCommits(ticketId: string, naming: readonly LoggedCommit[]): LoggedCommit[] {
  const inSubject = naming.filter((commit) => !commit.isMerge && releaseTickets([commit.subject]).includes(ticketId));
  const leading = inSubject.filter((commit) => isLedBy(ticketId, commit.subject));
  const own = leading.length > 0 ? leading : inSubject;
  return own.filter((commit, index) => !isRevertSubject(commit.subject) && (index === 0 || !isUndoing(commit.subject)));
}

function headReadsOnce(git: GitRunner, head: string): GitRunner {
  const read = new Map<string, ReturnType<GitRunner>>();
  return (args, cwd, env) => {
    if (!args.some((arg) => arg === head || arg.startsWith(`${head}:`))) return git(args, cwd, env);
    const key = args.join(FIELD_END);
    const result = read.get(key) ?? git(args, cwd, env);
    read.set(key, result);
    return result;
  };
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
  const reading = headReadsOnce(git, head);
  const landed: LandedTickets = {};
  for (const ticketId of ticketIds) {
    const named = new RegExp(namingPattern(ticketId));
    const naming = log.filter((commit) => named.test(commit.message) || releaseTickets([commit.subject]).includes(ticketId));
    if (naming.length === 0) continue;
    const work = workCommits(ticketId, naming).map((commit) => commit.sha);
    landed[ticketId] = { state: await stateOf(reading, repo, head, work), commits: work.length > 0 ? work : naming.map((commit) => commit.sha) };
  }
  return landed;
}
