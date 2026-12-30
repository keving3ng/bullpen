import type { DatabaseSync } from 'node:sqlite';
import { approveBlogPost } from './blog/publish.js';
import type { PublishOutcome } from './blog/publish.js';
import { DEFAULT_FAILOVER_CAPS, DEFAULT_TZ } from './config.js';
import { flattenDirectiveText } from './directive-notice.js';
import { APICREDIT_SYNTAX_REPLY, handleFailoverCommand, OPENROUTER_SYNTAX_REPLY } from './failover-command.js';
import type { FailoverCommandDeps } from './failover-command.js';
import { getDirective, setDirectiveActive, setDirectiveUrgent } from './directives.js';
import { FACTORY_SYNTAX_REPLY, handleFactoryCommand } from './factory/switch.js';
import { handleHoldCommand, HOLD_SYNTAX_REPLY } from './hold-command.js';
import { BECKWITH_COMMAND_WORD, BECKWITH_RUN_LIMIT_SYNTAX_REPLY, BECKWITH_SYNTAX_REPLY, RUN_LIMIT_COMMAND_WORD, RUN_LIMIT_SYNTAX_REPLY, SPRINT_COMMAND_WORD, SPRINT_SYNTAX_REPLY, STARTS_COMMAND_WORDS, STARTS_SYNTAX_REPLY } from './live-override-command.js';
import { PLAN_COMMAND_WORD, PLAN_SYNTAX_REPLY } from './plan-command.js';
import { handlePushMuteCommand, PUSH_MUTE_COMMAND_WORDS, PUSH_MUTE_SYNTAX_REPLY } from './push-mute-command.js';
import { SHIP_COMMAND_WORD, SHIP_SYNTAX_REPLY } from './ship-command.js';
import type { HoldCommandDeps } from './hold-command.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { handleTriageCommand, TRIAGE_SYNTAX_REPLY } from './triage-command.js';
import { handleWebCommand } from './web-command.js';
import type { WebCommandDeps } from './web-command.js';

const APPROVE_PATTERN = /^\/approve (\d+)$/;
const REVOKE_PATTERN = /^\/revoke (\d+)$/;
const URGENT_PATTERN = /^\/urgent (\d+)$/;
const URGENT_OFF_PATTERN = /^\/urgent (\d+) off$/;
const PUBLISH_PATTERN = /^\/publish (\d+)$/;
const NEAR_MISS_PATTERN = /^\s*\/(approve|revoke|urgent|publish|triage|hold|release|factory|mute-pushes|unmute-pushes|apicredit|openrouter|ship|pause|resume|runlimit|beckwith|plan|sprint(?!\s+until\b))/i;
const SYNTAX_REPLY = 'Use exactly /approve <id> or /revoke <id>, for example /approve 3.';
const URGENT_SYNTAX_REPLY = 'Use exactly /urgent <id> or /urgent <id> off, for example /urgent 3.';
const PUBLISH_SYNTAX_REPLY = 'Use exactly /publish <id>, for example /publish 3.';
const URGENT_COMMAND_WORD = 'urgent';
const PUBLISH_COMMAND_WORD = 'publish';
const TRIAGE_COMMAND_WORD = 'triage';
const FACTORY_COMMAND_WORD = 'factory';
const APICREDIT_COMMAND_WORD = 'apicredit';
const OPENROUTER_COMMAND_WORD = 'openrouter';
const HOLD_COMMAND_WORDS: readonly string[] = ['hold', 'release'];
const DEFAULT_HOLD_DEPS: HoldCommandDeps = { tz: DEFAULT_TZ, now: () => new Date(), lookupTicket: async () => 'unknown' };
const DEFAULT_WEB_DEPS: WebCommandDeps = { publicUrl: 'https://bullpen.example.test', now: () => new Date() };
const DEFAULT_FAILOVER_DEPS: FailoverCommandDeps = { caps: DEFAULT_FAILOVER_CAPS, tz: DEFAULT_TZ, now: () => new Date() };
const KEVIN_ACTOR = 'kevin';
const DIRECTIVE_ZERO_ID = 0;
const DIRECTIVE_ZERO_URGENT_REPLY = 'Directive #0 cannot be urgent: it covers the whole Ready queue. Mark the specific directive instead.';

type Command = 'approve' | 'revoke' | 'urgent' | 'urgent_off' | 'publish';
type DirectiveCommand = Exclude<Command, 'publish'>;

export type BlogPublisher = (id: number) => Promise<PublishOutcome>;

const COMMAND_PATTERNS: { command: Command; pattern: RegExp }[] = [
  { command: 'approve', pattern: APPROVE_PATTERN },
  { command: 'revoke', pattern: REVOKE_PATTERN },
  { command: 'urgent', pattern: URGENT_PATTERN },
  { command: 'urgent_off', pattern: URGENT_OFF_PATTERN },
  { command: 'publish', pattern: PUBLISH_PATTERN },
];

function parseCommand(text: string): { command: Command; digits: string } | undefined {
  for (const { command, pattern } of COMMAND_PATTERNS) {
    const digits = pattern.exec(text)?.[1];
    if (digits !== undefined) return { command, digits };
  }
  return undefined;
}

function runLimitSyntaxReply(text: string): string {
  return /beckwith/i.test(text) ? BECKWITH_RUN_LIMIT_SYNTAX_REPLY : RUN_LIMIT_SYNTAX_REPLY;
}

function nearMissReply(text: string): string | undefined {
  const word = NEAR_MISS_PATTERN.exec(text)?.[1];
  if (word === undefined) return undefined;
  const lower = word.toLowerCase();
  if (lower === URGENT_COMMAND_WORD) return URGENT_SYNTAX_REPLY;
  if (lower === PUBLISH_COMMAND_WORD) return PUBLISH_SYNTAX_REPLY;
  if (lower === TRIAGE_COMMAND_WORD) return TRIAGE_SYNTAX_REPLY;
  if (lower === FACTORY_COMMAND_WORD) return FACTORY_SYNTAX_REPLY;
  if (lower === APICREDIT_COMMAND_WORD) return APICREDIT_SYNTAX_REPLY;
  if (lower === OPENROUTER_COMMAND_WORD) return OPENROUTER_SYNTAX_REPLY;
  if (HOLD_COMMAND_WORDS.includes(lower)) return HOLD_SYNTAX_REPLY;
  if (PUSH_MUTE_COMMAND_WORDS.includes(lower)) return PUSH_MUTE_SYNTAX_REPLY;
  if (lower === SHIP_COMMAND_WORD) return SHIP_SYNTAX_REPLY;
  if (lower === SPRINT_COMMAND_WORD) return SPRINT_SYNTAX_REPLY;
  if (lower === RUN_LIMIT_COMMAND_WORD) return runLimitSyntaxReply(text);
  if (lower === BECKWITH_COMMAND_WORD) return BECKWITH_SYNTAX_REPLY;
  if (STARTS_COMMAND_WORDS.includes(lower)) return STARTS_SYNTAX_REPLY;
  if (lower === PLAN_COMMAND_WORD) return PLAN_SYNTAX_REPLY;
  return SYNTAX_REPLY;
}

function logAnswer(db: DatabaseSync, redactor: Redactor, command: DirectiveCommand, directiveId: number): void {
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'answer', directive: directiveId, payload: { command, directiveId } });
}

function approve(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (directive.active) return `Directive #${id} is already active.`;
  setDirectiveActive(db, id, true);
  logAnswer(db, redactor, 'approve', id);
  const label = directive.kind === 'standing' ? 'Standing rule' : 'Directive';
  return `${label} #${id} is active: "${flattenDirectiveText(directive.text)}"`;
}

function revoke(db: DatabaseSync, redactor: Redactor, id: number): string {
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is already inactive.`;
  setDirectiveActive(db, id, false);
  logAnswer(db, redactor, 'revoke', id);
  return `Directive #${id} is revoked. Reply /approve ${id} to restore it.`;
}

function markUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  if (!directive.active) return `Directive #${id} is not active, so it cannot be urgent. Reply /approve ${id} first.`;
  setDirectiveUrgent(db, id, true);
  logAnswer(db, redactor, 'urgent', id);
  return `Directive #${id} is marked urgent. This changes nothing any more: any work runs on the API credit when the subscription has no room (/apicredit).`;
}

function clearUrgent(db: DatabaseSync, redactor: Redactor, id: number): string {
  if (id === DIRECTIVE_ZERO_ID) return DIRECTIVE_ZERO_URGENT_REPLY;
  const directive = getDirective(db, id);
  if (directive === undefined) return `No directive #${id}.`;
  setDirectiveUrgent(db, id, false);
  logAnswer(db, redactor, 'urgent_off', id);
  return `Directive #${id} is no longer marked urgent. This changes nothing: the API credit is switched with /apicredit.`;
}

function site31WaitReply(id: number): string {
  return `Blog draft #${id} is approved. Publishing will be possible once the kgeng.dev CMS endpoint (SITE-31) exists; `
    + `send /publish ${id} again then. Nothing was sent.`;
}

const PUBLISH_OUTCOME_REPLIES: Record<PublishOutcome, (id: number) => string> = {
  published: (id) => `Blog post #${id} is published on kgeng.dev.`,
  refused: (id) => `Blog post #${id} was not published: it failed the publish checks (see the event log).`,
  failed: (id) => `Blog post #${id} is approved but publishing failed (see the event log).`,
};

async function publishIfConfigured(id: number, publisher: BlogPublisher | undefined): Promise<string> {
  if (publisher === undefined) return site31WaitReply(id);
  return PUBLISH_OUTCOME_REPLIES[await publisher(id)](id);
}

async function publish(db: DatabaseSync, redactor: Redactor, id: number, publisher: BlogPublisher | undefined): Promise<string> {
  const approval = approveBlogPost(db, redactor, id, new Date());
  if (approval.kind === 'missing') return `No blog draft #${id}.`;
  if (approval.kind === 'no_document') return `Blog draft #${id} has no review document, so it cannot be approved.`;
  if (approval.kind === 'not_draft' && approval.status !== 'approved') {
    return `Blog post #${id} is ${approval.status}; it cannot be published again. Nothing was done.`;
  }
  return publishIfConfigured(id, publisher);
}

const HANDLERS: Record<DirectiveCommand, (db: DatabaseSync, redactor: Redactor, id: number) => string> = {
  approve,
  revoke,
  urgent: markUrgent,
  urgent_off: clearUrgent,
};

export async function handleOwnerCommand(
  db: DatabaseSync,
  redactor: Redactor,
  text: string,
  publisher?: BlogPublisher,
  holdDeps: HoldCommandDeps = DEFAULT_HOLD_DEPS,
  webDeps: WebCommandDeps = DEFAULT_WEB_DEPS,
  failoverDeps: FailoverCommandDeps = DEFAULT_FAILOVER_DEPS,
): Promise<string | undefined> {
  const failoverReply = handleFailoverCommand(db, redactor, text, failoverDeps);
  if (failoverReply !== undefined) return failoverReply;
  const triageReply = handleTriageCommand(db, redactor, text);
  if (triageReply !== undefined) return triageReply;
  const factoryReply = handleFactoryCommand(db, redactor, text);
  if (factoryReply !== undefined) return factoryReply;
  const webReply = handleWebCommand(db, text, webDeps);
  if (webReply !== undefined) return webReply;
  const holdReply = await handleHoldCommand(db, redactor, text, holdDeps);
  if (holdReply !== undefined) return holdReply;
  const muteReply = handlePushMuteCommand(db, redactor, text, holdDeps.now());
  if (muteReply !== undefined) return muteReply;
  const parsed = parseCommand(text);
  if (parsed === undefined) return nearMissReply(text);
  const id = Number(parsed.digits);
  if (parsed.command === 'publish') {
    if (!Number.isSafeInteger(id)) return `No blog draft #${parsed.digits}.`;
    return publish(db, redactor, id, publisher);
  }
  if (!Number.isSafeInteger(id)) return `No directive #${parsed.digits}.`;
  return HANDLERS[parsed.command](db, redactor, id);
}
