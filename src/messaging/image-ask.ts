import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { answeredAsk, earlierAnswerLine } from '../leon/repeat-ask.js';
import { askNoticeRef, planTicketAsk } from '../leon/ticket-decisions.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { askButtons } from './ask-buttons.js';
import type { Notice, NotifyResult } from './notifier.js';

/**
 * BULLPEN-122: a question with screenshots. The images go to the ticket's project topic as one album
 * (sendMediaGroup), then the question with one button per option plus "None of these", whose tap asks Kevin to reply
 * to the question in his own words. The question is an ordinary ticket ask (ticket-decisions.ts): Kevin's tap or reply
 * is recorded on the ticket as a comment and, when it resolves the blocker, moves the ticket on, all in code.
 *
 * The images were read by Bullpen from the run's own worktree and checked (choice-images.ts); the question and labels
 * pass the same redaction and plain-words doors as any notice.
 */

export const NONE_OF_THESE = 'None of these';
export const MIN_ASK_IMAGES = 2;
export const MAX_ASK_IMAGES = 10;
const ACTOR = 'bullpen';

export interface ImageQuestion {
  ticket: string;
  question: string;
  options: readonly string[];
  images: readonly Uint8Array[];
}

export interface ImageAskDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: Pick<WorkbenchClient, 'getTicketState'>;
  now: () => Date;
  notify: (notice: Notice) => Promise<NotifyResult>;
  /** Sends the album to the project's topic (or Kevin's private chat when the group is not set up). */
  sendPhotos: (caption: string, photos: readonly Uint8Array[], topic: string) => Promise<void>;
}

/** Asks the question; returns what happened in one line (for the run's events). Throws when Telegram fails. */
export async function askWithImages(deps: ImageAskDeps, input: ImageQuestion): Promise<string> {
  if (input.images.length < MIN_ASK_IMAGES || input.images.length > MAX_ASK_IMAGES) return `not sent: ${input.images.length} images (${MIN_ASK_IMAGES} to ${MAX_ASK_IMAGES} are sent as an album)`;
  const options = [...input.options.filter((option) => option.trim().toLowerCase() !== NONE_OF_THESE.toLowerCase()), NONE_OF_THESE];
  const planned = await planTicketAsk(deps, input.ticket, input.question, options, [NONE_OF_THESE], { kind: 'system' });
  if (!planned.ok) return planned.reason;
  const { question, ticket, project } = planned.plan;
  // BULLPEN-200: Kevin already picked one of these designs for this ticket (the same pictures, his pick still offered):
  // show his answer, never ask him again. New pictures are a new question, whatever their labels.
  const album = albumDigest(input.images);
  const offered = new Set(options.map(sameOption));
  const earlier = answeredAsk(deps.db, deps.now(), ticket, (asked, answer) => asked['album'] === album && sameOption(answer) !== sameOption(NONE_OF_THESE) && offered.has(sameOption(answer)));
  if (earlier !== undefined) return `not sent: ${earlierAnswerLine(ticket, earlier)}; build that design`;
  // Screenshots cannot wait for the morning brief (it carries no pictures): they always go now.
  const { deferred: _deferred, ...payload } = planned.plan.payload;
  // The album first: when it fails, no question is open that Kevin never saw.
  await deps.sendPhotos(`Pictures for the question below (1 to ${input.images.length}).`, input.images, project);
  // Logged before the question: its buttons name this event.
  const askId = appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'ask', ticket, project, payload: { question, options, images: input.images.length, album, ...payload } });
  let result: NotifyResult;
  try {
    // BULLPEN-174: its pictures are already out, so the question goes with them, past Kevin's decision queue.
    result = await deps.notify({ kind: 'question', text: question, buttons: askButtons(askId, options), ref: askNoticeRef(askId), topic: project, bypassQueue: 'with_pictures' });
  } catch (error) {
    withdraw(deps, askId, ticket, 'not_sent');
    throw error;
  }
  // A queued question is still delivered (in order, once Telegram recovers); anything else never reaches Kevin.
  if (result !== 'sent' && result !== 'queued') {
    withdraw(deps, askId, ticket, result);
    return `not sent: the question was ${result}`;
  }
  return `${result === 'sent' ? 'asked' : 'queued'} (ask ${askId}) for ${project}'s topic with ${input.images.length} pictures`;
}

/** BULLPEN-200: the pictures' fingerprint, in order, so the same album asked again is known. */
function albumDigest(images: readonly Uint8Array[]): string {
  const hash = createHash('sha256');
  for (const image of images) hash.update(createHash('sha256').update(image).digest());
  return hash.digest('hex');
}

function sameOption(label: string): string {
  return label.trim().toLowerCase();
}

/** Closes an ask Kevin never saw, so it cannot take his later typed answers (isAnswered reads this event). */
function withdraw(deps: ImageAskDeps, askEventId: number, ticket: string, result: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'ticket_decision', ticket, payload: { askEventId, ticket, source: 'bullpen', result, reason: 'the question did not reach Kevin' } });
}

/** True when the tap is on an image question's "None of these": Kevin then replies with his own words instead. */
export function isNoneOfTheseTap(db: DatabaseSync, askEventId: number, optionIndex: number): boolean {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(askEventId);
  if (row === undefined) return false;
  const payload = JSON.parse(String(row['payload'])) as { options?: unknown; images?: unknown };
  return typeof payload.images === 'number' && Array.isArray(payload.options) && payload.options[optionIndex] === NONE_OF_THESE;
}
