import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { getConversationSession, saveConversationSession } from '../store/conversations.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { createLeon, LEON_APOLOGY, LEON_MODEL, MAIN_CONVERSATION } from './agent.js';
import type { QueryFn } from './agent.js';
import { ASK_FIRST_CASES, LEON_SYSTEM_PROMPT } from './persona.js';

const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-value-123', PATH: '/usr/bin', HOME: '/home/bullpen' };
const SECRET = 'oauth-token-value-123';

// Compile-time check: the real SDK query satisfies the injected type.
const REAL_QUERY: QueryFn = query;
void REAL_QUERY;

type Script = SDKMessage[] | Error;

interface FakeQuery {
  fn: QueryFn;
  calls: Options[];
}

/** Test fixtures carry only the fields Leon reads; the cast is confined to these builders. */
function successResult(result: string, sessionId: string): SDKMessage {
  return { type: 'result', subtype: 'success', is_error: false, result, session_id: sessionId } as unknown as SDKMessage;
}

function errorResult(errors: string[]): SDKMessage {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, errors, session_id: 's-err' } as unknown as SDKMessage;
}

function initMessage(sessionId: string): SDKMessage {
  return { type: 'system', subtype: 'init', session_id: sessionId } as unknown as SDKMessage;
}

/** Each call consumes the next script: yields its messages, or throws its error before yielding anything. */
function fakeQuery(scripts: Script[]): FakeQuery {
  const calls: Options[] = [];
  const fn: QueryFn = (params) => {
    calls.push(params.options ?? {});
    const script = scripts.shift() ?? [];
    return (async function* (): AsyncGenerator<SDKMessage> {
      if (script instanceof Error) throw script;
      yield* script;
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

function setup(scripts: Script[]): { db: DatabaseSync; fake: FakeQuery; leon: ReturnType<typeof createLeon> } {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(SECRET);
  const fake = fakeQuery(scripts);
  const leon = createLeon({ query: fake.fn, db, redactor, tools: [PING_TOOL], env: ENV, cwd: '/data' });
  return { db, fake, leon };
}

test('handle resumes stored session and persists new session_id', async () => {
  const { db, fake, leon } = setup([[initMessage('s-2'), successResult('On it.', 's-2')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  await leon.handle('status?', 'telegram');
  assert.equal(fake.calls[0]?.resume, 's-1');
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-2');
});

test('first turn starts without resume', async () => {
  const { db, fake, leon } = setup([[successResult('Hello Kevin.', 's-new')]]);
  await leon.handle('hi', 'telegram');
  assert.equal(fake.calls[0]?.resume, undefined);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-new');
});

test('reply text returned and both messages logged', async () => {
  const { db, leon } = setup([[successResult('Dispatched POUR-7.', 's-1')]]);
  const reply = await leon.handle('ship the pour timer', 'telegram');
  assert.equal(reply, 'Dispatched POUR-7.');
  const messages = listEvents(db, 0, 10).filter((event) => event.kind === 'message');
  assert.deepEqual(messages.map((event) => [event.actor, event.payload['text']]), [
    ['kevin', 'ship the pour timer'],
    ['leon', 'Dispatched POUR-7.'],
  ]);
});

test('options pass tools: [] and allowedTools = mcp__bullpen__<each>', async () => {
  const { fake, leon } = setup([[successResult('ok', 's-1')]]);
  await leon.handle('hi', 'telegram');
  const options = fake.calls[0];
  assert.ok(options);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, ['mcp__bullpen__list_queue']);
  assert.equal(options.permissionMode, 'dontAsk');
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.model, LEON_MODEL);
  assert.equal(options.systemPrompt, LEON_SYSTEM_PROMPT);
  assert.equal(options.cwd, '/data');
  assert.deepEqual(options.env, ENV);
  assert.deepEqual(Object.keys(options.mcpServers ?? {}), ['bullpen']);
  assert.equal(options.pathToClaudeCodeExecutable, undefined);
});

test('error result returns an apology without secrets and keeps the session', async () => {
  const { db, leon } = setup([[initMessage('s-2'), errorResult([`boom ${SECRET}`])]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  const reply = await leon.handle('hi', 'telegram');
  assert.equal(reply, LEON_APOLOGY);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-1');
  const logged = listEvents(db, 0, 10);
  assert.deepEqual(logged.map((event) => event.kind), ['message', 'error']);
  assert.ok(!JSON.stringify(logged).includes(SECRET));
});

test('thrown query error returns the apology', async () => {
  const { leon } = setup([new Error('spawn failed')]);
  assert.equal(await leon.handle('hi', 'telegram'), LEON_APOLOGY);
});

test('a resume that fails before any message retries once without resume', async () => {
  const { db, fake, leon } = setup([new Error('No conversation found with session ID: s-gone'), [successResult('Back.', 's-fresh')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  const reply = await leon.handle('hi', 'telegram');
  assert.equal(reply, 'Back.');
  assert.deepEqual(fake.calls.map((options) => options.resume), ['s-gone', undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-fresh');
  const kevinMessages = listEvents(db, 0, 10).filter((event) => event.actor === 'kevin');
  assert.equal(kevinMessages.length, 1);
});

test('a resume that ends in an error result before init retries once without resume', async () => {
  const { db, fake, leon } = setup([[errorResult(['No conversation found with session ID: s-gone'])], [successResult('Back.', 's-fresh')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  assert.equal(await leon.handle('hi', 'telegram'), 'Back.');
  assert.deepEqual(fake.calls.map((options) => options.resume), ['s-gone', undefined]);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-fresh');
});

test('the fresh retry happens at most once', async () => {
  const { db, fake, leon } = setup([new Error('gone'), new Error('still failing'), [successResult('x', 's-x')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-gone');
  assert.equal(await leon.handle('hi', 'telegram'), LEON_APOLOGY);
  assert.equal(fake.calls.length, 2);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-gone');
});

test('a resumed turn that fails after init is not retried', async () => {
  const { db, fake, leon } = setup([[initMessage('s-1'), errorResult(['api error'])], [successResult('x', 's-x')]]);
  saveConversationSession(db, MAIN_CONVERSATION, 's-1');
  assert.equal(await leon.handle('hi', 'telegram'), LEON_APOLOGY);
  assert.equal(fake.calls.length, 1);
  assert.equal(getConversationSession(db, MAIN_CONVERSATION), 's-1');
});

test('persona names every ask-first case verbatim', () => {
  for (const name of ['F: Ambiguous directive', 'G: New infrastructure or money', 'H: Irreversible or destructive', 'I: Budget conflict', 'J: Work with no directive']) {
    assert.ok(LEON_SYSTEM_PROMPT.includes(name), name);
  }
  assert.equal(ASK_FIRST_CASES.length, 5);
  assert.match(LEON_SYSTEM_PROMPT, /never write code/);
  assert.match(LEON_SYSTEM_PROMPT, /Every dispatch names a directive/);
  assert.match(LEON_SYSTEM_PROMPT, /directive level only/);
});
