/** Where news about a prototype goes: its own bot once botkit has one connected, otherwise Leon's chat. */
import type { DatabaseSync } from 'node:sqlite';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import { findPrototype, queuePrototypeMessage } from '../store/prototypes.js';

export interface DeliverDeps {
  db: DatabaseSync;
  notify: (notice: Notice) => Promise<NotifyResult>;
  now: () => Date;
}

export async function deliverPrototypeNews(deps: DeliverDeps, name: string, text: string, ref: string): Promise<void> {
  if (findPrototype(deps.db, name)?.botStatus === 'connected') {
    queuePrototypeMessage(deps.db, name, text, deps.now());
    return;
  }
  await deps.notify({ kind: 'prototype_news', message: 'prototype.news', text, ref, noLinkPreview: true });
}
