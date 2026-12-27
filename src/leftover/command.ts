import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { isSwitchedOff, setSwitchedOff } from './store.js';

const PATTERN = /^\/chatgpt(?: (.+))?$/;
const KEVIN_ACTOR = 'kevin';
const SYNTAX_REPLY = 'Type exactly /chatgpt, /chatgpt on or /chatgpt off.';

function status(db: DatabaseSync): string {
  return isSwitchedOff(db)
    ? 'The leftover ChatGPT job is off. Nothing is sent to ChatGPT.'
    : 'The leftover ChatGPT job is on. It works on labelled tickets when weekly allowance would otherwise go unused, or at once on tickets also labelled chatgpt-now.';
}

export function handleChatgptCommand(db: DatabaseSync, redactor: Redactor, text: string, now: Date): string | undefined {
  const command = PATTERN.exec(text);
  if (command === null) return undefined;
  const setting = command[1];
  if (setting === undefined) return status(db);
  if (setting !== 'on' && setting !== 'off') return SYNTAX_REPLY;
  setSwitchedOff(db, setting === 'off', now);
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: 'chatgpt', new: setting } });
  return status(db);
}
