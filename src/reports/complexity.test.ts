import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { CreateDocumentInput, WorkbenchTicket } from '../clients/workbench.js';
import { applyModelSettings } from '../model-roles.js';
import type { JobRunResult } from '../scheduler/scheduler.js';
import { NO_CUTOVER } from '../creator-auth.js';
import { openDatabase } from '../store/db.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { complexityReport } from './complexity.js';
import { HELD_OUT } from './held-out.js';
import { createReportRunner } from './weekly.js';

const HOUR = 3_600;
const DAY = 24 * HOUR;
const TUE = new Date('2027-01-05T07:00:00Z');
const NEXT_TUE = new Date('2027-01-12T07:00:00Z');
const THIRD_TUE = new Date('2027-01-19T07:00:00Z');
const COORDINATOR = 'bullpen-coord-alpha-X';
const JOB: Job = {
  id: 1, name: 'weekly-complexity-report', kind: 'report', schedule: 'every 60m', prompt: '', delivery: 'none', active: true, directiveId: undefined, lastFireAt: undefined,
};

interface Finished {
  id: string;
  complexity: number | null;
  hours: number;
  daysAgo?: number;
  sentBack?: boolean;
  run?: { usd: number; hours: number | undefined };
}

interface Harness {
  clock: { now: Date };
  docs: CreateDocumentInput[];
  options: Options[];
  prompts: string[];
  score: (id: string, reference: number) => number | undefined;
  runStatsStatus: string;
  run: () => Promise<JobRunResult>;
}

function harness(finished: readonly Finished[] = []): Harness {
  const db = openDatabase(':memory:');
  const events: object[] = [];
  const tasks = finished.map(({ id, complexity, hours, daysAgo = 2, sentBack = false, run }) => {
    const start = TUE.getTime() / 1_000 - daysAgo * DAY;
    const add = (hour: number, kind: string, body: object): void => {
      events.push({ id: events.length + 1, task_id: id, kind, actor: COORDINATOR, created_at: start + hour * HOUR, body: JSON.stringify(body) });
    };
    add(0, 'created', { status: 'ready' });
    add(1, 'claim', {});
    add(1 + hours, 'updated', { status: 'done' });
    if (sentBack) {
      add(2 + hours, 'updated', { status: 'ready' });
      add(3 + hours, 'claim', {});
      add(4 + hours, 'updated', { status: 'done' });
    }
    if (run !== undefined) {
      db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, cost_usd, cost_complete) VALUES (?, 'alpha', ?, 0, 'ended', ?, ?, 1)").run(id, id, TUE.toISOString(), run.usd);
      if (run.hours !== undefined) {
        db.prepare("INSERT INTO run_reports (run_id, agent, ticket, turns, tool_calls, started_at_ms, seen_at_ms) VALUES (?, 'a', ?, 1, 1, 0, ?)").run(id, id, run.hours * HOUR * 1_000);
      }
    }
    return { id, project_id: 'alpha', title: 'A ticket', labels: [], work_type: 'planned', complexity, created_at: start, completed_at: start + 9 * HOUR };
  });
  let tools: SdkMcpToolDefinition[] = [];
  const h: Harness = {
    clock: { now: TUE }, docs: [], options: [], prompts: [], score: (_id, reference) => reference, runStatsStatus: 'ready', run: () => runner(JOB, h.clock.now),
  };
  const report = complexityReport({
    db, redactor: new Redactor(), now: () => h.clock.now,
    history: { listDoneTasks: async () => tasks, listEvents: async () => events },
    getTicket: async (id) => ({
      id, title: `Title of ${id}`, description: 'Text', acceptance: '', labels: [], priority: 2, complexity: 9, status: id === 'INFRA-196' ? h.runStatsStatus : 'done',
    }) as unknown as WorkbenchTicket,
    authCutover: async () => NO_CUTOVER,
    query: (params) => {
      const prompt = String(params.prompt);
      h.options.push(params.options ?? {});
      h.prompts.push(prompt);
      const id = /Title of (BULLPEN-\d+)/.exec(prompt)?.[1] ?? '';
      return (async function* (): AsyncGenerator<SDKMessage> {
        const complexity = h.score(id, HELD_OUT[id] ?? 0);
        if (complexity === undefined) throw new Error('model unavailable');
        await tools[0]?.handler({ action: 'ready', complexity }, {});
      })();
    },
    buildServer: (built) => {
      tools = built;
      return createSdkMcpServer({ name: 'bullpen-triage', version: '1.0.0', tools: built });
    },
  });
  const runner = createReportRunner({
    db, redactor: new Redactor(), now: () => h.clock.now, activeRuns: () => 0, pacer: { admit: async () => ({ allow: true, band: 'overnight' }) },
    createDocument: async (input) => ({ id: `DOC-${h.docs.push(input)}`, version: 1, revision: 1 }),
    submitDocument: () => Promise.reject(new Error('this report needs no review')),
    readDocument: () => Promise.reject(new Error('this report needs no review')),
    digest: { add: () => Promise.reject(new Error('this report is not published')) },
  }, [report]);
  return h;
}

function assertShows(content: string | undefined, expected: readonly string[]): void {
  for (const line of expected) assert.ok(content?.includes(line), `${line}\n---\n${content}`);
}

test('BULLPEN-234: each score level is shown with its real time, rework, run cost and run time, and unknown figures are not guessed', async () => {
  const many = (prefix: string, complexity: number, hours: number): Finished[] => [1, 2, 3, 4, 5].map((n) => ({ id: `${prefix}-${n}`, complexity, hours, daysAgo: 20 }));
  const h = harness([
    { id: 'A-1', complexity: 2, hours: 1, run: { usd: 1, hours: 0.5 } },
    { id: 'A-2', complexity: 2, hours: 3, sentBack: true, run: { usd: 3, hours: undefined } },
    { id: 'A-3', complexity: 5, hours: 4 },
    { id: 'A-4', complexity: null, hours: 4 },
    ...many('B', 3, 6), ...many('C', 4, 2),
  ]);
  assert.equal(await h.run(), 'ok');
  assert.equal(h.docs[0]?.title, 'Weekly complexity report 2027-01-05');
  assertShows(h.docs[0]?.content, [
    '2026-12-29 to 2027-01-05: 3 finished tickets had a score, 1 had none and are left out.',
    '| 2 | 2 | 2.0 h (2) | 50% (2) | $2.00 (2) | 30 min (1) |', '| 5 | 1 | 4.0 h (1) | 0% (1) | unknown | unknown |', 'Too few tickets to say',
    '| 3 | 5 | 6.0 h (5) |', 'Out of order: level 4 was quicker than level 3',
    'changes only after Kevin approves a proposal',
  ]);
});

test('BULLPEN-234: the held-out tickets are scored by Tess\'s own prompt each week and a shift against earlier checks is called drift', async (t) => {
  const h = harness();
  await h.run();
  assert.equal(h.prompts.length, Object.keys(HELD_OUT).length);
  assert.match(String(h.options[0]?.systemPrompt), /You are Tess[\s\S]*Complexity rubric/);
  assert.ok(h.prompts.every((prompt) => !prompt.includes('complexity')), 'the score already on a ticket is not shown to Tess');
  assertShows(h.docs[0]?.content, ['Against the last check: nothing to compare with yet', 'off by 0.0 levels on average', '| BULLPEN-37 | 8 | - | - | 8 |']);

  h.clock.now = NEXT_TUE;
  h.score = (id, reference) => (id === 'BULLPEN-14' ? undefined : reference - 1);
  await h.run();
  assertShows(h.docs[1]?.content, [
    'Against the last check: -1.0 levels on average over 15 tickets, **drift**', 'Against the first check with this prompt and model: -1.0', 'off by 1.0 levels on average, leaning -1.0',
    '| BULLPEN-37 | 8 | 8 | 8 | 7 |', '| BULLPEN-14 | 8 | 8 | 8 | - |', '- BULLPEN-14: model unavailable',
  ]);
  assert.ok(!h.docs[1]?.content.includes('prompt or model changed'));

  t.after(() => applyModelSettings({ revision: 0, models: {} }));
  applyModelSettings({ revision: 1, models: { triage: 'sonnet' } });
  h.clock.now = THIRD_TUE;
  await h.run();
  assertShows(h.docs[2]?.content, [
    'Tess\'s prompt or model changed since the last check', 'Against the first check with this prompt and model: nothing to compare with yet', '| BULLPEN-37 | 8 | - | 7 | 7 |',
  ]);
});

test('BULLPEN-234: a failed drift check still saves the figures, and the missing Manta run figures are named until they are read', async () => {
  const cases = [['ready', 'Manta cannot give run cost and time yet (INFRA-196 is ready)'], ['done', 'does not read them yet']] as const;
  for (const [status, expected] of cases) {
    const h = harness([{ id: 'A-1', complexity: 2, hours: 1 }]);
    h.score = () => undefined;
    h.runStatsStatus = status;
    assert.equal(await h.run(), 'ok', status);
    assertShows(h.docs[0]?.content, ['| 2 | 1 | 1.0 h (1) |', 'The drift check failed', expected]);
  }
});
