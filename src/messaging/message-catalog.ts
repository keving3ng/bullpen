export interface MessageRule {
  asksKevin: boolean;
}

export const MESSAGES = {
  'release.now_status': { asksKevin: false },
  'release.now_stopping': { asksKevin: false },
  'release.join_failed': { asksKevin: false },
  'release.unknown_blocked': { asksKevin: true },
  'release.unknown_untrusted': { asksKevin: false },
  'release.no_trusted_ticket': { asksKevin: true },
  'release.stuck': { asksKevin: false },
  'release.unrecorded': { asksKevin: false },
  'release.live': { asksKevin: false },
  'release.loosens': { asksKevin: false },
  'release.untrusted_left_open': { asksKevin: true },
  'release.close_failed': { asksKevin: true },
  'release.failed': { asksKevin: false },
  'self_deploy.resolved': { asksKevin: false },
  'self_deploy.retry_offer': { asksKevin: true },
  'pr.review_refused': { asksKevin: true },
  'pr.write_refused': { asksKevin: true },
  'docs.changed_outside': { asksKevin: false },
  'deploy.paused': { asksKevin: false },
  'push_health.unhealthy': { asksKevin: false },
  'push_health.unstable': { asksKevin: false },
  'healer.gave_up': { asksKevin: false },
  'rotation.failed': { asksKevin: false },
  'rotation.kevin_fix': { asksKevin: true },
  'prompt_job.reply': { asksKevin: false },
  'job.interrupted': { asksKevin: false },
  'leon.act_done': { asksKevin: false },
  'leon.act_list': { asksKevin: false },
  'leon.notice': { asksKevin: false },
  'leon.rule_fired': { asksKevin: false },
  'prototype.news': { asksKevin: false },
} as const satisfies Record<string, MessageRule>;

export type MessageId = keyof typeof MESSAGES;

export const MESSAGE_IDS = Object.keys(MESSAGES) as MessageId[];

export function asksKevin(message: MessageId | undefined): boolean {
  return message !== undefined && MESSAGES[message].asksKevin;
}
