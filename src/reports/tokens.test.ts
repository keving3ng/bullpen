import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { CreateDocumentInput } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { seedBuiltinJobs } from '../store/jobs.js';
import type { Job } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { tokenReport } from './tokens.js';
import { createReportRunner } from './weekly.js';
import type { JobRunResult } from '../scheduler/scheduler.js';

const TUE_0200 = new Date('2027-01-05T07:00:00Z');
const JOB: Job = {
  id: 1, name: 'weekly-token-report', kind: 'report', schedule: 'every 60m', prompt: '', delivery: 'none', active: true, directiveId: undefined, lastFireAt: undefined,
};
const DAY_MS = 24 * 60 * 60_000;
const DAYS_SHOWN = 16;
const FIRST_SHOWN = '2026-12-21';
const LAST_WEEK_DAY = '2027-01-03';

function dayAfter(offset: number): string {
  return new Date(Date.parse(`${FIRST_SHOWN}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

function toolKind(calls: number, seconds: number, hours: number): Record<string, number> {
  return { calls, median_s: seconds, p95_s: seconds * 10, p99_s: seconds * 20, blocked_hours: hours };
}

const EARLIER_TOOL_WEEK = { week: '2026-12-21', calls: 30, sleep_checked: false, kinds: { tests: toolKind(20, 10, 8), docker: toolKind(10, 1, 2) } };
const TOOL_WEEK = { week: '2026-12-28', calls: 36, sleep_checked: true, kinds: { tests: toolKind(30, 14, 5), git: toolKind(6, 0.5, 1) } };

function spend(macReportedThrough: string, extraGaps: string[] = [], toolWeeks?: unknown): unknown {
  const days = Array.from({ length: DAYS_SHOWN }, (_, index) => dayAfter(index));
  const lateMac = (day: string): boolean => macReportedThrough <= day;
  return {
    tool_weeks: toolWeeks,
    sources: [{ id: 'mac_claude', label: 'Claude on your Mac', reported_through: macReportedThrough }],
    periods: {
      day: days.map((day) => ({
        start: day, equivalent_usd: day < '2026-12-28' ? 200 : 100, paid_usd: 7, by_source: { mac_claude: day < '2026-12-28' ? 200 : 100 },
        gaps: [...(day === LAST_WEEK_DAY ? extraGaps : []), lateMac(day) ? 'Claude on your Mac: not fully reported for this period yet.' : 'OpenRouter use is not in the list price total; only what you paid for it is shown.'],
      })),
    },
    counters: {
      first_day: FIRST_SHOWN, reported_through: macReportedThrough,
      days: days.map((day) => ({
        day, claude_calls: 100, wait_calls: 3, unpriced_calls: 0, advisor: { sub: { calls: 2, usd: 1 } },
        subagent_models: { 'claude-sonnet-5-6': { calls: 5, usd: 3 }, 'claude-opus-5-6': { calls: 5, usd: 1 } },
        context_bands: { '<50k': { calls: 100, usd: 5 } }, reviews: { passed: 3, failed: 1, unclear: 2 },
        tickets_reviewed_7d: 35, tickets_rereviewed_7d: 7,
      })),
    },
  };
}

interface Harness {
  docs: CreateDocumentInput[];
  options: Options[];
  prompts: string[];
  run: () => Promise<JobRunResult>;
}

function harness(macReportedThrough: string, ideas: Array<Record<string, unknown>> | Error, extraGaps: string[] = [], toolWeeks?: unknown): Harness {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, 30);
  const docs: CreateDocumentInput[] = [];
  const options: Options[] = [];
  const prompts: string[] = [];
  let tools: SdkMcpToolDefinition[] = [];
  const report = tokenReport({
    query: (params) => {
      options.push(params.options ?? {});
      prompts.push(String(params.prompt));
      return (async function* (): AsyncGenerator<SDKMessage> {
        if (ideas instanceof Error) throw ideas;
        await tools[0]?.handler({ ideas }, {});
      })();
    },
    readSpend: async () => spend(macReportedThrough, extraGaps, toolWeeks),
    buildServer: (built) => {
      tools = built;
      return createSdkMcpServer({ name: 'bullpen-ideas', version: '1.0.0', tools: built });
    },
  });
  const runner = createReportRunner({
    db, redactor: new Redactor(), now: () => TUE_0200, activeRuns: () => 0, pacer: { admit: async () => ({ allow: true, band: 'overnight' }) },
    createDocument: async (input) => ({ id: `DOC-${docs.push(input)}`, version: 1, revision: 1 }),
    submitDocument: () => Promise.reject(new Error('this report needs no review')),
    readDocument: () => Promise.reject(new Error('this report needs no review')),
    digest: { add: () => Promise.reject(new Error('this report is not published')) },
  }, [report]);
  return { docs, options, prompts, run: () => runner(JOB, TUE_0200) };
}

function idea(title: string, saving: number): Record<string, unknown> {
  return { title, what: 'Change one thing.', saving_usd_per_week: saving, risk: 'low', risk_why: 'Easy to undo.' };
}

function assertShows(content: string, expected: readonly string[]): void {
  for (const line of expected) assert.ok(content.includes(line), `${line}\n---\n${content}`);
}

test('BULLPEN-596: code writes the week\'s numbers against the week before and the 27 December baseline, then ranked ideas and choices', async () => {
  const h = harness('2027-01-04', [idea('Smaller idea', 10), idea('Bigger idea', 50)]);
  assert.equal(await h.run(), 'ok');
  assert.equal(h.docs[0]?.title, 'Weekly token report 2027-01-05');
  const content = h.docs[0]?.content ?? '';
  assertShows(content, [
    `Covers 2026-12-28 to ${LAST_WEEK_DAY}`, '| Claude on your Mac | $700 | $1,400 |', '| **Total at list price** | $700 | $1,400 |',
    '| **What you really paid** | $49 | $49 |', 'down $700 (50%)', '425 ($311) | 14 ($7) | 14 ($7)', 'not recorded | 75% | 75%',
    'about 4.4% | 3.0% | 3.0%', '41% (217 of 531) | 25% (7 of 28, 14 unclear)', '39 of 146 (27%) | 7 of 35 (20%)', 'about $23 | $40 | $20',
  ]);
  assert.ok(!content.includes('## Missing information'));
  assert.ok(content.indexOf('Bigger idea') < content.indexOf('Smaller idea'));
  assert.ok(content.endsWith('- Idea 1, "Bigger idea": yes or no?\n- Idea 2, "Smaller idea": yes or no?'), content);
  assert.deepEqual([h.options[0]?.model, h.options[0]?.maxBudgetUsd, h.options[0]?.tools, h.options[0]?.allowedTools],
    ['claude-sonnet-5-6', 2, [], ['mcp__bullpen-ideas__submit_ideas']]);
  assert.match(String(h.options[0]?.systemPrompt), /refused shortening long conversations at 200k/);
  assert.ok(h.prompts[0]?.includes('| Claude on your Mac | $700 | $1,400 |'));
});

test('BULLPEN-596: when the Mac has not reported, totals are marked incomplete, counts are withheld and no change is claimed', async () => {
  const h = harness(LAST_WEEK_DAY, []);
  await h.run();
  const content = h.docs[0]?.content ?? '';
  assertShows(content, [
    '## Missing information', 'did not send complete helper, review and waiting counts for this week', 'at least $700 (incomplete) | $1,400',
    'No change figure', '425 ($311) | 14 ($7) | not reported', 'did not report these figures',
  ]);
});

test('BULLPEN-596: a gap that names no source marks every area and the per-ticket figure incomplete', async () => {
  const h = harness('2027-01-04', [], ['3 records have no price and are left out.']);
  await h.run();
  const content = h.docs[0]?.content ?? '';
  assertShows(content, ['| Claude on your Mac | at least $700 (incomplete) | $1,400 |', 'about $23 | $40 | not reported']);
});

test('BULLPEN-596: a failed idea step still saves the numbers', async () => {
  const h = harness('2027-01-04', new Error('model unavailable'));
  assert.equal(await h.run(), 'ok');
  assertShows(h.docs[0]?.content ?? '', ['| **Total at list price** | $700 | $1,400 |', 'idea step failed (nothing was submitted: model unavailable)', 'Nothing to choose this week.']);
});

test('BULLPEN-685: tool call times show each kind against the week before, and a missing reading is never zero', async () => {
  const unsent = 'Not reported: Workbench sent no tool call times. They are missing, not zero.';
  const cases: Array<[string, unknown, string[]]> = [
    ['both weeks', [TOOL_WEEK, EARLIER_TOOL_WEEK], [
      '| Test runs (with anything chained to them) | 30 (+10) | 14 s (+4.00 s) | 2.3 min (+40 s) | 4.7 min (+80 s) | 5.0 h (-3.0 h) |',
      '| git | 6 (+6) | 0.50 s | 5.00 s | 10 s | 1.0 h (+1.0 h) |',
      '| Docker | 0 | no calls | no calls | no calls | 0.0 h (-2.0 h) |',
      'week of 2026-12-21 may include time the Mac was asleep',
    ]],
    ['no week before', [TOOL_WEEK], [
      '| Test runs (with anything chained to them) | 30 | 14 s | 2.3 min | 4.7 min | 5.0 h |', '| Docker | 0 | no calls | no calls | no calls | 0.0 h |',
      'No change is shown: the Mac sent no reading for the week of 2026-12-21.',
    ]],
    ['only the week before', [EARLIER_TOOL_WEEK], ['the Mac sent no reading for the week of 2026-12-28. The times are missing, not zero.']],
    ['nothing sent', undefined, [unsent]],
    ['unreadable', [{ week: '2026-12-28' }], ['could not be read. They are missing, not zero.']],
  ];
  for (const [name, weeks, expected] of cases) {
    const h = harness('2027-01-04', [], [], weeks);
    await h.run();
    const section = (h.docs[0]?.content ?? '').split('## How long tool calls took')[1]?.split('## New ideas')[0] ?? '';
    for (const line of expected) assert.ok(section.includes(line), `${name}: ${line}\n---\n${section}`);
    assert.equal(section.includes('| Kind of call |'), name === 'both weeks' || name === 'no week before', name);
  }
});
