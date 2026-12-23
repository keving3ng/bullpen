export interface MessageRule {
  asksKevin: boolean;
}

export const MESSAGES = {
  'release.now_status': { asksKevin: false },
  'release.join_failed': { asksKevin: false },
  'release.unknown_blocked': { asksKevin: true },
  'release.unknown_untrusted': { asksKevin: false },
  'release.no_trusted_ticket': { asksKevin: true },
  'release.held': { asksKevin: false },
  'release.live': { asksKevin: false },
  'release.untrusted_left_open': { asksKevin: true },
  'release.close_failed': { asksKevin: true },
  'release.failed': { asksKevin: false },
  'self_deploy.resolved': { asksKevin: false },
  'self_deploy.retry_offer': { asksKevin: true },
  'pr.review_refused': { asksKevin: true },
  'deploy.paused': { asksKevin: false },
  'push_health.unhealthy': { asksKevin: false },
  'healer.gave_up': { asksKevin: false },
  'rotation.failed': { asksKevin: false },
  'rotation.kevin_fix': { asksKevin: true },
  'prompt_job.reply': { asksKevin: false },
  'leon.act_done': { asksKevin: false },
  'leon.notice': { asksKevin: false },
  'leon.rule_fired': { asksKevin: false },
  'prototype.news': { asksKevin: false },
} as const satisfies Record<string, MessageRule>;

export type MessageId = keyof typeof MESSAGES;

export const MESSAGE_IDS = Object.keys(MESSAGES) as MessageId[];

const STANDALONE_ASKS: readonly MessageId[] = ['release.unknown_blocked', 'release.no_trusted_ticket', 'release.untrusted_left_open', 'release.close_failed', 'rotation.kevin_fix'];

export function isStandaloneAsk(message: MessageId | undefined): boolean {
  return message !== undefined && STANDALONE_ASKS.includes(message);
}

export function asksKevin(message: MessageId | undefined): boolean {
  return message !== undefined && MESSAGES[message].asksKevin;
}
