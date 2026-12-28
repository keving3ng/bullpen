import type { DatabaseSync } from 'node:sqlite';
import { median } from '../history/flow.js';
import { ticketUsageRows } from '../usage/usage-rows.js';
import type { ModelTokens, UsageRow } from '../usage/usage-rows.js';

export const MODEL_STATS_DAYS = 14;
const MIN_SAMPLE = 20;
const DAY_MS = 86_400_000;
const MS_PER_MINUTE = 60_000;
const DECIMALS_FACTOR = 100;
const SMALL_MAX_COMPLEXITY = 3;
const MEDIUM_MAX_COMPLEXITY = 5;
const SIZES = ['small', 'medium', 'large', 'unrated'] as const;

type Size = (typeof SIZES)[number];

export interface Measure {
  value: number | null;
  n: number;
  smallSample: boolean;
}

export interface ModelStatsRow {
  model: string;
  size: Size;
  finished: number;
  newTokens: Measure;
  minutes: Measure;
  costUsd: Measure;
  finishedShare: Measure;
  retryShare: Measure;
}

export interface ModelStats {
  days: number;
  minSample: number;
  rows: ModelStatsRow[];
}

interface Choice {
  model: string;
  size: Size;
  chosenAt: string;
}

interface Attempts {
  running: boolean;
  finished: boolean;
  retried: boolean;
  minutes: number;
}

interface ModelShares {
  newTokens: Map<string, number>;
  costUsd: Map<string, number>;
}

type TriedTicket = Attempts & Choice & { shares: ModelShares };

function sizeOf(complexity: unknown): Size {
  if (typeof complexity !== 'number') return 'unrated';
  if (complexity <= SMALL_MAX_COMPLEXITY) return 'small';
  return complexity <= MEDIUM_MAX_COMPLEXITY ? 'medium' : 'large';
}

function firstChoices(db: DatabaseSync): Map<string, Choice> {
  const rows = db.prepare(`SELECT ticket, ts, json_extract(payload, '$.model') AS model, json_extract(payload, '$.complexity') AS complexity
    FROM events WHERE kind = 'model_choice' AND ticket IS NOT NULL AND json_valid(payload) ORDER BY id`).all();
  const choices = new Map<string, Choice>();
  for (const row of rows) {
    const ticket = String(row['ticket']);
    const first = choices.get(ticket);
    if (first === undefined) choices.set(ticket, { model: String(row['model']), size: sizeOf(row['complexity']), chosenAt: String(row['ts']) });
    else if (first.size === 'unrated') first.size = sizeOf(row['complexity']);
  }
  return choices;
}

function attemptsByTicket(db: DatabaseSync): Map<string, Attempts> {
  const rows = db.prepare('SELECT ticket, started_at, ended_at, outcome, retry_model FROM runs ORDER BY started_at, rowid').all();
  const tickets = new Map<string, Attempts>();
  for (const row of rows) {
    const ticket = String(row['ticket']);
    const sofar = tickets.get(ticket) ?? { running: false, finished: false, retried: false, minutes: 0 };
    const ended = row['ended_at'];
    tickets.set(ticket, {
      running: sofar.running || ended === null,
      finished: sofar.finished || row['outcome'] === 'done',
      retried: sofar.retried || sofar.finished || row['retry_model'] !== null,
      minutes: sofar.minutes + (ended === null ? 0 : (Date.parse(String(ended)) - Date.parse(String(row['started_at']))) / MS_PER_MINUTE),
    });
  }
  return tickets;
}

function newTokensOf(tokens: ModelTokens): number | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = tokens;
  if (inputTokens === null || outputTokens === null || cacheReadTokens === null || cacheWriteTokens === null) return null;
  return inputTokens + outputTokens + cacheWriteTokens;
}

function addTo(totals: Map<string, number>, model: string, amount: number): void {
  totals.set(model, (totals.get(model) ?? 0) + amount);
}

function noShares(): ModelShares {
  return { newTokens: new Map(), costUsd: new Map() };
}

function spentByModel(row: UsageRow, chosen: string): Array<[string, number | null]> {
  if (row.modelUsage === null) return [[chosen, newTokensOf(row)]];
  return Object.entries(row.modelUsage).map(([model, tokens]) => [model, newTokensOf(tokens)]);
}

function sharesOf(rows: UsageRow[], firstModel: string): ModelShares {
  const attempts = rows.map((row) => {
    const chosen = row.chosenModel ?? firstModel;
    return { chosen, costUsd: row.estimatedCostUsd, spent: spentByModel(row, chosen) };
  });
  const shares = noShares();
  for (const [model, tokens] of attempts.flatMap((attempt) => attempt.spent)) {
    if (tokens === null) return noShares();
    addTo(shares.newTokens, model, tokens);
  }
  for (const { chosen, costUsd } of attempts) {
    if (costUsd === null) return noShares();
    addTo(shares.costUsd, chosen, costUsd);
  }
  return shares;
}

function triedTickets(db: DatabaseSync, now: Date): TriedTicket[] {
  const since = new Date(now.getTime() - MODEL_STATS_DAYS * DAY_MS).toISOString();
  const attempts = attemptsByTicket(db);
  const usage = new Map<string | null, UsageRow[]>();
  for (const row of ticketUsageRows(db, now, MODEL_STATS_DAYS)) usage.set(row.ticketId, [...(usage.get(row.ticketId) ?? []), row]);
  return [...firstChoices(db)].flatMap(([ticket, choice]) => {
    const tried = attempts.get(ticket);
    if (choice.chosenAt < since || tried === undefined || tried.running) return [];
    return [{ ...choice, ...tried, shares: sharesOf(usage.get(ticket) ?? [], choice.model) }];
  });
}

function rounded(value: number): number {
  return Math.round(value * DECIMALS_FACTOR) / DECIMALS_FACTOR;
}

function measureOf(value: number | null, n: number): Measure {
  return { value: value === null ? null : rounded(value), n, smallSample: n < MIN_SAMPLE };
}

function medianOf(values: number[]): Measure {
  return measureOf(values.length === 0 ? null : median(values), values.length);
}

function shareOf(matching: number, total: number): Measure {
  return measureOf(total === 0 ? null : matching / total, total);
}

function shareMedian(tickets: TriedTicket[], measure: keyof ModelShares, model: string): Measure {
  return medianOf(tickets.flatMap(({ shares }) => shares[measure].get(model) ?? []));
}

function rowOf(model: string, size: Size, sized: TriedTicket[]): ModelStatsRow {
  const tried = sized.filter((ticket) => ticket.model === model);
  const finished = tried.filter((ticket) => ticket.finished);
  const allFinished = sized.filter((ticket) => ticket.finished);
  return {
    model,
    size,
    finished: finished.length,
    newTokens: shareMedian(allFinished, 'newTokens', model),
    minutes: medianOf(finished.map((ticket) => ticket.minutes)),
    costUsd: shareMedian(allFinished, 'costUsd', model),
    finishedShare: shareOf(finished.length, tried.length),
    retryShare: shareOf(finished.filter((ticket) => ticket.retried).length, finished.length),
  };
}

function modelsOf(ticket: TriedTicket): string[] {
  return ticket.finished ? [ticket.model, ...ticket.shares.newTokens.keys(), ...ticket.shares.costUsd.keys()] : [ticket.model];
}

export function modelStats(db: DatabaseSync, now: Date): ModelStats {
  const tickets = triedTickets(db, now);
  const models = [...new Set(tickets.flatMap(modelsOf))].sort();
  const rows = models.flatMap((model) => SIZES.flatMap((size) => {
    const sized = tickets.filter((ticket) => ticket.size === size);
    return sized.some((ticket) => modelsOf(ticket).includes(model)) ? [rowOf(model, size, sized)] : [];
  }));
  return { days: MODEL_STATS_DAYS, minSample: MIN_SAMPLE, rows };
}
