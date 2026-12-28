import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { answeredAsk, earlierAnswerLine } from '../leon/repeat-ask.js';
import { askNoticeRef, planTicketAsk, withdrawUnsentAsk } from '../leon/ticket-decisions.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { askButtons } from './ask-buttons.js';
import type { Notice, NotifyResult } from './notifier.js';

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
  sendPhotos: (caption: string, photos: readonly Uint8Array[], topic: string) => Promise<void>;
}

export async function askWithImages(deps: ImageAskDeps, input: ImageQuestion): Promise<string> {
  if (input.images.length < MIN_ASK_IMAGES || input.images.length > MAX_ASK_IMAGES) return `not sent: ${input.images.length} images (${MIN_ASK_IMAGES} to ${MAX_ASK_IMAGES} are sent as an album)`;
  const options = [...input.options.filter((option) => option.trim().toLowerCase() !== NONE_OF_THESE.toLowerCase()), NONE_OF_THESE];
  const planned = await planTicketAsk(deps, input.ticket, input.question, options, [NONE_OF_THESE], { kind: 'system' });
  if (!planned.ok) return planned.reason;
  const { question, ticket, project, options: offered } = planned.plan;
  const album = albumDigest(input.images);
  const designs = new Set(options.map(sameOption));
  const current = { ticket, fingerprint: planned.plan.fingerprint, blockerReason: deps.redactor.redact(planned.plan.blockerReason) };
  const asked = deps.redactor.redact(question);
  const earlier = answeredAsk(deps.db, deps.now(), current, (earlierAsk) => earlierAsk['question'] === asked, (earlierAsk, answer) => earlierAsk['question'] === asked && earlierAsk['album'] === album && sameOption(answer) !== sameOption(NONE_OF_THESE) && designs.has(sameOption(answer)));
  if (earlier !== undefined) return `not sent: ${earlierAnswerLine(ticket, earlier)}; build that design`;
  const { deferred: _deferred, ...payload } = planned.plan.payload;
  await deps.sendPhotos(`Pictures for the question below (1 to ${input.images.length}).`, input.images, project);
  const askId = appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'ask', ticket, project, payload: { question, options: offered, images: input.images.length, album, ...payload } });
  let result: NotifyResult;
  try {
    result = await deps.notify({ kind: 'question', text: question, buttons: askButtons(askId, offered), ref: askNoticeRef(askId), topic: project, bypassQueue: 'with_pictures' });
  } catch (error) {
    withdrawUnsentAsk(deps.db, deps.redactor, askId, ticket, 'not_sent');
    throw error;
  }
  if (result !== 'sent' && result !== 'queued') {
    withdrawUnsentAsk(deps.db, deps.redactor, askId, ticket, result);
    return `not sent: the question was ${result}`;
  }
  return `${result === 'sent' ? 'asked' : 'queued'} (ask ${askId}) for ${project}'s topic with ${input.images.length} pictures`;
}

function albumDigest(images: readonly Uint8Array[]): string {
  const hash = createHash('sha256');
  for (const image of images) hash.update(createHash('sha256').update(image).digest());
  return hash.digest('hex');
}

function sameOption(label: string): string {
  return label.trim().toLowerCase();
}

export function isNoneOfTheseTap(db: DatabaseSync, askEventId: number, optionIndex: number): boolean {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(askEventId);
  if (row === undefined) return false;
  const payload = JSON.parse(String(row['payload'])) as { options?: unknown; images?: unknown };
  return typeof payload.images === 'number' && Array.isArray(payload.options) && payload.options[optionIndex] === NONE_OF_THESE;
}
