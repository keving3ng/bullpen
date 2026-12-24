import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import { SerialQueue } from '../async.js';
import type { NoticeButton, Notifier } from './notifier.js';
import { NO_REPLY } from './notifier.js';
import { isWithdrawnButton } from './withdrawn-buttons.js';

/**
 * BULLPEN-183: a question series (ask_kevin_series) is one Telegram message that steps through its questions. Each
 * button names the series' `ask` event, the step it was shown at and the option (`aqs:<eventId>:<step>:<option>`, or
 * `back`), so a tap is resolved from Bullpen's own record and a stale or doubled tap does nothing. Code edits the message
 * to the next step, then into a one-line summary, and hands Leon all the answers in one message.
 */

export interface SeriesQuestion {
  question: string;
  options: string[];
}

/** `end`: Leon gets every answer in one message once the last is tapped. `each`: one message per answer. */
export type SeriesDelivery = 'end' | 'each';

export interface StoredSeries {
  eventId: number;
  title: string | undefined;
  questions: SeriesQuestion[];
  deliver: SeriesDelivery;
}

const SERIES_PREFIX = 'aqs';
const TAP_PATTERN = /^aqs:(\d+):(\d+):(\d+|back)$/;
const BACK = 'back';
const BACK_LABEL = '← Back';
const SERIES_TAP_COMMAND = 'series_tap';
const KEVIN_ACTOR = 'kevin';
const BULLPEN_ACTOR = 'bullpen';

/** True for a series button: Telegram leaves its buttons alone on a tap, since code edits the message to the next step. */
export function isSeriesTap(data: string): boolean {
  return TAP_PATTERN.test(data);
}

/** The buttons of step `step`: its options, then Back from the second step on. */
export function seriesButtons(eventId: number, step: number, options: readonly string[]): NoticeButton[] {
  const buttons = options.map((label, index) => ({ label, data: `${SERIES_PREFIX}:${eventId}:${step}:${index}` }));
  return step === 0 ? buttons : [...buttons, { label: BACK_LABEL, data: `${SERIES_PREFIX}:${eventId}:${step}:${BACK}` }];
}

/** The message at step `answers.length`: header with progress, the answers so far, then the question. */
export function seriesStepText(series: Pick<StoredSeries, 'title' | 'questions'>, answers: readonly string[]): string {
  const step = answers.length;
  const progress = `${step + 1} of ${series.questions.length}`;
  const header = series.title === undefined ? `Question ${progress}` : `${series.title} · ${progress}`;
  const done = answers.map((answer, index) => `✓ ${series.questions[index]?.question ?? ''} ${answer}`);
  return [header, ...done, series.questions[step]?.question ?? ''].join('\n');
}

/** The finished message: one line with every answer. */
export function seriesSummaryText(series: Pick<StoredSeries, 'title'>, answers: readonly string[]): string {
  return `✓ ${series.title ?? 'Answered'}: ${answers.join(' · ')}`;
}

export function storedSeries(db: DatabaseSync, eventId: number): StoredSeries | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  if (row === undefined) return undefined;
  const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
  const raw = payload['series'];
  if (!Array.isArray(raw)) return undefined;
  const questions = raw.map((entry: unknown) => {
    const record = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    return { question: String(record['question'] ?? ''), options: Array.isArray(record['options']) ? record['options'].map(String) : [] };
  });
  const title = typeof payload['title'] === 'string' ? payload['title'] : undefined;
  return { eventId, title, questions, deliver: payload['deliver'] === 'each' ? 'each' : 'end' };
}

/** Kevin's answers so far, replayed from the accepted taps (a Back drops the last one). */
export function seriesAnswers(db: DatabaseSync, series: StoredSeries): string[] {
  const rows = db
    .prepare("SELECT payload FROM events WHERE kind = 'answer' AND json_extract(payload, '$.command') = ? AND json_extract(payload, '$.askEventId') = ? ORDER BY id")
    .all(SERIES_TAP_COMMAND, series.eventId);
  const answers: string[] = [];
  for (const row of rows) {
    const option = (JSON.parse(String(row['payload'])) as Record<string, unknown>)['option'];
    if (option === BACK) answers.pop();
    else answers.push(String(option));
  }
  return answers;
}

export interface SeriesTapDeps {
  db: DatabaseSync;
  redactor: Redactor;
  notifier: Pick<Notifier, 'replace' | 'markAnswered'>;
  /** Hands Leon a message that stands for Kevin's taps (queued like his own messages). */
  deliver: (text: string, messageId: number, askTap: { eventId: number; optionIndex: number }) => void;
}

/** What Leon reads once answers are in: fenced (Leon wrote the questions), with the rule that a tap needs no acknowledgement. */
function answersText(series: StoredSeries, answers: readonly string[], event: 'finished' | 'one' | 'back'): string {
  const pairs = answers.map((answer, index) => ({ question: series.questions[index]?.question ?? '', answer }));
  const total = series.questions.length;
  const lead = {
    finished: `Kevin tapped his answers to all ${total} questions of your question series (ask ${series.eventId}). His message already shows them as a summary.`,
    one: `Kevin tapped his answer to question ${answers.length} of ${total} of your question series (ask ${series.eventId}); the rest are still on his screen.`,
    back: `Kevin tapped Back in your question series (ask ${series.eventId}): his answer to question ${answers.length + 1} of ${total} is withdrawn and he is choosing again. His answers that still stand are below.`,
  }[event];
  const rule = `Do not acknowledge or restate them: reply exactly ${NO_REPLY} unless you did something he should know about or need more from him.`;
  return `${lead} ${rule}\n${fenceUntrusted('leon', JSON.stringify(pairs))}`;
}

/**
 * Handles a tap on a series button: edits the message to the next step or the summary, records the tap, and hands Leon
 * the answers. A tap on a step that is no longer showing (a double tap, an old copy) is logged and does nothing more.
 * Returns false for data that is no series button.
 */
async function handleSeriesTap(deps: SeriesTapDeps, data: string, messageId: number): Promise<boolean> {
  const match = TAP_PATTERN.exec(data);
  if (match === null) return false;
  // A step of a withdrawn question: consumed, so nothing is recorded or delivered.
  if (isWithdrawnButton(deps.db, data)) return true;
  const series = storedSeries(deps.db, Number(match[1]));
  const step = Number(match[2]);
  const choice = match[3] ?? '';
  if (series === undefined) {
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', payload: { stage: 'series_tap', message: 'unknown series' } });
    return true;
  }
  const before = seriesAnswers(deps.db, series);
  const option = choice === BACK ? undefined : series.questions[step]?.options[Number(choice)];
  const finishedBefore = before.length >= series.questions.length;
  if (finishedBefore || step !== before.length || (choice === BACK ? step === 0 : option === undefined)) {
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'warn', payload: { stage: 'series_tap_stale', askEventId: series.eventId, step, choice } });
    return true;
  }
  const answers = choice === BACK ? before.slice(0, -1) : [...before, option ?? ''];
  const finished = answers.length === series.questions.length;
  const next = finished
    ? { text: seriesSummaryText(series, answers), buttons: [] }
    : { text: seriesStepText(series, answers), buttons: seriesButtons(series.eventId, answers.length, series.questions[answers.length]?.options ?? []) };
  let shown: number | undefined;
  try {
    shown = await deps.notifier.replace(messageId, next.text, next.buttons);
  } catch (cause) {
    appendEvent(deps.db, deps.redactor, { actor: BULLPEN_ACTOR, kind: 'error', payload: { stage: 'series_step', askEventId: series.eventId, message: cause instanceof Error ? cause.message : String(cause) } });
    // Before the last answer the tap is not recorded: the step still showing keeps working buttons, so Kevin taps again.
    if (!finished) return true;
  }
  // Recorded only once the next step shows (or, on the last answer, always: the answers are complete without the summary).
  appendEvent(deps.db, deps.redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: SERIES_TAP_COMMAND, askEventId: series.eventId, step, option: option ?? BACK } });
  const askTap = { eventId: series.eventId, optionIndex: choice === BACK ? -1 : Number(choice) };
  if (finished) {
    // BULLPEN-100/174: the series is answered only now: one decision-queue item, settled once.
    deps.notifier.markAnswered(shown ?? messageId);
    deps.deliver(answersText(series, answers, 'finished'), shown ?? messageId, askTap);
  } else if (series.deliver === 'each') {
    deps.deliver(answersText(series, answers, choice === BACK ? 'back' : 'one'), shown ?? messageId, askTap);
  }
  return true;
}

/**
 * The tap handler for series buttons. Taps are handled one at a time, so two taps on one step can never both pass the
 * stale check before either is recorded. Resolves false for data that is no series button.
 */
export function createSeriesTapHandler(deps: SeriesTapDeps): (data: string, messageId: number) => Promise<boolean> {
  const queue = new SerialQueue();
  return (data, messageId) => (TAP_PATTERN.test(data) ? queue.run(() => handleSeriesTap(deps, data, messageId)) : Promise.resolve(false));
}
