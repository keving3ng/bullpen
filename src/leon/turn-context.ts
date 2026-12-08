/**
 * Who started the Leon turn that is running now. Tools that create authority (create_directive)
 * read the origin from here, never from their own input, so text Leon reads cannot claim to be Kevin.
 */
export type TurnOrigin =
  | { kind: 'kevin_telegram'; messageId: number; text: string; tapped?: boolean; voice?: boolean; forwarded?: boolean }
  | { kind: 'system' }
  | { kind: 'heartbeat' }
  | { kind: 'job'; jobId: number; directiveId: number | undefined };

/**
 * Why a message Kevin sent is not his own typed words: a voice transcript may be misheard (BULLPEN-88), and a
 * forwarded message is someone else's text (BULLPEN-92). Undefined for typed text, taps and every other origin.
 */
export function untypedSource(origin: TurnOrigin): 'voice' | 'forwarded' | undefined {
  if (origin.kind !== 'kevin_telegram') return undefined;
  if (origin.forwarded === true) return 'forwarded';
  return origin.voice === true ? 'voice' : undefined;
}

/** Kevin's own turn from typed text or a button. */
export function isTypedByKevin(origin: TurnOrigin): boolean {
  return origin.kind === 'kevin_telegram' && untypedSource(origin) === undefined;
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

  /** Opens a turn and returns its generation. */
  begin(origin: TurnOrigin): number {
    if (this.origin !== undefined) throw new Error('a Leon turn is already in progress');
    this.generation += 1;
    this.origin = origin;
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

  current(): TurnOrigin {
    return this.origin ?? SYSTEM_ORIGIN;
  }
}
