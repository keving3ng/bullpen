import type { DatabaseSync } from 'node:sqlite';
import type { Leon } from './leon/agent.js';
import type { TurnOrigin } from './leon/turn-context.js';
import { deliverTurnReply } from './messaging/notifier.js';
import type { Notifier } from './messaging/notifier.js';
import { handleOwnerCommand } from './owner-commands.js';
import type { BlogPublisher } from './owner-commands.js';
import type { HoldCommandDeps } from './hold-command.js';
import type { Redactor } from './store/redact.js';
import type { OwnerMessage } from './telegram.js';
import type { WebCommandDeps } from './web-command.js';

export interface OwnerMessageRouterDeps {
  db: DatabaseSync;
  redactor: Redactor;
  leon: Pick<Leon, 'handle'>;
  notifier: Pick<Notifier, 'notify'>;
  /** Set only when BULLPEN_BLOG_PUBLISH_URL is: `/publish` then publishes after approving. */
  publishBlogPost?: BlogPublisher;
  /** BULLPEN_TZ, the clock and the Workbench ticket lookup, for `/hold`. */
  holds: HoldCommandDeps;
  /** BULLPEN_PUBLIC_URL and the clock, for `/web`. */
  web?: WebCommandDeps;
}

/**
 * Routes one of Kevin's Telegram messages (already past the owner gate) and sends the reply through
 * the notifier. Owner commands are answered by Bullpen and never reach Leon (a `command_reply`);
 * anything else is a Leon turn whose origin is this message (a `conversation_reply`).
 */
export function createOwnerMessageRouter(deps: OwnerMessageRouterDeps): (message: OwnerMessage) => Promise<void> {
  return async (message) => {
    const commandReply = await handleOwnerCommand(deps.db, deps.redactor, message.text, deps.publishBlogPost, deps.holds, deps.web);
    if (commandReply !== undefined) {
      await deps.notifier.notify({ kind: 'command_reply', text: commandReply });
      return;
    }
    const origin: TurnOrigin = { kind: 'kevin_telegram', messageId: message.messageId, text: message.text };
    await deliverTurnReply(deps.notifier, origin, await deps.leon.handle(message.text, origin));
  };
}
