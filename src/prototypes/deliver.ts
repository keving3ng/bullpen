import type { DatabaseSync } from 'node:sqlite';
import type { Notice, NotifyResult } from '../messaging/notifier.js';
import { ackPrototypeMessages, findPrototype, queuePrototypeMessage } from '../store/prototypes.js';
import type { StrandedMessage } from '../store/prototypes.js';

export interface DeliverDeps {
  db: DatabaseSync;
  notify: (notice: Notice) => Promise<NotifyResult>;
  now: () => Date;
}

async function sendThroughLeon(deps: DeliverDeps, text: string, ref: string): Promise<void> {
  await deps.notify({ kind: 'prototype_news', message: 'prototype.news', text, ref, noLinkPreview: true });
}

export async function deliverPrototypeNews(deps: DeliverDeps, name: string, text: string, ref: string): Promise<void> {
  if (findPrototype(deps.db, name)?.botStatus === 'connected') {
    queuePrototypeMessage(deps.db, name, text, deps.now());
    return;
  }
  await sendThroughLeon(deps, text, ref);
}

export async function deliverStrandedMessage(deps: DeliverDeps, { id, name, text }: StrandedMessage): Promise<void> {
  await sendThroughLeon(deps, text.startsWith(name) ? text : `${name}: ${text}`, `prototype-message:${id}`);
  ackPrototypeMessages(deps.db, [id], deps.now());
}
