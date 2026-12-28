import type { DatabaseSync } from 'node:sqlite';
import { effectPrefix } from '../blockers/format.js';
import type { BoardroomQuestion, OpenBoardroomAsk, WorkbenchAskClient } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { BOARDROOM_TOPIC } from './notifier.js';
import type { Notice, NoticeButton, Notifier } from './notifier.js';

const ACTOR = 'bullpen';
const APPROVE_PREFIX = 'bra';
const TAP_PATTERN = /^bra:([A-Za-z0-9-]+):(\d+)$/;
const ANSWER_PREFIX = 'brq';
const ANSWER_PATTERN = /^brq:([A-Za-z0-9-]+):(\d+):(\d+)$/;
const POSTED_KIND = 'boardroom_ask_posted';
const RETRY_KIND = 'boardroom_question_retry';
const NO_TOPIC_REF = 'boardroom_topic_missing';
const NO_TOPIC_REMINDER_MS = 24 * 60 * 60 * 1000;

export const REFUSED_TEXT = 'That Ask changed, expired or was already decided, so nothing was approved. See the Boardroom page.';

export function approveButtonData(ask: OpenBoardroomAsk): string {
  return `${APPROVE_PREFIX}:${ask.id}:${ask.version}`;
}

export function parseApproveTap(data: string): { askId: string; version: number } | undefined {
  const match = TAP_PATTERN.exec(data);
  return match === null ? undefined : { askId: String(match[1]), version: Number(match[2]) };
}

function askRef(askId: string, version: number): string {
  return `${POSTED_KIND}:${askId}:${version}`;
}

export const CLOSED_QUESTION_TEXT = 'That question is already answered or withdrawn, so nothing was recorded.';
export const UNRECORDED_ANSWER_TEXT = 'That answer was not recorded because Workbench did not accept it. I will send the question again.';

function questionNotice(ask: OpenBoardroomAsk, question: BoardroomQuestion): Notice {
  const buttons = question.options.map((option, index) => ({ label: `${effectPrefix(question.effects?.[index])}${option}`, data: `${ANSWER_PREFIX}:${ask.id}:${ask.version}:${index}` }));
  const text = [`Question ${ask.id}`, ask.what, `Why: ${ask.why}`, `Recommended: ${question.recommendation}`].join('\n');
  return { kind: 'command_reply', text, buttons, ref: askRef(ask.id, ask.version), topic: BOARDROOM_TOPIC, topicOnly: true, verbatim: true };
}

export function askNotice(ask: OpenBoardroomAsk): Notice {
  if (ask.question !== undefined) return questionNotice(ask, ask.question);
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
    .prepare(`SELECT kind FROM events WHERE kind IN (?, ?) AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') = ? ORDER BY rowid DESC LIMIT 1`)
    .get(POSTED_KIND, RETRY_KIND, ask.id, ask.version);
  return row?.['kind'] === POSTED_KIND;
}

function postedOptions(db: DatabaseSync, askId: string, version: number): string[] {
  const row = db
    .prepare(`SELECT json_extract(payload, '$.options') AS options FROM events WHERE kind = ? AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') = ? ORDER BY rowid DESC LIMIT 1`)
    .get(POSTED_KIND, askId, version);
  const options: unknown = JSON.parse(String(row?.['options'] ?? '[]'));
  return Array.isArray(options) ? options.map(String) : [];
}

function earlierPostedVersions(db: DatabaseSync, ask: OpenBoardroomAsk): number[] {
  const rows = db
    .prepare(`SELECT DISTINCT json_extract(payload, '$.version') AS version FROM events WHERE kind = ? AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') < ?`)
    .all(POSTED_KIND, ask.id, ask.version);
  return rows.map((row) => Number(row['version']));
}

export interface AskPostDeps {
  ownerTelegramId: number;
  db: DatabaseSync;
  redactor: Redactor;
  asks: WorkbenchAskClient;
  notifier: Pick<Notifier, 'notify' | 'editByRef'>;
  now: () => Date;
}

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

async function postAsk(deps: AskPostDeps, ask: OpenBoardroomAsk): Promise<boolean> {
  if ((await deps.notifier.notify(askNotice(ask))) === 'no_topic') return false;
  for (const version of earlierPostedVersions(deps.db, ask)) {
    await deps.notifier.editByRef(askRef(ask.id, version), (sentText) => `${sentText}\n\nReplaced by version ${ask.version}.`);
  }
  return true;
}

async function ensurePosted(deps: AskPostDeps, ask: OpenBoardroomAsk): Promise<boolean> {
  if (alreadyPosted(deps.db, ask)) return true;
  if (!(await postAsk(deps, ask))) return false;
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: POSTED_KIND, payload: { askId: ask.id, version: ask.version, options: ask.question?.options ?? [], effects: ask.question?.effects ?? [], ticket: ask.ticket ?? null } });
  return true;
}

export async function postOpenAsks(deps: AskPostDeps): Promise<void> {
  const unreported: string[] = [];
  for (const ask of await deps.asks.listOpenAsks()) {
    if (!(await ensurePosted(deps, ask))) {
      await remindNoTopic(deps);
      break;
    }
    if (ask.question === undefined) continue;
    await deps.asks.reportQuestionShown(ask.id, String(deps.ownerTelegramId)).catch((error: unknown) => {
      unreported.push(`${ask.id}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  if (unreported.length > 0) throw new Error(`question shown receipts failed: ${unreported.join('; ')}`);
}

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

export function createBoardroomAskRunner(deps: Omit<AskPostDeps, 'asks'> & { asks: WorkbenchAskClient | undefined }): JobRunner {
  return async () => {
    if (deps.asks === undefined) return { skipped: 'no_approve_token' };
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
  db: DatabaseSync;
  redactor: Redactor;
  asks: WorkbenchAskClient;
  ownerTelegramId: number;
}

function recordKevinGoAhead(deps: ApproveTapDeps, askId: string, version: number, optionIndex: number): void {
  const row = deps.db
    .prepare(`SELECT json_extract(payload, '$.ticket') AS ticket, json_extract(payload, '$.effects') AS effects FROM events WHERE kind = ? AND json_extract(payload, '$.askId') = ? AND json_extract(payload, '$.version') = ? ORDER BY rowid DESC LIMIT 1`)
    .get(POSTED_KIND, askId, version);
  const ticket = row?.['ticket'];
  const effects: unknown = JSON.parse(String(row?.['effects'] ?? '[]'));
  if (!Array.isArray(effects) || effects[optionIndex] !== 'proceed' || typeof ticket !== 'string') return;
  appendEvent(deps.db, deps.redactor, { actor: 'kevin', kind: 'ticket_decision', ticket, payload: { ticket, source: 'boardroom_answer', askId, result: 'go_ahead' } });
}

async function answerTapReply(deps: ApproveTapDeps, match: RegExpExecArray): Promise<string> {
  const askId = String(match[1]);
  const version = Number(match[2]);
  const answer = postedOptions(deps.db, askId, version)[Number(match[3])];
  if (answer === undefined) return CLOSED_QUESTION_TEXT;
  try {
    const outcome = await deps.asks.answerQuestion(askId, version, answer, String(deps.ownerTelegramId));
    if (outcome !== 'approved') return CLOSED_QUESTION_TEXT;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'boardroom_answer', message } });
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: RETRY_KIND, payload: { askId, version } });
    return UNRECORDED_ANSWER_TEXT;
  }
  recordKevinGoAhead(deps, askId, version, Number(match[3]));
  return `Recorded "${answer}" for ${askId}.`;
}

export async function approveTapReply(deps: ApproveTapDeps, data: string): Promise<string | undefined> {
  const answered = ANSWER_PATTERN.exec(data);
  if (answered !== null) return answerTapReply(deps, answered);
  const tap = parseApproveTap(data);
  if (tap === undefined) return undefined;
  const outcome = await deps.asks.approveAsk(tap.askId, tap.version, String(deps.ownerTelegramId));
  return outcome === 'approved' ? `Approved ${tap.askId}.` : REFUSED_TEXT;
}
