import type { Notice, NotifyResult } from '../messaging/notifier.js';
import type { TurnContext } from './turn-context.js';

export interface LeonNotify {
  notify: (notice: Notice) => Promise<NotifyResult>;
  noticesIn: (messageId: number) => number;
}

interface KevinTurnNotices {
  messageId: number;
  count: number;
}

export function createLeonNotify(turn: Pick<TurnContext, 'current' | 'isCallerTurnRunning'>, send: (notice: Notice) => Promise<NotifyResult>): LeonNotify {
  let latest: KevinTurnNotices | undefined;
  return {
    notify: (notice) => {
      const current = turn.current();
      if (current.kind === 'kevin_telegram' && turn.isCallerTurnRunning()) latest = latest?.messageId === current.messageId ? { messageId: current.messageId, count: latest.count + 1 } : { messageId: current.messageId, count: 1 };
      return send({ ...notice, fromModel: true });
    },
    noticesIn: (messageId) => (latest?.messageId === messageId ? latest.count : 0),
  };
}
