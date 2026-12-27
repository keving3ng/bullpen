import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { FIVE_HOUR_MODES, readPlanSettings, writeFiveHourMode, writeWeekShare } from './usage/plan-settings.js';

const PLAN_PATTERN = /^\/plan(?: (.+))?$/;
const FIVE_HOUR_PATTERN = /^fivehour (auto|on|off)$/;
const WEEK_SHARE_PATTERN = /^weekshare (auto|[1-9]\d?|100)$/;
const PERCENT = 100;
const KEVIN_ACTOR = 'kevin';
export const PLAN_COMMAND_WORD = 'plan';
export const PLAN_SYNTAX_REPLY = 'Type exactly /plan, /plan fivehour auto|on|off, or /plan weekshare <1 to 100>|auto.';
const FIVE_HOUR_TEXT = {
  auto: 'follows what Claude reports',
  on: 'is always expected',
  off: 'is ignored',
};

export function planStatus(db: DatabaseSync): string {
  const { fiveHour, weekShare } = readPlanSettings(db);
  return `The five-hour limit ${FIVE_HOUR_TEXT[fiveHour]} (${fiveHour}). A full five-hour block counts as ${Math.round(weekShare * PERCENT)}% of the week.`;
}

function applySetting(db: DatabaseSync, setting: string): boolean {
  const mode = FIVE_HOUR_MODES.find((candidate) => candidate === FIVE_HOUR_PATTERN.exec(setting)?.[1]);
  if (mode !== undefined) {
    writeFiveHourMode(db, mode);
    return true;
  }
  const share = WEEK_SHARE_PATTERN.exec(setting)?.[1];
  if (share === undefined) return false;
  writeWeekShare(db, share === 'auto' ? undefined : Number(share) / PERCENT);
  return true;
}

export function handlePlanCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  const command = PLAN_PATTERN.exec(text);
  if (command === null) return undefined;
  const setting = command[1];
  if (setting === undefined) return planStatus(db);
  if (!applySetting(db, setting)) return PLAN_SYNTAX_REPLY;
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', payload: { command: PLAN_COMMAND_WORD, new: setting } });
  return planStatus(db);
}
