/**
 * Who started the Leon turn that is running now. Tools that create authority (create_directive)
 * read the origin from here, never from their own input, so text Leon reads cannot claim to be Kevin.
 */
export type TurnOrigin =
  | { kind: 'kevin_telegram'; messageId: number; text: string }
  | { kind: 'system' };

const SYSTEM_ORIGIN: TurnOrigin = { kind: 'system' };

/**
 * Holds the current turn's origin. Leon runs one turn at a time (createLeon serialises handle), so a
 * single slot is enough; begin() throws if a turn is already open. Outside a turn current() is
 * `system`, so a tool call that outlives its turn (e.g. after a timeout) gets no Kevin authority.
 */
export class TurnContext {
  private origin: TurnOrigin | undefined;

  begin(origin: TurnOrigin): void {
    if (this.origin !== undefined) throw new Error('a Leon turn is already in progress');
    this.origin = origin;
  }

  end(): void {
    this.origin = undefined;
  }

  current(): TurnOrigin {
    return this.origin ?? SYSTEM_ORIGIN;
  }
}
