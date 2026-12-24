import { AsyncLocalStorage } from 'node:async_hooks';

/** BULLPEN-456: what Kevin's answer was about and said, resolved in code before it is recorded (kevin-answer.ts). */
export interface AnsweredQuestion {
  /** The tickets the answer is about. It counts for no other. */
  tickets: readonly string[];
  /** The option he chose; undefined when his words picked none. */
  option?: string;
  /** What the chosen option closes the ticket as. */
  closes?: 'done' | 'cancelled';
  /** A typed yes with no stored question behind it. */
  unasked?: true;
  /** He declined, or his answer picked nothing: it records no directive. */
  declined?: true;
  /** He said no or wait (not merely picked nothing): nothing on these tickets starts in this turn. */
  no?: true;
  /** This tap is the button of a usage-limit offer that starts its tickets. */
  grant?: true;
}

/**
 * Who started the Leon turn that is running now. Tools that create authority (create_directive)
 * read the origin from here, never from their own input, so text Leon reads cannot claim to be Kevin.
 */
export type TurnOrigin =
  | { kind: 'kevin_telegram'; messageId: number; text: string; tapped?: boolean; /** BULLPEN-198: Kevin's tapped answer to a question that offered "Add to the queue", "Start now" and "Not now" (askOutsideAnswer). */ outsideAnswer?: string; /** BULLPEN-456: set when the message is an answer (a tap, a yes or no, an option); it limits what the turn may do. */ answered?: AnsweredQuestion; voice?: boolean; /** BULLPEN-149: the newest event id when the message was received (set by Leon's handle(), before it queues for a turn). */ receivedAfterEvent?: number }
  | { kind: 'system' }
  | { kind: 'heartbeat' }
  | { kind: 'job'; jobId: number; directiveId: number | undefined };

/** BULLPEN-88: Kevin's own turn from typed text or a button: not a voice transcript, which may be misheard. */
export function isTypedByKevin(origin: TurnOrigin): boolean {
  return origin.kind === 'kevin_telegram' && origin.voice !== true;
}

const SYSTEM_ORIGIN: TurnOrigin = { kind: 'system' };

/**
 * Holds the current turn's origin. Leon runs one turn at a time (createLeon serialises handle), so a
 * single slot is enough; begin() throws if a turn is already open. Outside a turn current() is
 * `system`, so a tool call that outlives its turn (e.g. after a timeout) gets no Kevin authority.
 */
export class TurnContext {
  private origin: TurnOrigin | undefined;
  /** Increases at every begin(); identifies the open turn so stale tool calls can be refused. */
  private generation = 0;
  private beganAt: Date | undefined;
  private readonly callerTurn = new AsyncLocalStorage<number>();

  /** Opens a turn and returns its generation. */
  begin(origin: TurnOrigin): number {
    if (this.origin !== undefined) throw new Error('a Leon turn is already in progress');
    this.generation += 1;
    this.origin = origin;
    this.beganAt = new Date();
    return this.generation;
  }

  end(): void {
    this.origin = undefined;
  }

  /** True while any turn is open (Leon is working). */
  isOpen(): boolean {
    return this.origin !== undefined;
  }

  /** True only while the turn that begin() numbered `generation` is still open. */
  isCurrent(generation: number): boolean {
    return this.origin !== undefined && this.generation === generation;
  }

  /** When the open turn began (Kevin's message was received); undefined outside a turn. */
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
