import type { DatabaseSync } from 'node:sqlite';
import type { NoticeButton } from './notifier.js';

/**
 * ask_kevin options become inline buttons. Each button's callback_data names the `ask` event and the
 * option's index (`ask:<eventId>:<index>`), so a tap is resolved from Bullpen's own record of the
 * question, never from text Telegram sends back.
 */

const ASK_PREFIX = 'ask';
const TAP_PATTERN = /^ask:(\d+):(\d+)$/;

export function askButtons(askEventId: number, options: readonly string[]): NoticeButton[] {
  return options.map((label, index) => ({ label, data: `${ASK_PREFIX}:${askEventId}:${index}` }));
}

function storedAsk(db: DatabaseSync, eventId: number): { question: string; options: string[] } | undefined {
  const row = db.prepare("SELECT payload FROM events WHERE id = ? AND kind = 'ask'").get(eventId);
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const question = (payload as Record<string, unknown>)['question'];
  const options = (payload as Record<string, unknown>)['options'];
  if (typeof question !== 'string' || !Array.isArray(options)) return undefined;
  return { question, options: options.map(String) };
}

/**
 * The message a tap stands for, or undefined if the data names no stored option. It starts with
 * "Kevin tapped", so it can never be read as an owner command such as /approve.
 */
export function askTapText(db: DatabaseSync, data: string): string | undefined {
  const match = TAP_PATTERN.exec(data);
  if (match === null) return undefined;
  const ask = storedAsk(db, Number(match[1]));
  const option = ask?.options[Number(match[2])];
  if (ask === undefined || option === undefined) return undefined;
  return `Kevin tapped "${option}" in answer to your question: ${ask.question}`;
}
