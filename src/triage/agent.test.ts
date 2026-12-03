import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from '../leon/agent.js';
import { runTriageQuery, TRIAGE_MAX_TURNS, TRIAGE_MCP_SERVER, TRIAGE_MODEL } from './agent.js';

type ToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

interface Capture {
  options: Options[];
  prompts: unknown[];
  tools: SdkMcpToolDefinition[];
  results: ToolResult[];
}

function capturingServer(capture: Capture): (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance {
  return (tools) => {
    capture.tools = tools;
    return createSdkMcpServer({ name: TRIAGE_MCP_SERVER, version: '1.0.0', tools });
  };
}

function scriptedQuery(capture: Capture, inputs: unknown[], result: SDKMessage): QueryFn {
  return (params) => {
    capture.options.push(params.options ?? {});
    capture.prompts.push(params.prompt);
    return (async function* (): AsyncGenerator<SDKMessage> {
      const tool = capture.tools[0];
      assert.ok(tool);
      for (const input of inputs) capture.results.push(await tool.handler(input as Record<string, unknown>, {}));
      yield result;
    })();
  };
}

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's' } as unknown as SDKMessage;
const FAILURE = { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['max turns'], session_id: 's' } as unknown as SDKMessage;

function newCapture(): Capture {
  return { options: [], prompts: [], tools: [], results: [] };
}

test('the query is text-only: cheap model, only submit_decision, no built-in tools, no settings, not persisted', async () => {
  const capture = newCapture();
  await runTriageQuery({ query: scriptedQuery(capture, [], SUCCESS), buildServer: capturingServer(capture) }, 'triage POUR-5');
  const options = capture.options[0];
  assert.equal(options?.model, TRIAGE_MODEL);
  assert.equal(TRIAGE_MODEL, 'claude-haiku-5-5');
  assert.equal(options?.maxTurns, TRIAGE_MAX_TURNS);
  assert.deepEqual(options?.tools, []);
  assert.deepEqual(options?.allowedTools, ['mcp__bullpen-triage__submit_decision']);
  assert.deepEqual(options?.settingSources, []);
  assert.equal(options?.permissionMode, 'dontAsk');
  assert.equal(options?.persistSession, false);
  assert.deepEqual(capture.tools.map((tool) => tool.name), ['submit_decision']);
  assert.equal(capture.prompts[0], 'triage POUR-5');
});

test('the first well-formed submission is kept; a malformed one gets an error the model can correct; a second is refused', async () => {
  const capture = newCapture();
  const decision = { action: 'ready', acceptance: 'Works' };
  const result = await runTriageQuery({
    query: scriptedQuery(capture, [{ action: 'maybe' }, decision, { action: 'blocked' }], SUCCESS),
    buildServer: capturingServer(capture),
  }, 'p');
  assert.deepEqual(result, { submitted: decision, failure: undefined });
  assert.deepEqual(capture.results.map((item) => item.isError === true), [true, false, true]);
});

test('a failed query with no submission reports why', async () => {
  const capture = newCapture();
  const result = await runTriageQuery({ query: scriptedQuery(capture, [], FAILURE), buildServer: capturingServer(capture) }, 'p');
  assert.deepEqual(result, { submitted: undefined, failure: 'error_max_turns: max turns' });
});

test('the tool refuses calls after the query ended', async () => {
  const capture = newCapture();
  await runTriageQuery({ query: scriptedQuery(capture, [], SUCCESS), buildServer: capturingServer(capture) }, 'p');
  const late = await capture.tools[0]?.handler({ action: 'ready' }, {});
  assert.equal(late?.isError, true);
});
