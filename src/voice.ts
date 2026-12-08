/**
 * BULLPEN-88: turns Kevin's voice message into the same owner message a typed one makes, marked `voice`. The audio
 * is only ever held in memory. Neither the audio nor the transcript is logged here.
 */
import { isRecord } from './errors.js';
import type { Notice, NotifyResult } from './messaging/notifier.js';
import type { OwnerMessage, OwnerVoice } from './telegram.js';

/** The speech-to-text service's own limit. */
export const MAX_VOICE_BYTES = 5 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 400_000;
export const VOICE_FAILED_REPLY = "I couldn't turn that voice message into text. Please type it.";
export const VOICE_EMPTY_REPLY = "I didn't hear any words in that one. Try again, or type it.";

export interface VoiceDeps {
  download: (fileId: string, maxBytes: number) => Promise<Uint8Array>;
  /** Base URL of the speech-to-text service. */
  sttUrl: string;
  fetch: typeof fetch;
  notify: (notice: Notice) => Promise<NotifyResult>;
  route: (message: OwnerMessage) => Promise<void>;
  logFailure: (message: string) => void;
}

async function transcribe(deps: VoiceDeps, audio: Uint8Array): Promise<string> {
  const response = await deps.fetch(`${deps.sttUrl}/v1/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/ogg' },
    body: Buffer.from(audio),
    signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`speech-to-text answered HTTP ${response.status}`);
  // Never the parse error itself: its message quotes the start of the body, which can be the transcript.
  const body: unknown = await response.json().catch(() => {
    throw new Error('speech-to-text answered something that is not JSON');
  });
  const text = isRecord(body) ? body['text'] : undefined;
  if (typeof text !== 'string') throw new Error('speech-to-text answered without text');
  return text.trim();
}

export function createVoiceHandler(deps: VoiceDeps): (voice: OwnerVoice) => Promise<void> {
  return async (voice) => {
    let text: string;
    try {
      text = await transcribe(deps, await deps.download(voice.fileId, MAX_VOICE_BYTES));
    } catch (error) {
      deps.logFailure(error instanceof Error ? error.message : String(error));
      await deps.notify({ kind: 'command_reply', text: VOICE_FAILED_REPLY });
      return;
    }
    if (text === '') {
      await deps.notify({ kind: 'command_reply', text: VOICE_EMPTY_REPLY });
      return;
    }
    // BULLPEN-95: someone else's words are not echoed back; they get the capture's one-line reply.
    const forwarded = voice.forwarded === true;
    if (!forwarded) await deps.notify({ kind: 'command_reply', text: `Heard: ${text}` });
    await deps.route({ text, messageId: voice.messageId, voice: true, ...(forwarded ? { forwarded } : {}) });
  };
}
