import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { TicketState, WorkbenchTicket } from './clients/workbench.js';
import { WorkbenchError } from './clients/workbench.js';
import type { ProjectConfig } from './config.js';
import { buildCoordinatorPrompt } from './coordinator/prompt.js';
import { isHumanOnlyTicket, isProtectedProject } from './dispatch-authority.js';
import { applyCodeLifecycles, letsRunsChangeCode, requeueCodeLifecycleTickets } from './project-lifecycle.js';
import type { RequeueDeps } from './project-lifecycle.js';
import { openDatabase } from './store/db.js';
import { Redactor } from './store/redact.js';

const NOW = new Date('2026-12-22T12:00:00Z');

function projects(): ProjectConfig[] {
  return [
    { name: 'tv-but-better', kind: 'docs', workbenchProject: 'tv', repo: 'https://example.invalid/tv.git', testCommand: [], deploy: { kind: 'none' } },
    { name: 'kegclaude', kind: 'docs', workbenchProject: 'agentconfig', repo: 'https://example.invalid/kegclaude.git', testCommand: [], deploy: { kind: 'none' } },
    { name: 'sample-notes', kind: 'docs', workbenchProject: 'notes', repo: 'https://example.invalid/notes.git', testCommand: [], deploy: { kind: 'none' } },
  ];
}

test('BULLPEN-199: the seeded decision runs tv-but-better the code lifecycle; a protected or unrecorded docs project stays docs', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO project_lifecycles (project, kind, decision, decided_at) VALUES ('kegclaude', 'code', 'x', 'y')").run();
  const list = projects();
  assert.deepEqual(applyCodeLifecycles(db, list, isProtectedProject), ['tv-but-better']);
  assert.deepEqual(list.map((project) => project.kind), ['code', 'docs', 'docs']);
  const prompt = buildCoordinatorPrompt({ id: 'TV-16', projectId: 'tv', title: 't', description: 'd', acceptance: 'a', status: 'ready', version: 1, labels: [], priority: 1, createdBy: 'human' }, list[0] as ProjectConfig, { id: 1, text: 'x' } as never);
  assert.doesNotMatch(prompt, /Change documentation only/);
  assert.match(prompt, /3\. This project configures no test command\..*never reach a real device/);
  assert.doesNotMatch(prompt, /``/);
});

function ticket(status: string, projectId = 'tv'): WorkbenchTicket {
  return { id: 'TV-16', projectId, title: 't', description: 'd', acceptance: 'Files are private.', status, version: 3, labels: [], priority: 1, createdBy: 'human' };
}

function deps(status: string, options: { fail?: boolean; projectId?: string; reason?: string; recorded?: string | null } = {}): { deps: RequeueDeps; updates: Array<Record<string, unknown>>; comments: string[]; list: ProjectConfig[] } {
  const db = openDatabase(':memory:');
  const list = projects();
  applyCodeLifecycles(db, list, isProtectedProject);
  db.prepare("UPDATE project_lifecycles SET blocker = ? WHERE project = 'tv-but-better'").run(options.recorded === undefined ? 'docs only' : options.recorded);
  const updates: Array<Record<string, unknown>> = [];
  const comments: string[] = [];
  const workbench: RequeueDeps['workbench'] = {
    async getTicketState(): Promise<TicketState> {
      if (options.fail === true) throw new WorkbenchError('down', 503);
      return { ticket: ticket(status, options.projectId), blocker: { cause: 'user_input', reason: options.reason ?? 'docs only', resolutionOwner: 'user' } as never };
    },
    async updateTicket(_id, _version, patch) {
      updates.push(patch);
      return ticket('ready');
    },
    async comment(_id, body) {
      comments.push(body);
    },
  };
  return { deps: { db, redactor: new Redactor(), projects: list, isProtected: isProtectedProject, isHumanOnly: isHumanOnlyTicket, workbench, now: () => NOW }, updates, comments, list };
}

test('BULLPEN-199: TV-16 goes back to Ready once with Kevin\'s decision; anything else is left alone; a Workbench failure retries', async () => {
  const blocked = deps('blocked');
  assert.deepEqual(await requeueCodeLifecycleTickets(blocked.deps), ['TV-16']);
  assert.equal(blocked.updates[0]?.['status'], 'ready');
  assert.equal(blocked.updates[0]?.['blocker'], null);
  assert.deepEqual(blocked.updates[0]?.['off_kevin_list'], { withdrawn: 'Kevin already answered on 2026-12-15: "Let runs there change code". Bullpen is applying that answer.' }, 'BULLPEN-711');
  assert.match(String(blocked.updates[0]?.['acceptance']), /^Files are private\.\n\nKevin's decision \(2026-12-15\): "Let runs there change code"/);
  assert.match(blocked.comments[0] ?? '', /moved the ticket to Ready/);
  assert.deepEqual(await requeueCodeLifecycleTickets(blocked.deps), [], 'only once');
  for (const [status, projectId] of [['ready', 'tv'], ['done', 'tv'], ['blocked', 'other']] as const) {
    const left = deps(status, { projectId });
    assert.deepEqual(await requeueCodeLifecycleTickets(left.deps), [], `${status} ${projectId}`);
    assert.equal(left.updates.length, 0, `${status} ${projectId}`);
  }
  const down = deps('blocked', { fail: true });
  assert.deepEqual(await requeueCodeLifecycleTickets(down.deps), []);
  const pending = down.deps.db.prepare("SELECT requeued_at FROM project_lifecycles WHERE project = 'tv-but-better'").get() as { requeued_at: unknown };
  assert.equal(pending.requeued_at, null, 'retried on the next start');
});

test('BULLPEN-374: a ticket blocked for another reason than the one Kevin answered stays Blocked on startup', async () => {
  const cases: Array<[string, Parameters<typeof deps>[1]]> = [
    ['a later, different blocker', { reason: 'waiting for a password' }],
    ['no blocker recorded with the decision', { recorded: null }],
  ];
  for (const [name, options] of cases) {
    const left = deps('blocked', options);
    assert.deepEqual(await requeueCodeLifecycleTickets(left.deps), [], name);
    assert.deepEqual([left.updates, left.comments], [[], []], name);
  }
});

test('BULLPEN-199: which answers let a docs project change code', () => {
  const cases: Array<[string, boolean]> = [
    ['Let runs there change code', true], ['let runs change code.', true], ['Allow code changes there', true], ['Make it a code project', true],
    ['Yes, let runs there change code', true], ['Let runs there change code later', false], ["Don't let runs change code", false], ['Split the code part off', false],
  ];
  for (const [answer, expected] of cases) assert.equal(letsRunsChangeCode(answer), expected, answer);
});
