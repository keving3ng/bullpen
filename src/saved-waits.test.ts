import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './store/db.js';

type Declaration = `wait: read by ${string}` | 'wait: no reader yet' | `not a wait: ${string}`;

const READER_FILES = ['stuck-work.ts', 'messaging/brief.ts'];
const WAITS_WITHOUT_READER = 15;

const TABLES: Readonly<Record<string, Declaration>> = {
  agent_run_records: 'not a wait: output already received from a run',
  agent_runs: 'wait: no reader yet',
  audit_finding_details: 'not a wait: facts about an audit finding',
  audit_finding_evidence: 'not a wait: facts about an audit finding',
  audit_finding_fixes: 'not a wait: facts about an audit finding',
  audit_finding_observations: 'not a wait: history of audit findings',
  audit_findings: 'not a wait: findings are filed as tickets, which wait in Workbench',
  auth_cutover: 'not a wait: one time that was seen',
  blog_posts: 'wait: no reader yet',
  bot_proposals: 'wait: no reader yet',
  brief_news: 'not a wait: how far the brief has told the news',
  brief_quiet_restarts: 'not a wait: the last count shown',
  capability_verdicts: 'not a wait: the latest check of each ticket, replaced by the next one',
  captures: 'wait: no reader yet',
  chatgpt_attempts: 'not a wait: a count per ticket',
  chatgpt_off: 'not a wait: a switch',
  chatgpt_reading: 'not a wait: the latest reading',
  chatgpt_results: 'wait: read by unsentChatgptResultTimes',
  chatgpt_weeks: 'not a wait: history of readings',
  conversations: 'not a wait: the current chat session',
  daily_pace: 'not a wait: the current pace',
  decision_log_read: 'not a wait: when the log was last opened',
  decision_queue: 'wait: read by queueView',
  decision_summary: 'wait: no reader yet',
  dependency_samples: 'not a wait: history of samples',
  directives: 'not a wait: standing instructions',
  docs_check_base: 'not a wait: the last commit compared',
  document_digest: 'not a wait: the current digest document',
  events: 'wait: read by putOffReviews',
  factory_switch: 'not a wait: a switch',
  failover_switches: 'not a wait: a switch',
  handoffs: 'wait: read by openHandoffs',
  heartbeat_state: 'not a wait: the latest snapshot',
  housekeeping_plans: 'wait: no reader yet',
  inbound_messages: 'wait: no reader yet',
  inferred_edges: 'not a wait: a record of links Bullpen added',
  jobs: 'not a wait: schedules',
  lesson_evidence: 'not a wait: facts about a lesson',
  lesson_notes: 'not a wait: facts about a lesson',
  lessons: 'wait: no reader yet',
  live_overrides: 'not a wait: switches',
  model_settings: 'not a wait: settings',
  notices: 'wait: read by unsentNoticeTimes',
  owner_message_parts: 'wait: read by unsentOwnerMessageTimes',
  pacer_state: 'not a wait: the current pace',
  pr_watches: 'wait: read by listPrWatches',
  preflight_posts: 'wait: read by unsentPreflightTimes',
  project_lifecycle_seeded: 'not a wait: a mark that a seed ran',
  project_lifecycles: 'not a wait: decisions already made',
  prototype_changes: 'not a wait: a list of tickets',
  prototype_finished_tickets: 'not a wait: finished tickets',
  prototype_messages: 'wait: no reader yet',
  prototype_replies: 'not a wait: history of replies',
  prototype_tickets: 'not a wait: a list of tickets',
  prototype_told: 'not a wait: what was already told',
  prototypes: 'not a wait: a list of prototypes',
  published_documents: 'not a wait: documents already published',
  push_mute_seeded: 'not a wait: a mark that a seed ran',
  push_mutes: 'not a wait: a switch',
  refusals: 'not a wait: history of refusals',
  release_now: 'wait: no reader yet',
  report_details: 'not a wait: reports already sent',
  reroute_recommendations: 'not a wait: suggestions, each with its outcome',
  reroute_transfers: 'wait: no reader yet',
  retry_counts: 'not a wait: tries of rows that wait in other tables',
  router_pending: 'wait: no reader yet',
  router_turns: 'not a wait: chat history',
  run_attempts: 'not a wait: facts about a run',
  run_diagnostics: 'not a wait: facts about a run',
  run_facts: 'not a wait: facts about a run',
  run_messages: 'wait: no reader yet',
  run_reports: 'wait: read by unsentReportTimes',
  run_state: 'not a wait: facts about a run',
  run_writeups: 'not a wait: facts about a run',
  runs: 'wait: read by parkedSelfDeploys',
  self_deploy_outcomes: 'not a wait: outcomes',
  self_releases: 'wait: read by putOffSince',
  session_totals: 'not a wait: totals',
  shadow_turns: 'not a wait: history of trials',
  telegram_group: 'not a wait: a setting',
  telegram_topics: 'not a wait: settings',
  ticket_directive: 'not a wait: a link',
  ticket_holds: 'wait: read by listActiveHolds',
  ticket_own_versions: 'not a wait: the last version written',
  ticket_owner_messages: 'not a wait: tickets whose owner message is already stored',
  ticket_starts: 'wait: no reader yet',
  ticket_summaries: 'not a wait: summaries',
  trace_spans: 'not a wait: history of timed steps',
  usage_rows: 'wait: read by unsentUsageTimes',
  usage_windows: 'not a wait: readings',
  web_sessions: 'not a wait: sessions that expire',
  workbench_cursor: 'not a wait: how far events were read',
  world_feed_state: 'wait: no reader yet',
};

function createdTables(): string[] {
  const rows = openDatabase(':memory:').prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  return rows.map((row) => String(row['name'])).sort();
}

function readerSources(): string {
  return READER_FILES.map((file) => readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8')).join('\n');
}

test('BULLPEN-791: every table says which reader reports what waits in it, or why nothing in it waits', () => {
  assert.deepEqual(Object.keys(TABLES).sort(), createdTables(), 'list a new table here, and drop a removed one');
  const sources = readerSources();
  for (const [table, declaration] of Object.entries(TABLES)) {
    const [, reader] = /^wait: read by (\w+)$/.exec(declaration) ?? [];
    if (reader !== undefined) assert.match(sources, new RegExp(`\\b${reader}\\b`), `${table}: ${reader} is not used in ${READER_FILES.join(' or ')}`);
    else assert.match(declaration, /^(?:wait: no reader yet|not a wait: \S.*)$/, table);
  }
});

test('BULLPEN-791: the number of waits that nobody reports only falls', () => {
  assert.equal(Object.values(TABLES).filter((declaration) => declaration === 'wait: no reader yet').length, WAITS_WITHOUT_READER);
});
