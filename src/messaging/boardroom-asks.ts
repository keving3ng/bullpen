import type { DatabaseSync } from 'node:sqlite';
import type { OpenBoardroomAsk, WorkbenchAskClient } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { BOARDROOM_TOPIC } from './notifier.js';
import type { Notice, NoticeButton, Notifier } from './notifier.js';

/**
 * BULLPEN-220, BULLPEN-221: open Boardroom Asks go to the Boardroom topic of Leon's group, and nowhere else, with an Approve button. The button's data names the Ask and its
 * version, so a press approves only that version. A press is approved in Workbench with the approve-only token and
 * Kevin's Telegram id; any other sender never reaches this code (the owner gate runs first).
 * Rejecting stays on the Workbench approval page: this token can only approve.
 */

const ACTOR = 'bullpen';
const APPROVE_PREFIX = 'bra';
const TAP_PATTERN = /^bra:([A-Za-z0-9-]+):(\d+)$/;
const POSTED_KIND = 'boardroom_ask_posted';
const NO_TOPIC_REF = 'boardroom_topic_missing';
const NO_TOPIC_REMINDER_MS = 24 * 60 * 60 * 1000;

export const REFUSED_TEXT = 'That Ask changed, expired or was already decided, so nothing was approved. See the Boardroom page.';

export function approveButtonData(ask: OpenBoardroomAsk): string {
  return `${APPROVE_PREFIX}:${ask.id}:${ask.version}`;
}

/** The Ask and version a press names, or undefined for any other button data. */
export function parseApproveTap(data: string): { askId: string; version: number } | undefined {
  const match = TAP_PATTERN.exec(data);
  return match === null ? undefined : { askId: String(match[1]), version: Number(match[2]) };
}

function askRef(askId: string, version: number): string {
  return `${POSTED_KIND}:${askId}:${version}`;
}

export function askNotice(ask: OpenBoardroomAsk): Notice {
  const button: NoticeButton = { label: 'Approve', data: approveButtonData(ask) };
  const text = [
    `Boardroom Ask ${ask.id} (version ${ask.version})`,
    `What: ${ask.what}`,
    `Why: ${ask.why}`,
    `If no answer: ${ask.defaultAction}`,
  ].join('\n');
  return { kind: 'command_reply', text, buttons: [button], ref: askRef(ask.id, ask.version), topic: BOARDROOM_TOPIC, topicOnly: true };
}

function alreadyPosted(db: DatabaseSync, ask: OpenBoardroomAsk): boolean {
  const row = db
    .prepare(`SELECT 1 AS hit FROM events WHERE kind = ? AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') = ? LIMIT 1`)
    .get(POSTED_KIND, ask.id, ask.version);
  return row !== undefined;
}

function earlierPostedVersions(db: DatabaseSync, ask: OpenBoardroomAsk): number[] {
  const rows = db
    .prepare(`SELECT DISTINCT json_extract(payload, '$.version') AS version FROM events WHERE kind = ? AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') < ?`)
    .all(POSTED_KIND, ask.id, ask.version);
  return rows.map((row) => Number(row['version']));
}

export interface AskPostDeps {
  db: DatabaseSync;
  redactor: Redactor;
  asks: WorkbenchAskClient;
  notifier: Pick<Notifier, 'notify' | 'editByRef'>;
  now: () => Date;
}

/** Tells Kevin in his own chat, at most once a day, that Asks wait for a topic. Names no Ask and carries no button. */
async function remindNoTopic(deps: AskPostDeps): Promise<void> {
  const since = new Date(deps.now().getTime() - NO_TOPIC_REMINDER_MS).toISOString();
  if (deps.db.prepare('SELECT 1 FROM notices WHERE ref = ? AND ts >= ? LIMIT 1').get(NO_TOPIC_REF, since) !== undefined) return;
  const text = [
    'Boardroom Asks are waiting, and I have no topic to post them in.',
    '',
    'Action:',
    '- Make me an admin with "Manage topics" in our group',
    '- If the group is not set up yet, type /usegroup in it',
  ].join('\n');
  await deps.notifier.notify({ kind: 'command_reply', text, ref: NO_TOPIC_REF });
}

/** False when there is no Boardroom topic to post in: nothing was sent. */
async function postAsk(deps: AskPostDeps, ask: OpenBoardroomAsk): Promise<boolean> {
  if ((await deps.notifier.notify(askNotice(ask))) === 'no_topic') return false;
  for (const version of earlierPostedVersions(deps.db, ask)) {
    await deps.notifier.editByRef(askRef(ask.id, version), (sentText) => `${sentText}\n\nReplaced by version ${ask.version}.`);
  }
  return true;
}

/** Posts each open Ask once (per version). A failure leaves the Ask unposted, so the next pass retries it. */
export async function postOpenAsks(deps: AskPostDeps): Promise<void> {
  for (const ask of await deps.asks.listOpenAsks()) {
    if (alreadyPosted(deps.db, ask)) continue;
    if (!(await postAsk(deps, ask))) return remindNoTopic(deps);
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: POSTED_KIND, payload: { askId: ask.id, version: ask.version } });
  }
}

/** The approve-only token's secret, or undefined when it is not stored (the Ask buttons then stay off). */
export async function loadApproveToken(
  getSecret: (name: 'workbench-approve-token') => Promise<string>,
  warn: (message: string) => void,
): Promise<string | undefined> {
  try {
    const value = await getSecret('workbench-approve-token');
    return value === '' ? undefined : value;
  } catch (error) {
    warn(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** The scheduler's runner for the posting job: nothing to do until the approve token is stored. */
export function createBoardroomAskRunner(deps: Omit<AskPostDeps, 'asks'> & { asks: WorkbenchAskClient | undefined }): JobRunner {
  return async () => {
    if (deps.asks === undefined) return 'skipped';
    try {
      await postOpenAsks({ ...deps, asks: deps.asks });
      return 'ok';
    } catch (error) {
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'boardroom_asks', message: error instanceof Error ? error.message : String(error) } });
      return 'error';
    }
  };
}

export interface ApproveTapDeps {
  asks: WorkbenchAskClient;
  ownerTelegramId: number;
}

/** The reply for a press on an Approve button. Undefined when the data is not an Ask button. */
export async function approveTapReply(deps: ApproveTapDeps, data: string): Promise<string | undefined> {
  const tap = parseApproveTap(data);
  if (tap === undefined) return undefined;
  const outcome = await deps.asks.approveAsk(tap.askId, tap.version, String(deps.ownerTelegramId));
  return outcome === 'approved' ? `Approved ${tap.askId}.` : REFUSED_TEXT;
}
