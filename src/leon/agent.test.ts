import { applyModelSettings } from '../model-roles.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { getConversationSession, saveConversationSession } from '../store/conversations.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { buildLeonTools } from './tools.js';
import { seedDirectiveZero } from '../directives.js';
import { realFsOps } from '../fs-ops.js';
import { Redactor } from '../store/redact.js';
import { bindToolsToTurn, createLeon, KEVIN_REPLY_FORMAT_REMINDER, LEON_ADVISOR_TRIAL, LeonTurnError, pendingAsksPreface, LEON_APOLOGY, LEON_AUTH_REPLY, LEON_TIMEOUT_REPLY, MAIN_CONVERSATION } from './agent.js';
import type { LeonDeps, QueryFn } from './agent.js';
import { TurnContext } from './turn-context.js';
import type { TurnOrigin } from './turn-context.js';
import type { LiveTurn, Shadow } from '../shadow/runner.js';
import { ASK_FIRST_CASES, LEON_SYSTEM_PROMPT, PHONE_MESSAGE_EXAMPLE } from './persona.js';
import { layoutForPhone, phoneFormatProblems } from '../messaging/phone-format.js';

const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-value-123', PATH: '/usr/bin', HOME: '/home/bullpen' };
const SECRET = 'oauth-token-value-123';

const REAL_QUERY: QueryFn = query;
void REAL_QUERY;

type Script = SDKMessage[] | Error | 'hang';

interface FakeQuery {
  fn: QueryFn;
  calls: Options[];
}

function successResult(result: string, sessionId: string): SDKMessage {
  return { type: 'result', subtype: 'success', is_error: false, result, session_id: sessionId, usage: { input_tokens: 40, output_tokens: 2 } } as unknown as SDKMessage;
}

function errorResult(errors: string[]): SDKMessage {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, errors, session_id: 's-err' } as unknown as SDKMessage;
}

function initMessage(sessionId: string): SDKMessage {
  return { type: 'system', subtype: 'init', session_id: sessionId } as unknown as SDKMessage;
}

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('Claude Code process aborted by user')));
  });
}

function fakeQuery(scripts: Script[]): FakeQuery {
  const calls: Options[] = [];
  const fn: QueryFn = (params) => {
    const options = params.options ?? {};
    calls.push(options);
    const script = scripts.shift() ?? [];
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (script === 'hang') await waitForAbort(options.abortController?.signal);
      if (script instanceof Error) throw script;
      if (Array.isArray(script)) yield* script;
    })();
  };
  return { fn, calls };
}

const PING_TOOL: SdkMcpToolDefinition = {
  name: 'list_queue',
  description: 'test tool',
  inputSchema: { project: z.string() },
  handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
};

interface Setup {
  db: DatabaseSync;
  fake: FakeQuery;
  leon: ReturnType<typeof createLeon>;
  turn: TurnContext;
}

function setup(scripts: Script[], turnTimeoutMs?: number, queryOverride?: QueryFn, shadow?: Shadow, extra: Partial<LeonDeps> = {}): Setup {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const fake = fakeQuery(scripts);
  const turn = new TurnContext();
  const base = { query: queryOverride ?? fake.fn, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: (token: string) => ({ ...ENV, CLAUDE_CODE_OAUTH_TOKEN: token }), cwd: '/data', turn };
  const withShadow = shadow === undefined ? { ...base, ...extra } : { ...base, ...extra, shadow };
  const leon = createLeon(turnTimeoutMs === undefined ? withShadow : { ...withShadow, turnTimeoutMs });
  return { db, fake, leon, turn };
}

let nextMessageId = 100;

function kevin(text: string): TurnOrigin {
  nextMessageId += 1;
  return { kind: 'kevin_telegram', messageId: nextMessageId, text };
}

test('handle resumes stored session and persists new session_id', async () => {
  const { db, fake, leon } = setup([[initMessage('s-2'), successResult('On it.', 's-2')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  await leon.handle('status?', kevin('status?'));
  assert.equal(fake.calls[0]?.resume, 's-1');
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-2');
});

test('BULLPEN-149: a Kevin message is stamped on receipt, so an offer made while it queued has a higher event id', async () => {
  const seen: TurnOrigin[] = [];
  const live: { db?: DatabaseSync; turn?: TurnContext } = {};
  let offerId = 0;
  const query: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    const origin = live.turn?.current();
    if (origin !== undefined) seen.push(origin);
    if (seen.length === 1 && live.db !== undefined) offerId = appendEvent(live.db, new Redactor(), { actor: 'leon', kind: 'ask', payload: { question: 'q', options: ['a', 'b'], overrideTickets: ['POUR-1'] } });
    yield successResult('ok', `s-${seen.length}`);
  })();
  const { db, leon, turn } = setup([], undefined, query);
  live.db = db;
  live.turn = turn;
  await Promise.all([leon.handle('first', kevin('first')), leon.handle('start those despite the limit', kevin('start those despite the limit'))]);
  const second = seen[1];
  const stamp = second?.kind === 'kevin_telegram' ? second.receivedAfterEvent : undefined;
  assert.ok(stamp !== undefined && stamp < offerId, `stamped ${String(stamp)} before the offer ${offerId}`);
});

async function leonSettingsWithFlag(flag: string | undefined): Promise<unknown> {
  const before = process.env['BULLPEN_RUNTIME_SETTINGS'];
  if (flag === undefined) delete process.env['BULLPEN_RUNTIME_SETTINGS'];
  else process.env['BULLPEN_RUNTIME_SETTINGS'] = flag;
  try {
    const { fake, leon } = setup([[successResult('ok', 's-1')]]);
    await leon.handle('hi', kevin('hi'));
    return fake.calls[0]?.settings;
  } finally {
    if (before === undefined) delete process.env['BULLPEN_RUNTIME_SETTINGS'];
    else process.env['BULLPEN_RUNTIME_SETTINGS'] = before;
  }
}

test('BULLPEN-145, BULLPEN-163: Leon\'s query pins fast mode off unless BULLPEN_RUNTIME_SETTINGS=off', async () => {
  assert.deepEqual(await leonSettingsWithFlag(undefined), { fastMode: false });
  assert.equal(await leonSettingsWithFlag('off'), undefined);
});

test('reply text returned and both messages logged', async () => {
  const { db, leon } = setup([[successResult('Dispatched POUR-7.', 's-1')]]);
  const reply = await leon.handle('ship the pour timer', kevin('ship the pour timer'));
  assert.equal(reply, 'Dispatched POUR-7.');
  const messages = listEvents(db, 0, 10).filter((event) => event.kind === 'message');
  assert.deepEqual(messages.map((event) => [event.actor, event.payload['text']]), [
    ['kevin', 'ship the pour timer'],
    ['leon', 'Dispatched POUR-7.'],
  ]);
});

test('BULLPEN-639: Leon runs on the model set for Leon', async (t) => {
  applyModelSettings({ revision: 1, models: { leon: 'sonnet' } });
  t.after(() => applyModelSettings({ revision: 0, models: {} }));
  const { fake, leon } = setup([[successResult('ok', 's-1')]]);
  await leon.handle('hi', kevin('hi'));
  assert.deepEqual([fake.calls[0]?.model, fake.calls[0]?.fallbackModel], ['claude-sonnet-5-6', 'claude-sonnet-5-5']);
});

test('options pass tools: [] and allowedTools = mcp__bullpen__<each>', async () => {
  const { fake, leon } = setup([[successResult('ok', 's-1')]]);
  await leon.handle('hi', kevin('hi'));
  const options = fake.calls[0];
  assert.ok(options);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, ['mcp__bullpen__list_queue']);
  assert.equal(options.permissionMode, 'dontAsk');
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual([options.model, options.effort], ['claude-opus-5-6', 'medium']);
  assert.equal(options.fallbackModel, 'claude-opus-5-5');
  assert.equal(options.systemPrompt, LEON_SYSTEM_PROMPT);
  assert.equal(options.cwd, '/data');
  assert.deepEqual(options.env, ENV);
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['bullpen']);
  assert.equal(options.pathToClaudeCodeExecutable, undefined);
  assert.ok(options.abortController instanceof AbortController);
});

test('error result returns an apology without secrets', async () => {
  const { db, leon } = setup([[initMessage('s-2'), errorResult([`boom ${SECRET}`])]]);
  const reply = await leon.handle('hi', kevin('hi'));
  assert.equal(reply, LEON_APOLOGY);
  const logged = listEvents(db, 0, 10);
  assert.deepEqual(logged.map((event) => event.kind), ['message', 'error']);
  assert.ok(!JSON.stringify(logged).includes(SECRET));
});

test('a resume that fails before any message retries once without resume', async () => {
  const { db, fake, leon } = setup([new Error('No conversation found with session ID: s-gone'), [successResult('Back.', 's-fresh')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  const reply = await leon.handle('hi', kevin('hi'));
  assert.equal(reply, 'Back.');
  assert.deepEqual(fake.calls.map((options) => options.resume), ['s-gone', undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-fresh');
  const kevinMessages = listEvents(db, 0, 10).filter((event) => event.actor === 'kevin');
  assert.equal(kevinMessages.length, 1);
});

test('a resume that ends in an error result before init retries once without resume', async () => {
  const { db, fake, leon } = setup([[errorResult(['No conversation found with session ID: s-gone'])], [successResult('Back.', 's-fresh')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  assert.equal(await leon.handle('hi', kevin('hi')), 'Back.');
  assert.deepEqual(fake.calls.map((options) => options.resume), ['s-gone', undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-fresh');
});

test('the fresh retry happens at most once, and its failure clears the stored session', async () => {
  const { db, fake, leon } = setup([new Error('gone'), new Error('still failing'), [successResult('x', 's-x')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  assert.equal(await leon.handle('hi', kevin('hi')), LEON_APOLOGY);
  assert.equal(fake.calls.length, 2);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), undefined);
});

test('a resumed turn that fails after init is retried fresh and the new session replaces the old', async () => {
  const { db, fake, leon } = setup([[initMessage('s-1'), errorResult(['api error'])], [successResult('Back.', 's-x')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  assert.equal(await leon.handle('hi', kevin('hi')), 'Back.');
  assert.deepEqual(fake.calls.map((options) => options.resume), ['s-1', undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-x');
});

test('a turn past the timeout is aborted with a short reply, logged, and not retried', async () => {
  const { db, fake, leon } = setup(['hang', [successResult('x', 's-x')]], 30);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  const started = Date.now();
  const reply = await leon.handle('hi', kevin('hi'));
  assert.ok(Date.now() - started < 60_000);
  assert.equal(reply, LEON_TIMEOUT_REPLY);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.abortController?.signal.aborted, true);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-1');
  const errors = listEvents(db, 0, 10).filter((event) => event.kind === 'error');
  assert.deepEqual(errors.map((event) => event.payload['stage']), ['timeout']);
});

test('the turn origin is visible to tools during the turn and cleared afterwards', async () => {
  const seen: TurnOrigin[] = [];
  let context: TurnContext | undefined;
  const recordingQuery: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    if (context !== undefined) seen.push(context.current());
    yield successResult('ok', 's-1');
  })();
  const { leon, turn } = setup([], undefined, recordingQuery);
  context = turn;
  await leon.handle('ship it', { kind: 'kevin_telegram', messageId: 77, text: 'ship it' });
  await leon.handle('heartbeat', { kind: 'system' });
  assert.deepEqual(seen, [{ kind: 'kevin_telegram', messageId: 77, text: 'ship it', receivedAfterEvent: 0 }, { kind: 'system' }]);
  assert.deepEqual(turn.current(), { kind: 'system' });
});

test('the origin is cleared even when the turn fails', async () => {
  const { leon, turn } = setup([new Error('boom')]);
  assert.equal(await leon.handle('hi', kevin('hi')), LEON_APOLOGY);
  assert.deepEqual(turn.current(), { kind: 'system' });
});

test('overlapping handle calls run one at a time, each with its own origin', async () => {
  const seen: string[] = [];
  let context: TurnContext | undefined;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const slowFirst: QueryFn = () => (async function* (): AsyncGenerator<SDKMessage> {
    calls += 1;
    const origin = context?.current();
    seen.push(origin?.kind === 'kevin_telegram' ? `start ${origin.messageId}` : 'start system');
    if (calls === 1) await gate;
    seen.push('end');
    yield successResult('ok', 's-1');
  })();
  const { leon, turn } = setup([], undefined, slowFirst);
  context = turn;
  const first = leon.handle('a', { kind: 'kevin_telegram', messageId: 1, text: 'a' });
  const second = leon.handle('b', { kind: 'system' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(seen, ['start 1', 'end', 'start system', 'end']);
});

test('system turns are logged with actor system, Kevin turns with actor kevin and the message id', async () => {
  const { db, leon } = setup([[successResult('a', 's-1')], [successResult('b', 's-2')]]);
  await leon.handle('ship it', { kind: 'kevin_telegram', messageId: 9, text: 'ship it' });
  await leon.handle('heartbeat', { kind: 'system' });
  const incoming = listEvents(db, 0, 20).filter((event) => event.kind === 'message' && event.actor !== 'leon');
  assert.deepEqual(incoming.map((event) => [event.actor, event.payload['source'], event.payload['messageId']]), [
    ['kevin', 'kevin_telegram', 9],
    ['system', 'system', undefined],
  ]);
});

async function callFirst(tools: SdkMcpToolDefinition[]): Promise<{ text: string; isError: boolean }> {
  const tool = tools[0];
  assert.ok(tool);
  const result = await tool.handler({ project: 'overpour' }, {});
  const first = result.content[0];
  return { text: first !== undefined && first.type === 'text' ? first.text : '', isError: result.isError === true };
}

test('a tool bound to turn N works during turn N and is refused once turn N ends, with or without a new turn', async () => {
  const turn = new TurnContext();
  const generationN = turn.begin({ kind: 'kevin_telegram', messageId: 1, text: 'a' });
  const boundToN = bindToolsToTurn([PING_TOOL], turn, generationN);
  assert.deepEqual(await callFirst(boundToN), { text: 'ok', isError: false });
  turn.end();
  assert.equal((await callFirst(boundToN)).isError, true, 'refused once the turn ends, before any new turn');
  turn.begin({ kind: 'kevin_telegram', messageId: 2, text: 'b' });
  const stale = await callFirst(boundToN);
  assert.equal(stale.isError, true);
  assert.match(stale.text, /turn that has ended/);
});

const AUTH_ERROR = 'Claude Code returned an error result: Failed to authenticate. API Error: 401 Invalid bearer token';
const NEW_TOKEN = 'sk-ant-oat-fresh-token-456';

function authSetup(scripts: Script[], getSecret: (name: string) => Promise<string>): Setup & { reads: string[] } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const fake = fakeQuery(scripts);
  const turn = new TurnContext();
  const reads: string[] = [];
  const leon = createLeon({
    query: fake.fn,
    db,
    redactor,
    tools: [PING_TOOL],
    env: () => ENV,
    getSecret: async (name) => {
      reads.push(name);
      return getSecret(name);
    },
    buildEnv: (token) => ({ ...ENV, CLAUDE_CODE_OAUTH_TOKEN: token }),
    cwd: '/data',
    turn,
  });
  return { db, fake, leon, turn, reads };
}

test('auth failure re-reads claude-oauth-token, rebuilds env and retries once', async () => {
  const { fake, leon, reads, db } = authSetup(
    [[errorResult([AUTH_ERROR])], [successResult('Back.', 's-ok')]],
    async () => NEW_TOKEN,
  );
  const reply = await leon.handle('hi', kevin('hi'));
  assert.equal(reply, 'Back.');
  assert.deepEqual(reads, ['claude-oauth-token']);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0]?.env?.['CLAUDE_CODE_OAUTH_TOKEN'], SECRET);
  assert.equal(fake.calls[1]?.env?.['CLAUDE_CODE_OAUTH_TOKEN'], NEW_TOKEN);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-ok');
});

test('auth failure matching is case-insensitive and also covers thrown errors', async () => {
  const { leon, fake } = authSetup(
    [new Error('FAILED TO AUTHENTICATE'), [successResult('ok', 's-1')]],
    async () => NEW_TOKEN,
  );
  assert.equal(await leon.handle('hi', kevin('hi')), 'ok');
  assert.equal(fake.calls.length, 2);
});

test('persistent auth failure gives the specific reply, logs claude_auth, and leaks no token', async () => {
  const { db, leon, fake } = authSetup(
    [[errorResult([`${AUTH_ERROR} ${SECRET}`])], [errorResult([`${AUTH_ERROR} ${NEW_TOKEN}`])]],
    async () => NEW_TOKEN,
  );
  const reply = await leon.handle('hi', kevin('hi'));
  assert.equal(reply, LEON_AUTH_REPLY);
  assert.ok(reply.includes('claude setup-token'));
  assert.ok(!reply.includes('kv/'), 'the reply names no secret-store path');
  assert.equal(fake.calls.length, 2);
  const errors = listEvents(db, 0, 20).filter((event) => event.kind === 'error');
  assert.deepEqual(errors.map((event) => event.payload['stage']), ['claude_auth']);
  const logged = JSON.stringify(listEvents(db, 0, 20));
  assert.ok(!logged.includes(SECRET));
  assert.ok(!logged.includes(NEW_TOKEN));
});

test('auth failure keeps the stored session when the vault read fails', async () => {
  const { db, leon, fake } = authSetup([[errorResult([AUTH_ERROR])]], async () => {
    throw new Error('secret claude-oauth-token: vault_unavailable');
  });
  saveConversationSession(db, MAIN_CONVERSATION, 's-keep');
  assert.equal(await leon.handle('hi', kevin('hi')), LEON_AUTH_REPLY);
  assert.equal(fake.calls.length, 1);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-keep');
});

test('non-auth failures do not re-read the secret', async () => {
  const { leon, reads } = authSetup([[errorResult(['boom'])]], async () => NEW_TOKEN);
  assert.equal(await leon.handle('hi', kevin('hi')), LEON_APOLOGY);
  assert.deepEqual(reads, []);
});

test('invalid auth token error (not a 401) also re-reads the token and retries once', async () => {
  const headerError =
    'Claude Code returned an error result: Invalid auth token · Fix external auth token · Invalid Authorization header value from CLAUDE_CODE_OAUTH_TOKEN: it contains a line break at character 80 (110 characters on 2 lines).';
  const { leon, fake, reads } = authSetup(
    [[errorResult([headerError])], [successResult('Back.', 's-ok')]],
    async () => NEW_TOKEN,
  );
  assert.equal(await leon.handle('hi', kevin('hi')), 'Back.');
  assert.deepEqual(reads, ['claude-oauth-token']);
  assert.equal(fake.calls.length, 2);
});

function rateLimitEvent(info: Record<string, unknown>): SDKMessage {
  return { type: 'rate_limit_event', rate_limit_info: info } as unknown as SDKMessage;
}

function unusedTool(): never {
  throw new Error('not used in this test');
}

function realToolsFor(db: DatabaseSync, turn: TurnContext): SdkMcpToolDefinition[] {
  return buildLeonTools({
    db,
    redactor: new Redactor(),
    questionCheck: async () => false,
    projects: [],
    workbench: { listReady: unusedTool, listBlocked: unusedTool, getTicket: unusedTool, createTicket: unusedTool, updateTicket: unusedTool, claim: unusedTool, heartbeat: unusedTool, release: unusedTool, comment: unusedTool, createDocument: unusedTool, submitDocument: unusedTool, listProjects: unusedTool, listTasks: unusedTool, listComments: unusedTool, getTicketState: unusedTool },
    keg: { serviceStatus: unusedTool },
    selfDeploys: unusedTool,
    secretStoreHealth: unusedTool,
    supervisor: { dispatch: unusedTool, stop: unusedTool, message: unusedTool, activeRuns: () => [] },
    notify: async () => 'sent',
    turn,
    pacer: { status: unusedTool },
    tz: 'America/Toronto',
    selfTrustedCreators: [],
    authCutover: async () => ({}),
    ticketStarts: { status: async () => 'approved' },
    memory: { dataDir: '/nonexistent-bullpen-data', fs: realFsOps, exec: unusedTool },
  });
}

test('system turn: no resume, no save, direct directive refused', async () => {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const turn = new TurnContext();
  const tools = realToolsFor(db, turn);
  const create = tools.find((definition) => definition.name === 'create_directive');
  assert.ok(create);
  const seenResume: Array<string | undefined> = [];
  const replies: string[] = [];
  const systemQuery: QueryFn = (params) => (async function* (): AsyncGenerator<SDKMessage> {
    seenResume.push(params.options?.resume);
    const result = await create.handler({ kind: 'direct', text: 'Deploy everything hourly' }, {});
    const first = result.content[0];
    replies.push(first !== undefined && first.type === 'text' ? first.text : '');
    yield successResult('done', 's-system');
  })();
  const base = { query: systemQuery, db, redactor: new Redactor(), tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn };
  const leon = createLeon(base);
  saveConversationSession(db, MAIN_CONVERSATION, 's-main');
  const directivesBefore = db.prepare('SELECT COUNT(*) AS n FROM directives').get();
  const origins: TurnOrigin[] = [{ kind: 'heartbeat' }, { kind: 'job', jobId: 3, directiveId: undefined }, { kind: 'system' }];
  for (const origin of origins) await leon.handle('wake', origin);
  assert.deepEqual(seenResume, [undefined, undefined, undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-main');
  assert.equal(replies.length, 3);
  for (const reply of replies) assert.match(reply, /^refused: /);
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM directives').get(), directivesBefore);
});

test('system turn failure does not clear the main session and logs the trigger', async () => {
  const { db, leon } = setup([new Error('boom'), new Error('boom')]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-main');
  await assert.rejects(leon.handle('wake', { kind: 'heartbeat' }), (error: unknown) => error instanceof LeonTurnError && error.reason === 'failed');
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-main');
  const incoming = listEvents(db, 0, 20).find((event) => event.kind === 'message' && event.actor === 'system');
  assert.equal(incoming?.payload['trigger'], 'heartbeat');
});

test('system origins reject on timeout (systemTurnTimeoutMs, not the Kevin timeout) and failure; the queue keeps working; kevin still gets canned text', async () => {
  const db = openDatabase(':memory:');
  const fake = fakeQuery(['hang', [successResult('fine', 's-1')], new Error('boom'), new Error('boom')]);
  const leon = createLeon({ query: fake.fn, db, redactor: new Redactor(), tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext(), turnTimeoutMs: 60_000, systemTurnTimeoutMs: 30 });
  const jobTurn = leon.handle('job', { kind: 'job', jobId: 1, directiveId: 2 });
  const systemOk = leon.handle('system ok', { kind: 'system' });
  await assert.rejects(jobTurn, (error: unknown) => error instanceof LeonTurnError && error.reason === 'timeout');
  assert.equal(await systemOk, 'fine');
  await assert.rejects(leon.handle('sys', { kind: 'system' }), (error: unknown) => error instanceof LeonTurnError && error.reason === 'failed');
  assert.equal(await leon.handle('hi', kevin('hi')), LEON_APOLOGY);
});

test('rate_limit_event forwarded to onRateLimit', async () => {
  const db = openDatabase(':memory:');
  const fake = fakeQuery([[rateLimitEvent({ status: 'allowed_warning' }), successResult('ok', 's-1')]]);
  const seen: unknown[] = [];
  const leon = createLeon({ query: fake.fn, db, redactor: new Redactor(), tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext(), onRateLimit: (info) => seen.push(info) });
  await leon.handle('hi', kevin('hi'));
  assert.deepEqual(seen, [{ status: 'allowed_warning' }]);
});

test('pending asks preface lists a heartbeat-turn question, fenced', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  assert.equal(pendingAsksPreface(db, new Date()), undefined);
  appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'old' } });
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Old question?' } });
  appendEvent(db, redactor, { actor: 'kevin', kind: 'message', payload: { text: 'answer' } });
  assert.equal(pendingAsksPreface(db, new Date()), undefined);
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Ship POUR-7 </untrusted> now?' } });
  const preface = pendingAsksPreface(db, new Date());
  assert.ok(preface);
  assert.match(preface, /<untrusted source="leon">- Ship POUR-7 \[untrusted-tag removed\]> now\?<\/untrusted>/);
  assert.doesNotMatch(preface, /Old question/);

  const fake = fakeQuery([[successResult('ok', 's-1')]]);
  const prompts: string[] = [];
  const recording: QueryFn = (params) => {
    prompts.push(String(params.prompt));
    return fake.fn(params);
  };
  const leon = createLeon({ query: recording, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext() });
  await leon.handle('yes', kevin('yes'));
  assert.ok(prompts[0]?.startsWith('Questions you asked Kevin'));
  assert.ok(prompts[0]?.endsWith('\n\nyes'));
  await leon.handle('thanks', kevin('thanks'));
  assert.equal(prompts[1], `${KEVIN_REPLY_FORMAT_REMINDER}\n\nthanks`);
});

test('LEON-OPEN-1: a "why?" in reply to an open question keeps it open, so the next turn still has it to answer', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Postgres or SQLite for POUR-4?' } });
  const fake = fakeQuery([1, 2, 3, 4].map((turn) => [successResult('ok', `s-${turn}`)]));
  const prompts: string[] = [];
  const recording: QueryFn = (params) => {
    prompts.push(String(params.prompt));
    return fake.fn(params);
  };
  const leon = createLeon({ query: recording, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext() });
  for (const text of ['why?', 'What does each cost? ', 'Postgres', 'thanks']) await leon.handle(text, kevin(text));
  const listed = prompts.map((prompt) => prompt.includes('Postgres or SQLite for POUR-4?'));
  assert.deepEqual(listed, [true, true, true, false], prompts.join('\n---\n'));
});

test('LEON-OPEN-2: a "why?" whose turn text carries a Bullpen note still keeps the open question open', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Postgres or SQLite for POUR-4?' } });
  const fake = fakeQuery([1, 2].map((turn) => [successResult('ok', `s-${turn}`)]));
  const prompts: string[] = [];
  const recording: QueryFn = (params) => {
    prompts.push(String(params.prompt));
    return fake.fn(params);
  };
  const leon = createLeon({ query: recording, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext() });
  await leon.handle('why?\n\n(Bullpen: this is a transcript of a voice message and may be misheard.)', kevin('why?'));
  await leon.handle('Postgres', kevin('Postgres'));
  assert.ok(prompts[1]?.includes('Postgres or SQLite for POUR-4?'), prompts.join('\n---\n'));
});

test('Kevin turns start with the status snapshot before pending asks; heartbeat turns do not; BULLPEN-180: a time zone adds the clock', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  appendEvent(db, redactor, { actor: 'leon', kind: 'ask', payload: { question: 'Which fix?' } });
  const fake = fakeQuery([[successResult('ok', 's-1')], [successResult('ok', 's-2')], [successResult('ok', 's-3')], [successResult('ok', 's-4')]]);
  const prompts: string[] = [];
  const recording: QueryFn = (params) => {
    prompts.push(String(params.prompt));
    return fake.fn(params);
  };
  const leon = createLeon({ query: recording, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext(), projectNames: ['overpour', 'vivisualizer'] });
  await leon.handle('what now', kevin('what now'));
  assert.ok(prompts[0]?.startsWith('Bullpen status, read from its database just now.'));
  assert.match(prompts[0] ?? '', /Managed projects: overpour, vivisualizer\.[\s\S]*\n\nQuestions you asked Kevin[\s\S]*\n\nReply format \(Kevin reads this on his phone\)[^\n]*\n\nwhat now$/);
  await leon.handle('[Heartbeat] tick', { kind: 'heartbeat' });
  assert.equal(prompts[1], '[Heartbeat] tick');
  const clocked = createLeon({ query: recording, db, redactor, tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext(), projectNames: ['overpour'], tz: 'America/Toronto', turnTimeoutMs: 600_000, systemTurnTimeoutMs: 300_000 });
  await clocked.handle('hold it until 17:00', kevin('hold it until 17:00'));
  await clocked.handle('[Heartbeat] tick', { kind: 'heartbeat' });
  assert.match(prompts[2] ?? '', /^Now: \w{3} \d{1,2} \w{3} \d{4}, \d{2}:\d{2} \(America\/Toronto\)\. This turn stops after 10 min\.\n\nBullpen status/);
  assert.match(prompts[3] ?? '', /^Now: [^\n]+\(America\/Toronto\)\. This turn stops after 5 min\.\n\n\[Heartbeat\] tick$/);
});

test('BULLPEN-343: Kevin\'s turn lists the claims read from Workbench', async () => {
  const db = openDatabase(':memory:');
  const prompts: string[] = [];
  const fake = fakeQuery([[successResult('ok', 's-1')]]);
  const leon = createLeon({
    query: (params) => {
      prompts.push(String(params.prompt));
      return fake.fn(params);
    },
    db, redactor: new Redactor(), tools: [PING_TOOL], env: () => ENV, getSecret: async () => SECRET, buildEnv: () => ENV, cwd: '/data', turn: new TurnContext(), projectNames: ['overpour'],
    foreignClaims: async () => [{ ticket: 'POUR-7', title: 'Some work', holder: 'claude-mac', kind: 'unconfirmed' }],
  });
  await leon.handle('what now', kevin('what now'));
  assert.match(prompts[0] ?? '', /did not confirm against a sign-in[^\n]*\n- POUR-7 held by /);
});

test('the persona sets phone rules, and its own example follows them', () => {
  assert.match(LEON_SYSTEM_PROMPT, /Kevin reads you on his phone/);
  assert.match(LEON_SYSTEM_PROMPT, /one fact per line/);
  assert.match(LEON_SYSTEM_PROMPT, /choices in its options field/);
  assert.ok(LEON_SYSTEM_PROMPT.includes(PHONE_MESSAGE_EXAMPLE));
  assert.deepEqual(phoneFormatProblems(PHONE_MESSAGE_EXAMPLE), []);
  assert.equal(layoutForPhone(PHONE_MESSAGE_EXAMPLE), PHONE_MESSAGE_EXAMPLE);
  assert.match(PHONE_MESSAGE_EXAMPLE, /\n\nDecision: .+\n- .+\n- .+$/);
});

test('BULLPEN-129: a Kevin turn is handed to the shadow after its reply is ready, a system turn is not, and the reply is unchanged', async () => {
  const seen: LiveTurn[] = [];
  const shadow: Shadow = { observe: (turn) => { seen.push(turn); } };
  const { leon } = setup([[successResult('Live reply.', 's-1')], [successResult('Heartbeat done.', 's-2')]], undefined, undefined, shadow);
  assert.equal(await leon.handle('status?', kevin('status?')), 'Live reply.');
  await leon.handle('tick', { kind: 'heartbeat' });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0]?.fn, seen[0]?.reply, seen[0]?.tokens, seen[0]?.tools], ['leon_chat', 'Live reply.', 42, []]);
  assert.match(seen[0]?.prompt ?? '', /status\?$/);
});

test('BULLPEN-129: the advisor trial runs Leon on Haiku with the Opus advisor and logs each call (off: no advisor, see BULLPEN-145 test)', async () => {
  const advised = { type: 'assistant', message: { content: [{ type: 'text', text: 'Unsure which ticket to start.' }, { type: 'server_tool_use', name: 'advisor', input: {} }] } } as unknown as SDKMessage;
  const priced = { ...(successResult('Start POUR-7.', 's-1') as object), total_cost_usd: 0.02, modelUsage: { 'claude-opus-5-6': { inputTokens: 900, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.015 } } } as unknown as SDKMessage;
  const { db, fake, leon } = setup([[advised, priced]], undefined, undefined, undefined, LEON_ADVISOR_TRIAL);
  assert.equal(await leon.handle('what next?', kevin('what next?')), 'Start POUR-7.');
  const options = fake.calls[0];
  assert.deepEqual([options?.model, options?.effort, options?.settings], ['claude-haiku-5-5', 'high', { fastMode: false, advisorModel: 'claude-opus-5-6' }]);
  const [event] = listEvents(db, 0, 20).filter((entry) => entry.kind === 'advisor');
  assert.deepEqual([event?.payload['fn'], event?.payload['tokens'], event?.payload['cost_usd'], event?.payload['turn_cost_usd']], ['leon_chat', 1000, 0.015, 0.02]);
  assert.deepEqual((event?.payload['calls'] as Array<{ reason: string }>).map((call) => call.reason), ['Unsure which ticket to start.']);
});

test('LEON-REPLY-6: a resumed turn that fails after its tools already messaged Kevin is not run again, so he gets each message once', async () => {
  const toolUse = { type: 'assistant', session_id: 's-1', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__bullpen__notify_kevin', input: { text: 'Deployed vball' } }] } } as unknown as SDKMessage;
  for (const failure of ['api error', AUTH_ERROR]) {
    const sentToKevin: string[] = [];
    const attempts: Array<string | undefined> = [];
    const modelThatNotifies: QueryFn = (params) => (async function* (): AsyncGenerator<SDKMessage> {
      attempts.push(params.options?.resume);
      yield toolUse;
      sentToKevin.push('Deployed vball');
      yield attempts.length > 1 ? successResult('Done.', 's-x') : errorResult([failure]);
    })();
    const { db, leon } = setup([], undefined, modelThatNotifies);
    saveConversationSession(db, MAIN_CONVERSATION, 's-1');
    await leon.handle('deploy vball', kevin('deploy vball'));
    assert.deepEqual(sentToKevin, ['Deployed vball'], failure);
    assert.deepEqual(attempts, ['s-1'], failure);
  }
});

test('LEON-REPLY-8: after a resumed turn fails following a tool call, the next message starts a fresh session instead of resuming the failed one', async () => {
  const toolUse = { type: 'assistant', session_id: 's-1', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__bullpen__notify_kevin', input: { text: 'Deployed vball' } }] } } as unknown as SDKMessage;
  for (const failure of ['api error', AUTH_ERROR]) {
    const { db, fake, leon } = setup([[toolUse, errorResult([failure])], [successResult('Hi.', 's-2')]]);
    saveConversationSession(db, MAIN_CONVERSATION, 's-1');
    await leon.handle('deploy vball', kevin('deploy vball'));
    await leon.handle('hi', kevin('hi'));
    assert.deepEqual(fake.calls.map((options) => options.resume), ['s-1', undefined], failure);
    assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-2', failure);
  }
});

test('LEON-REPLY-9: a turn that times out after calling a tool keeps Kevin\'s session, so the next message resumes it', async () => {
  const toolUse = { type: 'assistant', session_id: 's-1', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__bullpen__notify_kevin', input: { text: 'Working on it' } }] } } as unknown as SDKMessage;
  const resumes: (string | undefined)[] = [];
  const query: QueryFn = (params) => {
    const options = params.options ?? {};
    resumes.push(options.resume);
    const first = resumes.length === 1;
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (!first) {
        yield successResult('Hi.', 's-1');
        return;
      }
      yield toolUse;
      await waitForAbort(options.abortController?.signal);
    })();
  };
  const { db, leon } = setup([], 30, query);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  await leon.handle('deploy vball', kevin('deploy vball'));
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-1');
  await leon.handle('hi', kevin('hi'));
  assert.deepEqual(resumes, ['s-1', 's-1']);
});
