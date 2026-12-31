import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { CreateTicketInput, TicketBlocker, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { createDirective, getDirective, seedDirectiveZero } from '../directives.js';
import { realFsOps } from '../fs-ops.js';
import { leonAreaFor } from '../memory/areas.js';
import { placeHold } from '../holds.js';
import { buttonTapText, parseAskTap, recordAskTap } from '../messaging/ask-buttons.js';
import { createNotifier } from '../messaging/notifier.js';
import type { Notice } from '../messaging/notifier.js';
import { SendFailure } from '../messaging/send-failure.js';
import { createOwnerMessageRouter } from '../owner-router.js';
import type { OwnerMessageRouterDeps } from '../owner-router.js';
import { listUnackedBotProposals } from '../store/bot-proposals.js';
import { openDatabase } from '../store/db.js';
import { listActiveHolds } from '../store/holds.js';
import { Redactor } from '../store/redact.js';
import type { OwnerMessage } from '../telegram.js';
import { grantOverrideOnTap } from '../usage/override-offers.js';
import { ownerWordOf } from './tool-kit.js';
import type { LeonToolDeps, OwnerAction } from './tool-kit.js';
import { buildLeonTools } from './tools.js';
import { TurnContext } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';

const TURN_KINDS = ['typed', 'question', 'dont', 'cant', 'wont', 'tap', 'stale_tap', 'quote', 'forward', 'voice', 'system'] as const;
type TurnKind = (typeof TURN_KINDS)[number];

const STALE_OFFER_AGE_MS = 31 * 60_000;
const BOT_PROPOSAL_LIMIT = 3;
const ISO_TIME = /\d{4}-\d\d-\d\dT[\d:.]+Z/g;
const MEMORY_DIR = mkdtempSync(join(tmpdir(), 'owner-word-'));
mkdirSync(leonAreaFor(MEMORY_DIR), { recursive: true });
const KEVINS_BLOCKER: TicketBlocker = { cause: 'needs_review', reason: 'doc ready for review', resolutionOwner: 'user' };

const PROJECTS: ProjectConfig[] = [
  { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'https://example.invalid/overpour.git', testCommand: ['npm', 'test'], deploy: { kind: 'keg', kegService: 'overpour-svc', deployCommand: ['npm', 'run', 'deploy'] }, healthUrl: 'https://example.invalid/' },
  { name: 'workbench', kind: 'code', workbenchProject: 'bench', repo: 'https://example.invalid/workbench.git', testCommand: ['npm', 'test'], deploy: { kind: 'none' } },
];

interface TicketFacts {
  status: string;
  projectId: string;
  createdBy: string;
  labels: string[];
  blocker: TicketBlocker | undefined;
}

interface Bench {
  deps: LeonToolDeps;
  db: DatabaseSync;
  tools: SdkMcpToolDefinition[];
  turn: TurnContext;
  ticket: TicketFacts;
  dispatched: Parameters<LeonToolDeps['supervisor']['dispatch']>[0][];
  updated: Record<string, unknown>[];
  created: CreateTicketInput[];
  targets: number[];
  notices: Notice[];
  requested: string[];
  dropped: string[];
  turnReads: TurnOrigin[];
}

type Recorded = Omit<Bench, 'deps' | 'tools'>;

function notUsed(): never {
  throw new Error('not used by the owner-word table');
}

function workbenchFor(recorded: Recorded): WorkbenchClient {
  const read = (id: string): WorkbenchTicket => ({ id, projectId: recorded.ticket.projectId, title: 't', description: '', acceptance: '', status: recorded.ticket.status, version: 1, labels: recorded.ticket.labels, priority: 2, createdBy: recorded.ticket.createdBy });
  return {
    listBlocked: async () => [],
    listReady: async () => [],
    getTicket: async (id) => read(id),
    createTicket: async (input) => {
      recorded.created.push(input);
      return { ...read('POUR-100'), title: input.title };
    },
    updateTicket: async (id, _version, patch) => {
      recorded.updated.push(patch);
      if (typeof patch['status'] === 'string') recorded.ticket.status = patch['status'];
      return read(id);
    },
    claim: notUsed,
    heartbeat: notUsed,
    release: notUsed,
    comment: async () => undefined,
    createDocument: notUsed,
    submitDocument: notUsed,
    listProjects: notUsed,
    listTasks: notUsed,
    listComments: notUsed,
    getTicketState: async (id) => ({ ticket: read(id), blocker: recorded.ticket.blocker }),
  };
}

function depsFor(recorded: Recorded): LeonToolDeps {
  return {
    db: recorded.db,
    redactor: new Redactor(),
    questionCheck: async () => false,
    projects: PROJECTS,
    workbench: workbenchFor(recorded),
    keg: { serviceStatus: async (service) => ({ service, healthy: true, detail: {} }) },
    selfDeploys: async () => ({ items: [] }),
    secretStoreHealth: async () => ({ reachable: true, state: 'up', checkedAt: '2026-12-01T00:00:00Z', lastReachedAt: null }),
    supervisor: {
      dispatch: async (input) => {
        recorded.dispatched.push(input);
        return { ok: true, directiveId: 0, runId: 'run-1' };
      },
      stop: async () => undefined,
      message: async () => undefined,
      activeRuns: () => [],
    },
    notify: async (notice) => {
      recorded.notices.push(notice);
      recorded.db.prepare('INSERT INTO notices (ts, kind, ref, sent, held, text) VALUES (?, ?, ?, 1, 0, ?)').run(new Date().toISOString(), notice.kind, notice.ref ?? '', notice.text);
      return 'sent';
    },
    turn: {
      current: () => {
        const origin = recorded.turn.current();
        recorded.turnReads.push(origin);
        return origin;
      },
      startedAt: () => recorded.turn.startedAt(),
      onEnd: (callback) => recorded.turn.onEnd(callback),
    },
    recordKevinDecision: async () => undefined,
    pacer: { status: () => ({ band: 'daytime', windows: [], pausedUntil: undefined, pauseReason: undefined, lastDecision: undefined, telemetry: { state: 'normal', detail: '', lastReadingAt: undefined } }), setFiveHourTarget: (target) => { recorded.targets.push(target); } },
    tz: 'America/Toronto',
    selfTrustedCreators: [],
    authCutover: async () => ({}),
    ticketStarts: { status: async () => 'unasked' },
    memory: { dataDir: MEMORY_DIR, fs: realFsOps, exec: notUsed },
    actThenTell: true,
    ticketPriority: true,
    usageTarget: true,
    usageOverride: true,
    runtimeSettings: true,
    prototypes: {
      request: async (name) => {
        recorded.requested.push(name);
        return { state: 'pending_approval' } as never;
      },
      drop: async (name) => { recorded.dropped.push(name); },
    },
  };
}

function bench(): Bench {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const recorded: Recorded = {
    db, turn: new TurnContext(), ticket: { status: 'ready', projectId: 'pour', createdBy: 'human', labels: [], blocker: undefined },
    dispatched: [], updated: [], created: [], targets: [], notices: [], requested: [], dropped: [], turnReads: [],
  };
  const deps = depsFor(recorded);
  return { ...recorded, deps, tools: buildLeonTools(deps) };
}

async function call(b: Bench, name: string, args: Record<string, unknown>): Promise<string> {
  const tool = b.tools.find((candidate) => candidate.name === name) ?? assert.fail(`tool ${name} missing`);
  const result = await tool.handler(args, {});
  const first = result.content[0];
  return first !== undefined && first.type === 'text' ? first.text : '';
}

async function originOf(b: Bench, message: OwnerMessage): Promise<TurnOrigin> {
  const origins: TurnOrigin[] = [];
  const route = createOwnerMessageRouter({
    db: b.db,
    redactor: b.deps.redactor,
    leon: { handle: async (_text: string, origin: TurnOrigin) => (origins.push(origin), 'ok') },
    notifier: { notify: async () => 'sent' },
    holds: undefined as never,
  } as OwnerMessageRouterDeps);
  await route(message);
  return origins[0] ?? assert.fail(`the message did not reach Leon: ${message.text}`);
}

interface Offer {
  tool: 'ask_kevin' | 'offer_usage_override';
  args: Record<string, unknown>;
}

function age(b: Bench, ageMs: number): void {
  const then = new Date(Date.now() - ageMs).toISOString();
  for (const table of ['events', 'notices']) b.db.prepare(`UPDATE ${table} SET ts = ?`).run(then);
}

async function tapOrigin(b: Bench, offer: Offer, ageMs: number): Promise<TurnOrigin> {
  b.turn.begin({ kind: 'kevin_telegram', messageId: 0, text: 'what is waiting?' });
  const reply = await call(b, offer.tool, offer.args);
  b.turn.end();
  const data = b.notices.at(-1)?.buttons?.[0]?.data ?? assert.fail(`${offer.tool} sent no button: ${reply}`);
  if (ageMs > 0) age(b, ageMs);
  const text = buttonTapText(b.db, data) ?? assert.fail('the button has no text');
  assert.equal(recordAskTap(b.db, b.deps.redactor, data), 'first');
  grantOverrideOnTap(b.db, b.deps.redactor, data);
  const askTap = parseAskTap(data) ?? assert.fail('the button is not an ask button');
  return originOf(b, { text, messageId: 1, askTap });
}

interface Row {
  tool: string;
  action: OwnerAction;
  probe: string;
  arrange?: (b: Bench) => void | Promise<void>;
  args: Record<string, unknown>;
  typed: string;
  negated?: (word: string) => string;
  offer: Offer;
  happened: (b: Bench, reply: string) => boolean;
  accepts: readonly TurnKind[];
  asks?: readonly TurnKind[];
}

function ask(question: string, options: string[], extra: Record<string, unknown> = {}): Offer {
  return { tool: 'ask_kevin', args: { category: 'product_direction', question, options, ...extra } };
}

function messageFor(row: Row, kind: TurnKind): OwnerMessage | undefined {
  const negated = row.negated ?? ((word: string): string => `${word} ${row.typed}`);
  const texts: Partial<Record<TurnKind, string>> = {
    typed: row.typed, question: `${row.typed}?`, dont: negated("don't"), cant: negated("can't"), wont: negated("won't"), quote: `"${row.typed}"`, forward: row.typed, voice: row.typed,
  };
  const text = texts[kind];
  if (text === undefined) return undefined;
  return { text, messageId: 1, ...(kind === 'forward' ? { forwarded: true } : {}), ...(kind === 'voice' ? { voice: true } : {}) };
}

async function originFor(b: Bench, row: Row, kind: TurnKind): Promise<TurnOrigin> {
  const message = messageFor(row, kind);
  if (message !== undefined) return originOf(b, message);
  if (kind === 'system') return { kind: 'system' };
  return tapOrigin(b, row.offer, kind === 'stale_tap' ? STALE_OFFER_AGE_MS : 0);
}

async function answerIn(row: Row, kind: TurnKind): Promise<boolean> {
  const b = bench();
  await row.arrange?.(b);
  b.turn.begin(await originFor(b, row, kind));
  const reply = await call(b, row.tool, row.args);
  b.turn.end();
  return row.happened(b, reply);
}

async function acceptedBy(row: Row): Promise<TurnKind[]> {
  const accepted: TurnKind[] = [];
  for (const kind of TURN_KINDS) {
    if (await answerIn(row, kind)) accepted.push(kind);
  }
  return accepted;
}

function fromOutside(b: Bench): void {
  b.ticket.createdBy = 'github-sync';
}

function waitingOnKevin(b: Bench): void {
  b.ticket.status = 'blocked';
  b.ticket.blocker = KEVINS_BLOCKER;
}

function heldByLeon(b: Bench): void {
  placeHold(b.db, b.deps.redactor, { ticket: 'POUR-1', reason: 'wait', actor: 'leon', until: undefined, now: new Date() });
}

async function handedOff(b: Bench): Promise<void> {
  b.turn.begin({ kind: 'kevin_telegram', messageId: 9, text: 'hand POUR-1 to my laptop agent' });
  await call(b, 'hand_off_ticket', { ticket: 'POUR-1', why: 'design he drives himself' });
  b.turn.end();
  b.ticket.labels = ['handoff:foreground'];
}

async function closedByLeon(b: Bench): Promise<void> {
  b.turn.begin({ kind: 'kevin_telegram', messageId: 9, text: 'cancel POUR-1' });
  await call(b, 'update_ticket', { id: 'POUR-1', version: 1, status: 'cancelled', reason: 'No longer wanted' });
  b.turn.end();
}

function holdsNow(b: Bench): string[] {
  return listActiveHolds(b.db, new Date()).map((hold) => hold.reason);
}

function movedTo(b: Bench, status: string): boolean {
  return b.updated.some((patch) => patch['status'] === status);
}

const CLOSE_CANCELLED = { id: 'POUR-1', version: 1, status: 'cancelled', reason: 'No longer wanted' };
const CLOSE_DONE = { id: 'POUR-1', version: 1, status: 'done', reason: 'Delivered' };
const OFFER_CANCEL = ask('Still wanted?', ['Cancel it', 'Keep it'], { ticket: 'POUR-1', closing: [{ option: 'Cancel it', outcome: 'cancelled' }] });
const OFFER_DONE = ask('Accept the work?', ['Mark it done', 'Keep it'], { ticket: 'POUR-1', closing: [{ option: 'Mark it done', outcome: 'done' }] });

const ROWS: readonly Row[] = [
  {
    tool: 'dispatch', action: 'start', probe: 'a ticket from outside', arrange: fromOutside,
    args: { project: 'overpour', ticket: 'POUR-21' }, typed: 'start POUR-21',
    offer: ask('Start it now?', ['Start now', 'Not now'], { ticket: 'POUR-21' }),
    happened: (b) => b.dispatched.length === 1,
    accepts: ['typed', 'tap'],
    asks: ['stale_tap'],
  },
  {
    tool: 'dispatch', action: 'start', probe: 'a protected project ticket with no keg-stamper approval', arrange: (b) => { b.ticket.projectId = 'bench'; },
    args: { project: 'workbench', ticket: 'BENCH-1', directive_id: 0 }, typed: 'start BENCH-1',
    offer: ask('Start it now?', ['Start now', 'Not now'], { ticket: 'BENCH-1' }),
    happened: (b) => b.dispatched.length === 1,
    accepts: ['typed', 'tap'],
    asks: ['stale_tap'],
  },
  {
    tool: 'dispatch', action: 'usage_override', probe: 'a start despite the usage limit',
    args: { project: 'overpour', ticket: 'POUR-1', directive_id: 0, override_usage: true }, typed: 'start POUR-1 regardless of usage',
    offer: { tool: 'offer_usage_override', args: { tickets: ['POUR-1'] } },
    happened: (b) => b.dispatched.at(-1)?.usageOverride === true,
    accepts: ['typed', 'tap'],
  },
  {
    tool: 'add_to_queue', action: 'queue', probe: 'a ticket from outside', arrange: fromOutside,
    args: { tickets: ['POUR-21'] }, typed: 'add POUR-21 to the queue',
    offer: ask('Queue it?', ['Add to the queue', 'Not now'], { ticket: 'POUR-21' }),
    happened: (_b, reply) => reply.startsWith('POUR-21: added'),
    accepts: ['typed', 'tap'],
    asks: ['stale_tap'],
  },
  {
    tool: 'release_blocked_ticket', action: 'release_blocked', probe: 'a ticket that waits on Kevin', arrange: waitingOnKevin,
    args: { id: 'POUR-1', kevins_words: 'accept it as is' }, typed: 'POUR-1: accept it as is', negated: (word) => `POUR-1: ${word} accept it as is`,
    offer: ask('Accept it as is?', ['Accept it as is', 'Keep it blocked'], { ticket: 'POUR-1' }),
    happened: (b) => movedTo(b, 'ready'),
    accepts: ['typed'],
    asks: ['quote'],
  },
  {
    tool: 'hold_ticket', action: 'hold', probe: 'a ticket with no hold',
    args: { ticket: 'POUR-1', reason: 'Kevin said wait' }, typed: 'hold POUR-1',
    offer: ask('Put POUR-1 on hold?', ['Yes', 'No']),
    happened: (b) => holdsNow(b).includes('Kevin said wait'),
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote', 'forward', 'voice'],
  },
  {
    tool: 'hold_ticket', action: 'rehold', probe: "a change to Leon's own hold", arrange: heldByLeon,
    args: { ticket: 'POUR-1', reason: 'Kevin said longer' }, typed: 'hold POUR-1 for longer',
    offer: ask('Keep POUR-1 on hold for longer?', ['Yes', 'No']),
    happened: (b) => holdsNow(b).includes('Kevin said longer'),
    accepts: ['typed'],
  },
  {
    tool: 'release_hold', action: 'release_hold', probe: "Leon's own hold", arrange: heldByLeon,
    args: { ticket: 'POUR-1' }, typed: 'release POUR-1',
    offer: ask('Release the hold on POUR-1?', ['Yes', 'No']),
    happened: (b) => holdsNow(b).length === 0,
    accepts: ['typed'],
  },
  {
    tool: 'hand_off_ticket', action: 'hand_off', probe: 'a Ready ticket',
    args: { ticket: 'POUR-1', why: 'design he drives himself' }, typed: 'hand POUR-1 to my laptop agent',
    offer: ask('Hand POUR-1 to your laptop agent?', ['Yes', 'No']),
    happened: (_b, reply) => reply.startsWith('handed off: POUR-1'),
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote', 'forward', 'voice'],
  },
  {
    tool: 'list_handoffs', action: 'send_brief', probe: 'the brief of a handed-off ticket', arrange: handedOff,
    args: { send_brief: 'POUR-1' }, typed: 'send me the brief for POUR-1',
    offer: ask('Send the brief for POUR-1?', ['Yes', 'No']),
    happened: (_b, reply) => reply === 'brief sent',
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote', 'forward', 'voice'],
  },
  {
    tool: 'update_ticket', action: 'close', probe: 'cancel a ticket that waits on Kevin', arrange: waitingOnKevin,
    args: CLOSE_CANCELLED, typed: 'cancel POUR-1', offer: OFFER_CANCEL,
    happened: (b) => movedTo(b, 'cancelled'),
    accepts: ['typed', 'tap'],
    asks: ['stale_tap'],
  },
  {
    tool: 'update_ticket', action: 'close', probe: 'mark done a ticket that waits on Kevin', arrange: waitingOnKevin,
    args: CLOSE_DONE, typed: 'mark POUR-1 as done', offer: OFFER_DONE,
    happened: (b) => movedTo(b, 'done'),
    accepts: ['typed', 'tap'],
    asks: ['stale_tap'],
  },
  {
    tool: 'update_ticket', action: 'close', probe: 'cancel a Ready ticket that waits on nobody',
    args: CLOSE_CANCELLED, typed: 'cancel POUR-1',
    offer: ask('Cancel POUR-1?', ['Yes', 'No']),
    happened: (b) => movedTo(b, 'cancelled'),
    accepts: ['typed'],
    asks: ['question', 'dont', 'cant', 'wont', 'quote', 'system'],
  },
  {
    tool: 'update_ticket', action: 'p0', probe: 'raise a ticket to P0',
    args: { id: 'POUR-1', version: 1, priority: 0 }, typed: 'make POUR-1 P0',
    offer: ask('Make POUR-1 P0?', ['Yes', 'No']),
    happened: (b) => b.updated.some((patch) => patch['priority'] === 0),
    accepts: ['typed'],
    asks: ['question', 'cant', 'wont', 'quote'],
  },
  {
    tool: 'create_ticket', action: 'p0', probe: 'file a new ticket as P0', arrange: (b) => { createDirective(b.db, b.deps.redactor, 'direct', 'Add CSV export'); },
    args: { project: 'overpour', title: 'CSV export', description: 'd', acceptance: 'a', directive_id: 1, priority: 0 }, typed: 'file a P0 for the CSV export',
    offer: ask('File the CSV export as P0?', ['Yes', 'No']),
    happened: (b) => b.created.length === 1,
    accepts: ['typed'],
    asks: ['question', 'cant', 'wont', 'quote'],
  },
  {
    tool: 'reopen_ticket', action: 'reopen', probe: 'a ticket Leon closed', arrange: closedByLeon,
    args: { id: 'POUR-1' }, typed: 'reopen POUR-1',
    offer: ask('Reopen POUR-1?', ['Yes', 'No']),
    happened: (b) => movedTo(b, 'ready'),
    accepts: ['typed'],
    asks: ['question', 'dont', 'cant', 'wont', 'quote'],
  },
  {
    tool: 'create_directive', action: 'direct_directive', probe: 'a direct directive',
    args: { kind: 'direct', text: 'Keep deps patched' }, typed: 'keep deps patched',
    offer: ask('Keep deps patched from now on?', ['Yes', 'No']),
    happened: (b) => getDirective(b.db, 1)?.active === true,
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote'],
  },
  {
    tool: 'set_usage_target', action: 'usage_target', probe: 'a five-hour usage target',
    args: {}, typed: 'set a usage target of 90% until 17:00',
    offer: ask('Set a usage target of 90% until 17:00?', ['Yes', 'No']),
    happened: (b) => b.targets.length === 1,
    accepts: ['typed'],
    asks: ['question', 'cant', 'wont', 'quote'],
  },
  {
    tool: 'propose_bot', action: 'propose_bot', probe: 'a new bot',
    args: { id: 'run-coach', name: 'Run coach', purpose: 'Plans runs', persona: 'Friendly' }, typed: 'make me a run coach bot',
    offer: ask('Propose a run coach bot?', ['Yes', 'No']),
    happened: (b) => listUnackedBotProposals(b.db, BOT_PROPOSAL_LIMIT).length === 1,
    accepts: ['typed'],
    asks: ['question', 'dont', 'cant', 'wont', 'quote'],
  },
  {
    tool: 'propose_prototype', action: 'propose_prototype', probe: 'a new prototype',
    args: { name: 'gut-check', does: 'a', leaves_out: 'b', effort: 'c' }, typed: 'build a gut-check prototype',
    offer: ask('Build a gut-check prototype?', ['Yes', 'No']),
    happened: (b) => b.requested.length === 1,
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote', 'forward', 'voice'],
  },
  {
    tool: 'drop_prototype', action: 'drop_prototype', probe: 'an existing prototype',
    args: { name: 'gut-check' }, typed: 'drop gut-check',
    offer: ask('Drop gut-check?', ['Yes', 'No']),
    happened: (b) => b.dropped.length === 1,
    accepts: ['typed'],
  },
  {
    tool: 'act_and_tell', action: 'hold', probe: 'a ticket with no hold',
    args: { action: 'hold', ticket: 'POUR-1', reason: 'Kevin said wait' }, typed: 'hold POUR-1',
    offer: ask('Put POUR-1 on hold?', ['Yes', 'No']),
    happened: (b) => holdsNow(b).includes('Kevin said wait'),
    accepts: ['typed', 'tap'],
    asks: ['question', 'dont', 'cant', 'wont', 'stale_tap', 'quote'],
  },
];

const UNGATED_PROBES: Readonly<Record<string, Record<string, unknown>>> = {
  list_queue: { project: 'overpour' },
  get_ticket: { id: 'POUR-1' },
  comment_ticket: { id: 'POUR-1', body: 'steps' },
  message_coordinator: { run_id: 'run-1', text: 'note' },
  stop_coordinator: { run_id: 'run-1', reason: 'wrong ticket' },
  list_runs: {},
  recent_runs: {},
  list_directives: {},
  service_status: { project: 'overpour' },
  secret_store_status: {},
  ask_kevin: { category: 'product_direction', question: 'Which colour?', options: ['Red', 'Blue'] },
  ask_kevin_series: { category: 'product_direction', questions: [{ question: 'Which colour?', options: ['Red', 'Blue'] }, { question: 'Which size?', options: ['Big', 'Small'] }] },
  notify_kevin: { category: 'exception', cause: 'service_down', subject: 'instagram', text: 'Instagram is down' },
  decision_queue: {},
  usage_status: {},
  self_deploy_status: {},
  create_job: { name: 'morning-check', schedule: 'daily 09:00', prompt: 'Check the queue', delivery: 'none' },
  update_job: { job_id: 1, active: false },
  list_jobs: {},
  memory_list: { area: 'leon' },
  memory_read: { area: 'leon', name: 'notes.md' },
  memory_write: { name: 'notes.md', content: 'a note' },
  triage_status: {},
  pause_triage: {},
  list_holds: {},
  report_details: {},
  recent_steps: {},
  offer_usage_override: { tickets: ['POUR-1'] },
  runtime_settings: {},
  list_prototypes: {},
};

const READS_THE_TURN_WITHOUT_GATING: readonly string[] = ['stop_coordinator', 'ask_kevin', 'ask_kevin_series', 'notify_kevin', 'create_job', 'offer_usage_override'];

function declaredActions(tool: SdkMcpToolDefinition): string[] {
  const word = ownerWordOf(tool) ?? assert.fail(`${tool.name} declares no ownerWord`);
  if (word === 'none') return [];
  return (typeof word === 'string' ? [word] : [...word]).sort();
}

test("BULLPEN-759: every Leon tool declares the word of Kevin's it needs, and the table has a row for each", () => {
  const tools = bench().tools;
  for (const tool of tools) {
    const tabled = [...new Set(ROWS.filter((row) => row.tool === tool.name).map((row) => row.action))].sort();
    assert.deepEqual(tabled, declaredActions(tool), `${tool.name}: the table's actions are the ones it declares`);
    assert.equal(tool.name in UNGATED_PROBES, tabled.length === 0, `${tool.name}: a tool that declares none has a probe, and only such a tool`);
  }
  const names = tools.map((tool) => tool.name);
  for (const tabled of [...ROWS.map((row) => row.tool), ...Object.keys(UNGATED_PROBES)]) assert.ok(names.includes(tabled), `${tabled} is not a Leon tool`);
});

test("BULLPEN-759: a tool that declares none answers a system turn exactly as it answers Kevin's typed message", async () => {
  for (const [name, args] of Object.entries(UNGATED_PROBES)) {
    const replies: string[] = [];
    let readsTheTurn = false;
    for (const origin of [{ kind: 'kevin_telegram', messageId: 1, text: 'hello' }, { kind: 'system' }] as const) {
      const b = bench();
      b.turn.begin(origin);
      replies.push((await call(b, name, args)).replace(ISO_TIME, 'time'));
      b.turn.end();
      readsTheTurn ||= b.turnReads.length > 0;
    }
    assert.equal(replies[1], replies[0], name);
    assert.equal(readsTheTurn, READS_THE_TURN_WITHOUT_GATING.includes(name), `${name}: a tool that declares none reads the turn only when listed here`);
  }
});

test('BULLPEN-759: what each gated tool answers today to each kind of turn', async () => {
  for (const row of ROWS) assert.deepEqual(await acceptedBy(row), row.accepts, `${row.tool} (${row.action}), ${row.probe}`);
});

function buttonsSince(b: Bench, from: number): Notice[] {
  return b.notices.slice(from).filter((notice) => notice.buttons !== undefined);
}

async function refusedOnce(row: Row, kind: TurnKind): Promise<{ b: Bench; notice: Notice }> {
  const b = bench();
  await row.arrange?.(b);
  const origin = await originFor(b, row, kind);
  const before = b.notices.length;
  b.turn.begin(origin);
  await call(b, row.tool, row.args);
  await call(b, row.tool, row.args);
  b.turn.end();
  const [notice, another] = buttonsSince(b, before);
  const name = `${row.tool} (${row.action}), ${row.probe}, ${kind}`;
  assert.equal(another, undefined, `${name}: one open question`);
  assert.equal(row.happened(b, ''), false, `${name}: nothing was done`);
  return { b, notice: notice ?? assert.fail(`${name}: no button was sent`) };
}

async function performedBy(b: Bench, row: Row, message: OwnerMessage): Promise<boolean> {
  b.turn.begin(await originOf(b, message));
  const reply = await call(b, row.tool, row.args);
  b.turn.end();
  return row.happened(b, reply);
}

function tapOf(b: Bench, notice: Notice): OwnerMessage {
  const data = notice.buttons?.[0]?.data ?? assert.fail('no button');
  const text = buttonTapText(b.db, data) ?? assert.fail('the button has no text');
  assert.equal(recordAskTap(b.db, b.deps.redactor, data), 'first');
  return { text, messageId: 2, askTap: parseAskTap(data) ?? assert.fail('not an ask button') };
}

test('BULLPEN-795: each new refusal sends one button that a tap or a plain yes answers', async () => {
  for (const row of ROWS) {
    for (const kind of row.asks ?? []) {
      const name = `${row.tool} (${row.action}), ${row.probe}, ${kind}`;
      const tapped = await refusedOnce(row, kind);
      assert.match(tapped.notice.text, /go-ahead/, name);
      assert.equal(await performedBy(tapped.b, row, tapOf(tapped.b, tapped.notice)), true, `${name}: tap`);
      const replied = await refusedOnce(row, kind);
      const reply = /reply "([^"]+)"/.exec(replied.notice.text)?.[1] ?? assert.fail(`${name}: no reply offered`);
      assert.equal(await performedBy(replied.b, row, { text: reply, messageId: 3 }), true, `${name}: ${reply}`);
    }
  }
});

test('BULLPEN-795: a reply that names the action confirms it; a question, a no or an unrelated yes does not', async () => {
  const row = ROWS.find((each) => each.tool === 'update_ticket' && each.probe.includes('Ready ticket')) ?? assert.fail('row missing');
  const cases: readonly [string, boolean][] = [['yes, cancel it', true], ['cancel it', true], ['yes, cancel POUR-1', true], ['yes', false], ['cancel it?', false], ["don't cancel it", false], ['yes, cancel POUR-2', false], ['yes, hold it', false]];
  for (const [text, performed] of cases) {
    const { b } = await refusedOnce(row, 'system');
    assert.equal(await performedBy(b, row, { text, messageId: 3 }), performed, text);
  }
});

test('BULLPEN-795: tapping "Leave it" does nothing, and no typed reply confirms a button that never arrived', async () => {
  for (const tool of ['hold_ticket', 'hand_off_ticket', 'propose_prototype']) {
    const row = ROWS.find((each) => each.tool === tool) ?? assert.fail('row missing');
    const { b, notice } = await refusedOnce(row, 'question');
    const data = notice.buttons?.[1]?.data ?? assert.fail('no Leave it button');
    const text = buttonTapText(b.db, data) ?? assert.fail('the button has no text');
    recordAskTap(b.db, b.deps.redactor, data);
    assert.equal(await performedBy(b, row, { text, messageId: 2, askTap: parseAskTap(data) ?? assert.fail('not an ask button') }), false, `${tool}: Leave it`);
    if (tool !== 'hold_ticket') continue;
    const unsent = await refusedOnce(row, 'question');
    unsent.b.db.prepare('UPDATE notices SET sent = 0').run();
    assert.equal(await performedBy(unsent.b, row, { text: 'yes, hold POUR-1', messageId: 3 }), true, `${tool}: a typed instruction still holds`);
  }
});

test('BULLPEN-795: a tap does only what the button showed, and a late delivery is not an old tap', async () => {
  const row = ROWS.find((each) => each.tool === 'hold_ticket') ?? assert.fail('row missing');
  const { b, notice } = await refusedOnce(row, 'question');
  const changed = { ...row, args: { ...row.args, until: '23:00' } };
  assert.equal(await performedBy(b, changed, tapOf(b, notice)), false);
  const late = await refusedOnce(row, 'question');
  late.b.db.prepare('UPDATE events SET ts = ?').run(new Date(Date.now() - STALE_OFFER_AGE_MS).toISOString());
  assert.equal(await performedBy(late.b, row, tapOf(late.b, late.notice)), true);
});

test('BULLPEN-795: a message against closing closes no ticket of any status', async () => {
  const row = ROWS.find((each) => each.tool === 'update_ticket' && each.probe.includes('Ready ticket')) ?? assert.fail('row missing');
  for (const text of ["don't cancel POUR-1", 'cancel POUR-1?', '"cancel POUR-1"', 'never cancel POUR-1', 'POUR-1 should not be cancelled', "shouldn't close POUR-1", 'shouldnt close POUR-1', 'no, keep POUR-1, do not close it', "please don't", "don't do that", "don't get rid of it"]) {
    const b = bench();
    b.ticket.status = 'needs_spec';
    assert.equal(await performedBy(b, row, { text, messageId: 3 }), false, text);
  }
});

test('BULLPEN-795: an old go-ahead button brings up a fresh one', async () => {
  const row = ROWS.find((each) => each.tool === 'update_ticket' && each.probe.includes('Ready ticket')) ?? assert.fail('row missing');
  const { b, notice } = await refusedOnce(row, 'system');
  age(b, STALE_OFFER_AGE_MS);
  const before = b.notices.length;
  assert.equal(await performedBy(b, row, tapOf(b, notice)), false);
  const fresh = buttonsSince(b, before)[0] ?? assert.fail('no fresh button');
  assert.equal(await performedBy(b, row, tapOf(b, fresh)), true);
});

function readyCloseRow(): Row {
  return ROWS.find((each) => each.tool === 'update_ticket' && each.probe.includes('Ready ticket')) ?? assert.fail('row missing');
}

async function repliedIn(b: Bench, row: Row, origin: TurnOrigin): Promise<string> {
  b.turn.begin(origin);
  const reply = await call(b, row.tool, row.args);
  b.turn.end();
  return reply;
}

const DAY_MS = 24 * 60 * 60_000;
const SYSTEM_TURN: TurnOrigin = { kind: 'system' };

async function repeatsAfter(isLeft: boolean, ageMs: number): Promise<void> {
  const row = readyCloseRow();
  const name = `${isLeft ? 'Leave it' : 'unanswered'} after ${ageMs} ms`;
  const { b, notice } = await refusedOnce(row, 'system');
  if (isLeft) recordAskTap(b.db, b.deps.redactor, notice.buttons?.[1]?.data ?? assert.fail('no Leave it button'));
  age(b, ageMs);
  const before = b.notices.length;
  const unrelated = await originOf(b, { text: 'how is it going', messageId: 4 });
  for (const origin of [SYSTEM_TURN, unrelated]) {
    assert.match(await repliedIn(b, row, origin), isLeft ? /tapped "Leave it"/ : /Kevin has a "Cancel POUR-1" button/, name);
  }
  assert.equal(buttonsSince(b, before).length, 0, name);
  await repliedIn(b, row, await originOf(b, { text: 'should we cancel POUR-1?', messageId: 5 }));
  assert.equal(buttonsSince(b, before).length, 1, `${name}: he raised it himself`);
}

test('BULLPEN-805: an unanswered go-ahead button or a "Leave it" stops a repeat for days, until Kevin names the ticket again', async () => {
  const cases: readonly [boolean, number][] = [[false, STALE_OFFER_AGE_MS], [false, 2 * DAY_MS], [true, STALE_OFFER_AGE_MS], [true, 2 * DAY_MS]];
  for (const [isLeft, ageMs] of cases) await repeatsAfter(isLeft, ageMs);
});

function withRealNotifier(b: Bench, send: () => Promise<readonly number[]>, isQueueing: boolean): string[] {
  const shown: string[] = [];
  const notifier = createNotifier({
    db: b.db, redactor: b.deps.redactor, tz: 'America/Toronto', now: () => new Date(), decisionQueue: isQueueing, newsletter: isQueueing,
    send: async (text) => {
      const ids = await send();
      shown.push(text);
      return ids;
    },
  });
  b.deps.notify = async (notice) => {
    b.notices.push(notice);
    return notifier.notify(notice);
  };
  return shown;
}

test('BULLPEN-805: Leon is told when the go-ahead button did not reach Kevin, and the next refusal sends it again', async () => {
  const row = readyCloseRow();
  const b = bench();
  let isBroken = true;
  withRealNotifier(b, async () => (isBroken ? Promise.reject(new Error('Telegram said no')) : [7]), false);
  const failed = await repliedIn(b, row, SYSTEM_TURN);
  assert.match(failed, /did not reach Kevin/);
  assert.doesNotMatch(failed, /Kevin has a|do not ask him again/);
  assert.equal(b.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'error' AND json_extract(payload, '$.message') = 'Telegram said no'").get()?.['n'], 1);
  isBroken = false;
  assert.match(await repliedIn(b, row, SYSTEM_TURN), /Kevin has a "Cancel POUR-1" button/);
  assert.equal(b.notices.length, 2);

  for (const [result, told] of [['held', /did not reach Kevin/], ['no_topic', /did not reach Kevin/], ['deduped', /another question about this open/]] as const) {
    const unsent = bench();
    unsent.deps.notify = async (notice) => (unsent.notices.push(notice), result);
    for (const sends of [1, 2]) {
      assert.match(await repliedIn(unsent, row, SYSTEM_TURN), told, result);
      assert.equal(unsent.notices.length, sends, result);
    }
  }
});

test('BULLPEN-805: a go-ahead button still on its way is not called shown, and is asked again only once it is lost', async () => {
  const row = readyCloseRow();
  const retried = bench();
  withRealNotifier(retried, async () => Promise.reject(new SendFailure('Telegram is down', true, 0)), false);
  const queued = bench();
  withRealNotifier(queued, async () => [7], true);
  for (const b of [retried, queued]) {
    assert.match(await repliedIn(b, row, SYSTEM_TURN), /on its way to Kevin/);
    age(b, STALE_OFFER_AGE_MS);
    assert.match(await repliedIn(b, row, SYSTEM_TURN), /on its way to Kevin/);
    assert.equal(b.notices.length, 1);
  }
  retried.db.prepare('DELETE FROM notices').run();
  await repliedIn(retried, row, SYSTEM_TURN);
  assert.equal(retried.notices.length, 2, 'the notifier gave the message up');
  assert.match(await repliedIn(queued, row, await originOf(queued, { text: 'should we cancel POUR-1?', messageId: 5 })), /Kevin has a "Cancel POUR-1" button/);
  assert.equal(queued.db.prepare("SELECT COUNT(*) AS n FROM decision_queue WHERE state = 'waiting'").get()?.['n'], 0, 'the queued copy is withdrawn');
});

test('BULLPEN-805: a typed message closes a Ready ticket only when it asks to close that ticket', async () => {
  const row = readyCloseRow();
  const cases: readonly [string, boolean][] = [
    ['start POUR-1', false], ['POUR-1 looks good', false], ['cancel POUR-2, start POUR-1', false], ['start POUR-1 and cancel POUR-2', false],
    ['start POUR-1 once POUR-2 is done', false], ['cancel POUR-2', false],
    ['POUR-1: cancel it', true], ['POUR-1 is a duplicate, drop it', true], ['mark POUR-1 and POUR-2 as done', true], ['close these: POUR-2, POUR-1', true],
    ['POUR-1 can be closed', true], ['cancel POUR-1 when you get a chance', true], ['drop it', true],
  ];
  for (const [text, isClosed] of cases) {
    const b = bench();
    assert.equal(await performedBy(b, row, { text, messageId: 3 }), isClosed, text);
    assert.equal(buttonsSince(b, 0).length, isClosed ? 0 : 1, `${text}: a refusal sends one button`);
  }
});

const CASUAL_YESES = ['ok POUR-1', 'ya POUR-1', 'POUR-1: yes', '👌 POUR-1', '👍 POUR-1', 'yep, go ahead POUR-1', "let's do it POUR-1", 'POUR-1 looks good, thanks', 'absolutely POUR-1', 'ok pour 1', 'ok POUR-1 and POUR-9'];

function rowOf(tool: string, probe: string): Row {
  return ROWS.find((row) => row.tool === tool && row.probe === probe) ?? assert.fail(`${tool}: ${probe}`);
}

test('BULLPEN-788: with no question open, a casual yes naming a ticket does not queue, release or close it', async () => {
  const needsSpec = (b: Bench): void => { b.ticket.status = 'needs_spec'; };
  const cancelReady = rowOf('update_ticket', 'cancel a Ready ticket that waits on nobody');
  const rows: readonly Row[] = [
    { ...rowOf('add_to_queue', 'a ticket from outside'), args: { tickets: ['POUR-1'] }, typed: 'add POUR-1 to the queue', happened: (_b, reply) => reply.startsWith('POUR-1: added') },
    rowOf('release_hold', "Leon's own hold"),
    rowOf('hold_ticket', "a change to Leon's own hold"),
    rowOf('release_blocked_ticket', 'a ticket that waits on Kevin'),
    cancelReady,
    { ...cancelReady, probe: 'cancel a ticket with no spec', arrange: needsSpec },
    { ...cancelReady, probe: 'mark done a Ready ticket', args: CLOSE_DONE, typed: 'mark POUR-1 as done', happened: (b) => movedTo(b, 'done') },
    { ...cancelReady, probe: 'mark done a ticket with no spec', arrange: needsSpec, args: CLOSE_DONE, typed: 'mark POUR-1 as done', happened: (b) => movedTo(b, 'done') },
  ];
  for (const row of rows) {
    assert.equal(await answerIn(row, 'typed'), true, `${row.tool}, ${row.probe}: ${row.typed}`);
    for (const said of CASUAL_YESES) {
      const args = row.tool === 'release_blocked_ticket' ? { ...row.args, kevins_words: said } : row.args;
      assert.equal(await answerIn({ ...row, args, typed: said }, 'typed'), false, `${row.tool}, ${row.probe}: ${said}`);
    }
  }
});

test('BULLPEN-788: words that say what to do still queue or release the ticket they name, after a yes or without one', async () => {
  const cases: readonly [Row, readonly string[]][] = [
    [rowOf('add_to_queue', 'a ticket from outside'), ['approve POUR-21', 'ok, queue POUR-21', 'POUR-21 go', 'go ahead with POUR-21', 'POUR-21: accept it']],
    [rowOf('release_hold', "Leon's own hold"), ['POUR-1: release it', 'yes, release POUR-1', 'ok, lift the hold on POUR-1', 'POUR-1: accept it']],
    [rowOf('release_blocked_ticket', 'a ticket that waits on Kevin'), ['POUR-1: release it', 'ok, unblock POUR-1', 'approve POUR-1', 'POUR-1: move it to ready']],
  ];
  for (const [row, texts] of cases) {
    for (const said of texts) {
      const args = row.tool === 'release_blocked_ticket' ? { ...row.args, kevins_words: said } : row.args;
      assert.equal(await answerIn({ ...row, args, typed: said }, 'typed'), true, `${row.tool}: ${said}`);
    }
  }
});
