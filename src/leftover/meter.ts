import { spawn, type SpawnOptions } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isRecord } from '../errors.js';
import type { Reading } from './rule.js';

const METER_TIMEOUT_MS = 30_000;
const WINDOW_MINUTES = 300;
const WEEK_MINUTES = 10_080;
const READ_ID = 2;

function limitWindow(limits: Record<string, unknown>, key: string, minutes: number): { used: number; resetsAt: number } {
  const window = limits[key];
  if (!isRecord(window) || window['windowDurationMins'] !== minutes) throw new Error(`usage meter has no ${minutes}-minute window`);
  const { usedPercent, resetsAt } = window;
  if (typeof usedPercent !== 'number' || typeof resetsAt !== 'number') throw new Error('usage meter window is unreadable');
  return { used: usedPercent, resetsAt };
}

export function parseReading(result: unknown): Reading {
  if (!isRecord(result) || !isRecord(result['rateLimits'])) throw new Error('usage meter returned no limits');
  const limits = result['rateLimits'];
  const fiveHour = limitWindow(limits, 'primary', WINDOW_MINUTES);
  const week = limitWindow(limits, 'secondary', WEEK_MINUTES);
  const credits = limits['credits'];
  return {
    windowUsed: fiveHour.used,
    windowResetsAt: fiveHour.resetsAt,
    weekUsed: week.used,
    weekResetsAt: week.resetsAt,
    usageAllowed: result['ordinaryUsageAllowed'] === true,
    hasCredits: !isRecord(credits) || credits['hasCredits'] !== false,
  };
}

function answerFrom(line: string): { result: unknown } | undefined {
  const message: unknown = JSON.parse(line);
  if (!isRecord(message) || message['id'] !== READ_ID) return undefined;
  if (message['error'] !== undefined) throw new Error('usage meter refused the read; is the Codex sign-in still valid?');
  return { result: message['result'] };
}

export async function readMeter(codex: string, options: SpawnOptions): Promise<Reading> {
  const server = spawn(codex, ['app-server'], { ...options, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(METER_TIMEOUT_MS), killSignal: 'SIGKILL' });
  const failed = new Promise<never>((_resolve, reject) => server.once('error', reject));
  const { stdin, stdout } = server;
  if (stdin === null || stdout === null) throw new Error('usage meter has no pipes');
  stdin.once('error', () => server.kill());
  const send = (message: object): boolean => stdin.write(`${JSON.stringify(message)}\n`);
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'leftover-burn', version: '1' } } });
  send({ method: 'initialized' });
  send({ id: READ_ID, method: 'account/rateLimits/read' });
  const answered = async (): Promise<Reading> => {
    for await (const line of createInterface({ input: stdout })) {
      const answer = answerFrom(line);
      if (answer !== undefined) return parseReading(answer.result);
    }
    throw new Error('usage meter closed without an answer');
  };
  try {
    return await Promise.race([answered(), failed]);
  } finally {
    server.kill();
  }
}
