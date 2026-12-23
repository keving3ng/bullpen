import type { Notice, NotifyResult } from '../messaging/notifier.js';
import type { TurnContext } from './turn-context.js';

export interface LeonNotify {
  notify: (notice: Notice) => Promise<NotifyResult>;
  spokeIn: (messageId: number) => boolean;
}

export function createLeonNotify(turn: Pick<TurnContext, 'current'>, send: (notice: Notice) => Promise<NotifyResult>): LeonNotify {
  let notifiedMessageId: number | undefined;
  return {
    notify: (notice) => {
      const current = turn.current();
      if (current.kind === 'kevin_telegram') notifiedMessageId = current.messageId;
      return send(notice);
    },
    spokeIn: (messageId) => notifiedMessageId === messageId,
  };
}
