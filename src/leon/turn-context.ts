import type { StartOffer } from '../messaging/ask-buttons.js';
import type { KevinWord } from './word-reply.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface AnsweredQuestion {
  tickets: readonly string[];
  option?: string;
  askEventId?: number;
  closes?: 'done' | 'cancelled';
  unasked?: true;
  declined?: true;
  no?: true;
  grant?: true;
  old?: true;
  word?: KevinWord;
  offer?: StartOffer;
}

export type OrderedAction = 'start' | 'queue' | 'release';

export interface UnansweredTicket {
  ticket: string;
  ordered?: OrderedAction;
}

export type TurnOrigin =
  | { kind: 'kevin_telegram'; messageId: number; text: string; tapped?: boolean; outsideAnswer?: string; answered?: AnsweredQuestion; unanswered?: readonly UnansweredTicket[]; voice?: boolean; forwarded?: boolean; sentAt?: string; receivedAfterEvent?: number }
  | { kind: 'system' }
  | { kind: 'heartbeat' }
  | { kind: 'job'; jobId: number; directiveId: number | undefined };

export function isTypedByKevin(origin: TurnOrigin): boolean {
  return origin.kind === 'kevin_telegram' && origin.voice !== true;
}

const SYSTEM_ORIGIN: TurnOrigin = { kind: 'system' };

export class TurnContext {
  private origin: TurnOrigin | undefined;
  private generation = 0;
  private beganAt: Date | undefined;
  private readonly atEnd = new Set<() => void>();
  private readonly callerTurn = new AsyncLocalStorage<number>();

  begin(origin: TurnOrigin): number {
    if (this.origin !== undefined) throw new Error('a Leon turn is already in progress');
    this.generation += 1;
    this.origin = origin;
    this.beganAt = new Date();
    return this.generation;
  }

  end(): void {
    this.origin = undefined;
    const callbacks = [...this.atEnd];
    this.atEnd.clear();
    for (const callback of callbacks) callback();
  }

  onEnd(callback: () => void): () => void {
    this.atEnd.add(callback);
    return () => void this.atEnd.delete(callback);
  }

  isOpen(): boolean {
    return this.origin !== undefined;
  }

  isCurrent(generation: number): boolean {
    return this.origin !== undefined && this.generation === generation;
  }

  startedAt(): Date | undefined {
    return this.origin === undefined ? undefined : this.beganAt;
  }

  runFor<T>(generation: number, work: () => T): T {
    return this.callerTurn.run(generation, work);
  }

  isCallerTurnRunning(): boolean {
    const caller = this.callerTurn.getStore();
    return caller === undefined || this.isCurrent(caller);
  }

  current(): TurnOrigin {
    return this.origin ?? SYSTEM_ORIGIN;
  }
}
