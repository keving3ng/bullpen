import type { DatabaseSync } from 'node:sqlite';
import type { Leon } from './leon/agent.js';
import { handleOwnerCommand } from './owner-commands.js';
import type { Redactor } from './store/redact.js';
import type { OwnerMessage } from './telegram.js';

export interface OwnerMessageRouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  leon: Pick<Leon, 'handle'>;
}

/**
 * Routes one of Kevin's Telegram messages (already past the owner gate) and returns the reply.
 * `/approve <id>` and `/revoke <id>` are answered by Bullpen and never reach Leon; anything else is a
 * Leon turn whose origin is this message.
 */
export function createOwnerMessageRouter(deps: OwnerMessageRouterDeps): (message: OwnerMessage) => Promise<string> {
  return async (message) => {
    const commandReply = handleOwnerCommand(deps.db, deps.redactor, message.text);
    if (commandReply !== undefined) return commandReply;
    return deps.leon.handle(message.text, { kind: 'kevin_telegram', messageId: message.messageId, text: message.text });
  };
}
