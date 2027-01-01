import { DatabaseSync } from 'node:sqlite';
import { realFsOps } from '../fs-ops.js';

const MEMORY_DB = ':memory:';
export const DB_FILE_NAME = 'bullpen.db';
const DB_FILE_MODE = 0o600;
const LOCK_WAIT_MS = 5000;
const DB_SIDE_FILE_SUFFIXES = ['', '-wal', '-shm'];

const LIVE_OVERRIDES_TABLE = `CREATE TABLE IF NOT EXISTS live_overrides (
  name TEXT PRIMARY KEY CHECK(name IN ('sprint', 'run_limit', 'beckwith_run_limit', 'beckwith_always', 'starts_paused')),
  value INTEGER NOT NULL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chatgpt_attempts (
  ticket TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  finished INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chatgpt_results (
  ticket TEXT PRIMARY KEY,
  outcome TEXT NOT NULL,
  noted INTEGER NOT NULL DEFAULT 0,
  saved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chatgpt_reading (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  week_used REAL NOT NULL,
  week_resets_at INTEGER NOT NULL,
  window_used REAL NOT NULL,
  window_resets_at INTEGER NOT NULL,
  read_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chatgpt_weeks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resets_at INTEGER NOT NULL,
  week_used REAL NOT NULL,
  read_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chatgpt_off (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  set_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  project TEXT,
  ticket TEXT,
  directive INTEGER,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  sdk_session_id TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS directives (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('direct','standing')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS ticket_directive (
  ticket TEXT PRIMARY KEY,
  directive INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  schedule TEXT NOT NULL,
  prompt TEXT NOT NULL,
  delivery TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  directive INTEGER NOT NULL,
  status TEXT NOT NULL,
  claim_token TEXT,
  worktree TEXT,
  pid INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT
);
CREATE TABLE IF NOT EXISTS usage_windows (
  window TEXT PRIMARY KEY,
  utilization REAL NOT NULL,
  resets_at INTEGER,
  status TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_pace (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  day TEXT NOT NULL,
  level REAL NOT NULL,
  started_at INTEGER NOT NULL,
  resets_at INTEGER NOT NULL,
  pending_level REAL,
  pending_observed_at INTEGER
);
CREATE TABLE IF NOT EXISTS pacer_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  paused_until INTEGER,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY,
  ts TEXT,
  kind TEXT,
  ref TEXT,
  sent INTEGER,
  held INTEGER,
  text TEXT
);
CREATE INDEX IF NOT EXISTS notices_kind_ref ON notices (kind, ref);
CREATE INDEX IF NOT EXISTS events_kind_id ON events (kind, id);
CREATE INDEX IF NOT EXISTS events_kind_actor_id ON events (kind, actor, id);
CREATE TABLE IF NOT EXISTS heartbeat_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  snapshot TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workbench_cursor (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  event_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS captures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  ticket TEXT
);
CREATE TABLE IF NOT EXISTS blog_posts (
  id INTEGER PRIMARY KEY,
  title TEXT,
  slug TEXT UNIQUE,
  body TEXT,
  body_sha256 TEXT,
  status TEXT CHECK(status IN ('draft','approved','published','rejected')),
  doc_id TEXT,
  approved_sha256 TEXT,
  created_at TEXT,
  approved_at TEXT,
  published_at TEXT
);
CREATE TABLE IF NOT EXISTS ticket_holds (
  ticket TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  until_iso TEXT
);
-- BULLPEN-123: projects whose "someone outside Bullpen pushed" alert is muted; the pushes are still recorded as events.
CREATE TABLE IF NOT EXISTS push_mutes (
  project TEXT PRIMARY KEY,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dependency_samples (
  dependency TEXT NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  latency_ms INTEGER,
  PRIMARY KEY (dependency, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS dependency_samples_at ON dependency_samples(at);
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sandbox TEXT NOT NULL CHECK(sandbox IN ('coord','guarded','prototype')),
  summary TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('proposed','active','dropped')),
  guidance TEXT,
  scope TEXT NOT NULL,
  proposed_at TEXT NOT NULL,
  reported_at TEXT,
  expires_at TEXT
);
CREATE TABLE IF NOT EXISTS lesson_evidence (
  lesson_id INTEGER NOT NULL,
  event_id INTEGER NOT NULL,
  PRIMARY KEY (lesson_id, event_id)
);
CREATE TABLE IF NOT EXISTS lesson_notes (
  lesson_id INTEGER NOT NULL,
  area TEXT NOT NULL,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (lesson_id, area, project, name)
);
CREATE TABLE IF NOT EXISTS push_mute_seeded (id INTEGER PRIMARY KEY CHECK(id = 1));
-- Kevin muted kegclaude on 2026-12-10, once: later /unmute-pushes must not bring the row back.
INSERT INTO push_mutes (project, set_by, set_at) SELECT 'kegclaude', 'kevin', '2026-12-10T00:00:00.000Z' WHERE NOT EXISTS (SELECT 1 FROM push_mute_seeded);
INSERT OR IGNORE INTO push_mute_seeded (id) VALUES (1);
-- BULLPEN-199: unprotected docs projects Kevin switched to the code lifecycle (src/project-lifecycle.ts). ticket is the
-- blocked ticket his answer was about; requeued_at is set once Bullpen has moved it back to Ready (or found nothing to do).
CREATE TABLE IF NOT EXISTS project_lifecycles (
  project TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind = 'code'),
  ticket TEXT,
  decision TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  requeued_at TEXT,
  blocker TEXT
);
CREATE TABLE IF NOT EXISTS project_lifecycle_seeded (id INTEGER PRIMARY KEY CHECK(id = 1));
-- Kevin answered "Let runs there change code" on TV-16 on 2026-12-15, before Bullpen could act on it: seeded once.
INSERT OR IGNORE INTO project_lifecycles (project, kind, ticket, decision, decided_at) SELECT 'tv-but-better', 'code', 'TV-16', 'Let runs there change code', '2026-12-15T00:00:00.000Z' WHERE NOT EXISTS (SELECT 1 FROM project_lifecycle_seeded);
INSERT OR IGNORE INTO project_lifecycle_seeded (id) VALUES (1);
CREATE TABLE IF NOT EXISTS auth_cutover (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  since REAL,
  seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS docs_check_base (
  project TEXT PRIMARY KEY,
  refs TEXT NOT NULL,
  at TEXT NOT NULL
);
-- BULLPEN-61: open pull requests of PR-mode projects, watched until they are merged or closed (src/coordinator/pr-watch.ts).
CREATE TABLE IF NOT EXISTS pr_watches (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  pr_url TEXT NOT NULL,
  since TEXT NOT NULL,
  unreachable_since TEXT
);
-- BULLPEN-74: start requests for protected projects' tickets that Kevin answers in keg-stamper (src/store/ticket-starts.ts).
CREATE TABLE IF NOT EXISTS ticket_starts (
  id TEXT PRIMARY KEY,
  ticket TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  approved_seen INTEGER NOT NULL DEFAULT 0,
  closed_at TEXT
);
-- BULLPEN-91: Kevin's /factory switch for tap-free starts (src/factory/switch.ts); no row means off.
CREATE TABLE IF NOT EXISTS factory_switch (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  is_on INTEGER NOT NULL CHECK(is_on IN (0, 1)),
  set_at TEXT NOT NULL
);
${LIVE_OVERRIDES_TABLE}
-- BULLPEN-159: Kevin's /apicredit and /openrouter switches. No row: both on. until_ms: a timed
-- /openrouter on. exhausted_month: when the provider reported its credit used up (ISO time; before
-- BULLPEN-171 a YYYY-MM month); closed for that credit window (src/usage/failover-switches.ts).
CREATE TABLE IF NOT EXISTS failover_switches (
  provider TEXT PRIMARY KEY CHECK(provider IN ('anthropic', 'openrouter')),
  is_on INTEGER NOT NULL CHECK(is_on IN (0, 1)),
  until_ms INTEGER,
  exhausted_month TEXT,
  set_at TEXT NOT NULL
);
-- BULLPEN-89: the web page is open on the home network; a session is needed only to see the chat.
CREATE TABLE IF NOT EXISTS web_sessions (
  id_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS model_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_owner_messages (
  ticket TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_message_parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket TEXT NOT NULL,
  agent TEXT NOT NULL,
  message TEXT,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  tried INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ticket_own_versions (
  ticket TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_summaries (
  ticket TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  what TEXT NOT NULL,
  why TEXT,
  at TEXT NOT NULL
);
-- BULLPEN-129: shadow runs of a candidate model beside a live turn, and the judge's verdict (src/shadow/store.ts). Retention-limited.
CREATE TABLE IF NOT EXISTS shadow_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fn TEXT NOT NULL,
  ts TEXT NOT NULL,
  prompt TEXT NOT NULL,
  live_reply TEXT NOT NULL,
  shadow_reply TEXT NOT NULL,
  live_tools TEXT NOT NULL,
  shadow_tools TEXT NOT NULL,
  live_tokens INTEGER NOT NULL,
  shadow_tokens INTEGER NOT NULL,
  live_ms INTEGER NOT NULL,
  shadow_ms INTEGER NOT NULL,
  advisor_calls INTEGER NOT NULL,
  error TEXT,
  verdict TEXT,
  action_diverged INTEGER,
  reason TEXT
);
-- BULLPEN-129: the running cost and model usage of a resumable SDK session after its last turn (src/usage/turn-cost.ts).
CREATE TABLE IF NOT EXISTS session_totals (
  session_id TEXT PRIMARY KEY,
  total_cost_usd REAL NOT NULL,
  model_usage TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- BULLPEN-219: Claude usage rows for Workbench, one per session and ticket; posted_at NULL until Workbench took it,
-- refused_at set when Workbench read the row and will never take it
-- (src/usage/usage-rows.ts). ticket_id NULL is work with no ticket (Workbench's unattributed bucket).
${usageRowsTable('usage_rows')}
-- BULLPEN-125: the plain note a run writes for Kevin when it finishes a ticket (src/store/writeups.ts).
CREATE TABLE IF NOT EXISTS run_writeups (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  text TEXT NOT NULL,
  link TEXT,
  at TEXT NOT NULL
);
-- Prototypes Keg created after Kevin's tap (src/store/prototypes.ts). Keg's catalog is the source of truth; this is
-- Bullpen's own state about each one (its bot, its messages, the changes Kevin asked for).
CREATE TABLE IF NOT EXISTS prototypes (
  name TEXT PRIMARY KEY,
  workbench_project TEXT NOT NULL,
  state TEXT NOT NULL,
  bot_status TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS prototype_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acked_at TEXT
);
CREATE TABLE IF NOT EXISTS prototype_replies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  at TEXT NOT NULL
);
-- The three first-version tickets Bullpen filed from the brief Kevin approved (src/prototypes/tickets.ts).
CREATE TABLE IF NOT EXISTS prototype_tickets (
  ticket TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  step TEXT NOT NULL,
  fingerprint TEXT NOT NULL
);
-- Things Kevin has been told once about a prototype.
CREATE TABLE IF NOT EXISTS prototype_told (
  key TEXT PRIMARY KEY,
  at TEXT NOT NULL
);
-- Bots Leon proposed (src/store/bot-proposals.ts). AUTOINCREMENT: botkit remembers ids, so none is reused.
CREATE TABLE IF NOT EXISTS bot_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spec_yaml TEXT NOT NULL,
  persona TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acked_at TEXT
);
-- BULLPEN-197: prototype tickets Workbench reported done or cancelled. The prototype sync reads one again only at
-- next_check_at (about hourly, spread per ticket), to notice a reopen; a reopened ticket's row is deleted.
CREATE TABLE IF NOT EXISTS prototype_finished_tickets (
  ticket TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  next_check_at TEXT NOT NULL
);
-- Tickets that carry a change Kevin typed himself: they never count against a prototype's run budget.
CREATE TABLE IF NOT EXISTS prototype_changes (
  ticket TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  at TEXT NOT NULL
);
-- BULLPEN-179: the message router's short memory per place (a prototype's bot or a project topic), and the one
-- change each place is waiting for Kevin to confirm (src/message-router.ts).
CREATE TABLE IF NOT EXISTS router_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  place TEXT NOT NULL,
  who TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS router_pending (
  place TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  key TEXT NOT NULL,
  at TEXT NOT NULL
);
-- BULLPEN-122: Leon's project group (a Telegram supergroup with topics), adopted by Kevin's /usegroup typed in it.
CREATE TABLE IF NOT EXISTS telegram_group (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  chat_id INTEGER NOT NULL,
  set_at TEXT NOT NULL
);
-- BULLPEN-122: one forum topic per project, created on first use (createForumTopic) or bound by Kevin's /topic <project>.
CREATE TABLE IF NOT EXISTS telegram_topics (
  project TEXT PRIMARY KEY,
  thread_id INTEGER NOT NULL UNIQUE,
  set_at TEXT NOT NULL
);
-- BULLPEN-163: the release job's batched self-deploys of main (src/release/store.ts); at most one open at a time.
-- BULLPEN-169: the full detail behind each sent morning brief and weekly digest (src/store/report-details.ts), for Kevin's follow-ups.
CREATE TABLE IF NOT EXISTS report_details (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL
);
-- BULLPEN-174: Kevin's decision queue (src/messaging/decision-queue.ts). state: waiting (not seen), shown (on his
-- screen, open), answered, skipped (he tapped Ready past it), replaced (a newer phrasing of the same decision), dropped
-- (its ticket moved on unseen), done (a notice he viewed).
CREATE TABLE IF NOT EXISTS decision_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  text TEXT NOT NULL,
  send_state TEXT NOT NULL,
  tickets TEXT NOT NULL DEFAULT '',
  decision_key TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  message_id INTEGER
);
CREATE INDEX IF NOT EXISTS decision_queue_state ON decision_queue (state, id);
CREATE TABLE IF NOT EXISTS retry_counts (
  key TEXT PRIMARY KEY,
  tries INTEGER NOT NULL,
  first_failed_at TEXT NOT NULL,
  unsaid INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS decision_log_read (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  opened_at TEXT NOT NULL
);
-- BULLPEN-262: self-audit findings with a stable id, every report that observed them, and their dated evidence.
CREATE TABLE IF NOT EXISTS audit_findings (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  last_evidence_at TEXT,
  reports INTEGER NOT NULL,
  recurrences INTEGER NOT NULL,
  reopens INTEGER NOT NULL,
  resolved_at TEXT,
  tickets TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit_finding_fixes (
  finding_id TEXT NOT NULL,
  ticket TEXT NOT NULL,
  fixed_at TEXT,
  PRIMARY KEY (finding_id, ticket)
);
CREATE TABLE IF NOT EXISTS audit_finding_details (
  finding_id TEXT PRIMARY KEY,
  places TEXT NOT NULL,
  suspected_cause TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_finding_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  cadence TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_finding_observations_finding ON audit_finding_observations (finding_id, id);
CREATE TABLE IF NOT EXISTS audit_finding_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  at TEXT,
  UNIQUE (finding_id, doc_id, role, kind, ref)
);
-- BULLPEN-174: the one summary message in Kevin's chat ("5 in decision queue"); message_id NULL until a send succeeds.
CREATE TABLE IF NOT EXISTS decision_summary (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  message_id INTEGER,
  ts TEXT NOT NULL,
  text TEXT NOT NULL,
  buttons TEXT NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS brief_news (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  through TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS self_releases (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  head TEXT NOT NULL,
  tickets TEXT NOT NULL,
  anchor TEXT NOT NULL,
  closable TEXT NOT NULL DEFAULT '[]',
  untrusted TEXT NOT NULL DEFAULT '[]',
  close_attempts INTEGER NOT NULL DEFAULT 0,
  record_attempts INTEGER NOT NULL DEFAULT 0,
  counts_toward_cap INTEGER NOT NULL DEFAULT 0,
  in_flight_hold INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  self_deploy_id TEXT,
  credential_id TEXT,
  retry_after TEXT,
  reason TEXT,
  ended_at TEXT,
  notes TEXT,
  reviewed_files TEXT,
  review TEXT,
  findings TEXT
);
-- BULLPEN-260: the kgeng.dev/world feed's publication state, so a pending update, its back-off and an outage survive a restart.
CREATE TABLE IF NOT EXISTS world_feed_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  sent_hash TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  failing_since TEXT,
  retry_at TEXT
);
-- BULLPEN-201: Keg's bullpen self-deploys as Bullpen saw them, for the approval rate (Kevin's taps per release, 30 days).
-- asked_kevin is sticky: a self-deploy Keg held for his tap counts as asked even once it ends superseded.
CREATE TABLE IF NOT EXISTS self_deploy_outcomes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL,
  classification TEXT,
  deployed INTEGER NOT NULL DEFAULT 0,
  asked_kevin INTEGER NOT NULL DEFAULT 0
);
-- BULLPEN-263: Bullpen's own summary of a run that ended without a usable coordinator result (one per run id), and
-- when its recurring cause was escalated. summary is the redacted JSON (src/coordinator/run-diagnostic.ts).
CREATE TABLE IF NOT EXISTS run_diagnostics (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL,
  escalated_at TEXT
);
-- BULLPEN-222: each run's report to Workbench (src/coordinator/run-report.ts). outcome is NULL while the run works;
-- seen_at_ms is its last checkpoint, and its end once closed.
CREATE TABLE IF NOT EXISTS run_reports (
  run_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  ticket TEXT NOT NULL,
  turns INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  outcome TEXT,
  started_at_ms INTEGER NOT NULL,
  seen_at_ms INTEGER NOT NULL,
  posted_at TEXT,
  refused_at TEXT
);
-- BULLPEN-203: the capability preflight's latest verdict per open ticket (src/triage/capability-ledger.ts), at the
-- ticket version and capability fingerprint it was computed from. closed_at is set while the ticket is not open.
CREATE TABLE IF NOT EXISTS capability_verdicts (
  ticket TEXT PRIMARY KEY,
  workbench_project TEXT NOT NULL,
  project TEXT,
  version INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  verdict TEXT NOT NULL,
  gaps TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE TABLE IF NOT EXISTS preflight_posts (
  key TEXT PRIMARY KEY,
  sent TEXT NOT NULL
);
-- BULLPEN-176: tickets handed off to Kevin's laptop agent, with the brief he pastes into it. The Workbench label
-- handoff:foreground is what keeps Bullpen off a ticket; this table is the list Kevin reads.
CREATE TABLE IF NOT EXISTS handoffs (
  ticket TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL,
  why TEXT NOT NULL,
  brief TEXT NOT NULL,
  ended_at TEXT,
  ended_reason TEXT
);
-- BULLPEN-288: what the capability router suggested for a ticket a run cannot do (src/reroute/), one row per ticket text and
-- plan, and how it turned out. agent and why are '' when absent, so the UNIQUE key treats repeats as the same row.
CREATE TABLE IF NOT EXISTS reroute_recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket TEXT NOT NULL,
  workbench_project TEXT NOT NULL,
  version INTEGER NOT NULL,
  text_fingerprint TEXT NOT NULL,
  reasons TEXT NOT NULL,
  agent TEXT NOT NULL,
  why TEXT NOT NULL,
  explanation TEXT,
  waiting_on TEXT,
  created_at TEXT NOT NULL,
  explained_at TEXT,
  outcome TEXT,
  settled_at TEXT,
  UNIQUE (ticket, text_fingerprint, reasons, agent, why)
);
-- BULLPEN-288: each live transfer. Rows are never deleted; the partial index allows one open transfer per ticket.
CREATE TABLE IF NOT EXISTS reroute_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recommendation INTEGER NOT NULL,
  ticket TEXT NOT NULL,
  agent TEXT NOT NULL,
  text_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL,
  ends_as TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  offered_at TEXT,
  accepted_at TEXT,
  ended_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS reroute_transfers_open ON reroute_transfers(ticket) WHERE ended_at IS NULL;
-- BULLPEN-318: ordering edges Bullpen added to Workbench depends_on because two tickets name the same code. Only these
-- are ever removed again (when waits_on is done or cancelled); every other depends_on entry is a real prerequisite.
CREATE TABLE IF NOT EXISTS inferred_edges (
  ticket TEXT NOT NULL,
  waits_on TEXT NOT NULL,
  project TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ticket, waits_on)
);
CREATE TABLE IF NOT EXISTS release_now (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  requested_at TEXT NOT NULL,
  ref TEXT NOT NULL,
  status TEXT,
  urgent TEXT
);
CREATE TABLE IF NOT EXISTS inbound_messages (
  chat TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  received_at TEXT NOT NULL,
  settled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat, message_id)
);
-- BULLPEN-212: the lists housekeeping's dry runs sent Kevin. state: open, approved, declined or replaced; a task with an
-- approved row runs by itself from then on. item_keys: JSON list of exactly what the list named.
CREATE TABLE IF NOT EXISTS housekeeping_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL,
  created_at TEXT NOT NULL,
  item_keys TEXT NOT NULL,
  state TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS published_documents (
  doc_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_digest (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  doc_id TEXT NOT NULL,
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  image_digest TEXT NOT NULL,
  launcher_id TEXT,
  container_token_hash TEXT,
  token_hash TEXT,
  acked_through INTEGER NOT NULL DEFAULT 0,
  exited INTEGER NOT NULL DEFAULT 0,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  lost_reason TEXT,
  queued_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_run_records (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS brief_quiet_restarts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_shown INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS run_state (
  run_id TEXT PRIMARY KEY,
  deadline_at TEXT,
  restart_reason TEXT,
  termination TEXT
);
CREATE TABLE IF NOT EXISTS run_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  text TEXT NOT NULL,
  queued_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS refusals (
  actor TEXT NOT NULL,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  autonomous INTEGER NOT NULL,
  cause TEXT NOT NULL,
  reason TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  repeats INTEGER NOT NULL,
  PRIMARY KEY (actor, project, ticket, autonomous)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS run_facts (
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (run_id, name)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS run_attempts (
  run_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  model TEXT NOT NULL,
  granted_usd REAL,
  started_at TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS trace_spans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace TEXT NOT NULL,
  step TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  cpu_ms REAL
);
CREATE INDEX IF NOT EXISTS trace_spans_trace_end ON trace_spans (trace, end_ms);
CREATE INDEX IF NOT EXISTS trace_spans_end ON trace_spans (end_ms);
`;

function usageRowsTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ticket_id TEXT,
  source TEXT NOT NULL,
  run_id TEXT,
  attempt INTEGER,
  chosen_model TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  estimated_cost_usd REAL,
  model_usage TEXT,
  quality_flags TEXT,
  recorded_at TEXT NOT NULL,
  posted_at TEXT,
  refused_at TEXT
);
CREATE INDEX IF NOT EXISTS usage_rows_pending ON ${name}(posted_at, recorded_at);`;
}

function relaxUsageRows(db: DatabaseSync): void {
  const inputColumn = db.prepare('PRAGMA table_info(usage_rows)').all().find((row) => row['name'] === 'input_tokens');
  if (inputColumn === undefined || Number(inputColumn['notnull']) === 0) return;
  const kept = 'key, session_id, ticket_id, source, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, recorded_at, posted_at, refused_at';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`DROP INDEX IF EXISTS usage_rows_pending;
      ALTER TABLE usage_rows RENAME TO usage_rows_before_219;
      ${usageRowsTable('usage_rows')}
      INSERT INTO usage_rows (${kept}) SELECT ${kept} FROM usage_rows_before_219;
      UPDATE usage_rows SET model = NULL, input_tokens = NULL, output_tokens = NULL, cache_read_tokens = NULL,
        cache_write_tokens = NULL, estimated_cost_usd = NULL
        WHERE posted_at IS NULL AND refused_at IS NULL AND model = '' AND input_tokens = 0 AND output_tokens = 0
          AND cache_read_tokens = 0 AND cache_write_tokens = 0 AND estimated_cost_usd = 0;
      DROP TABLE usage_rows_before_219;`);
    db.exec('COMMIT');
  } catch (error) {
    rollbackAndRethrow(db, error);
  }
}

function rollbackAndRethrow(db: DatabaseSync, cause: unknown): never {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackError) {
    throw new AggregateError([cause, rollbackError], 'migration failed and its rollback failed', { cause });
  }
  throw cause;
}

function widenLiveOverrideNames(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'live_overrides'").get();
  if (table === undefined || String(table['sql']).includes("'beckwith_always'")) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`ALTER TABLE live_overrides RENAME TO live_overrides_narrow;
      ${LIVE_OVERRIDES_TABLE}
      INSERT INTO live_overrides (name, value, set_by, set_at) SELECT name, value, set_by, set_at FROM live_overrides_narrow;
      DROP TABLE live_overrides_narrow;`);
    db.exec('COMMIT');
  } catch (error) {
    rollbackAndRethrow(db, error);
  }
}

const ADDED_COLUMNS: { table: string; column: string; definition: string }[] = [
  { table: 'self_releases', column: 'in_flight_hold', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'prototype_messages', column: 'buttons', definition: 'TEXT' },
  { table: 'directives', column: 'source_message_id', definition: 'INTEGER' },
  { table: 'directives', column: 'source_text', definition: 'TEXT' },
  { table: 'jobs', column: 'kind', definition: "TEXT NOT NULL DEFAULT 'prompt'" },
  { table: 'jobs', column: 'directive_id', definition: 'INTEGER' },
  { table: 'jobs', column: 'last_fire_at', definition: 'TEXT' },
  { table: 'jobs', column: 'last_status', definition: 'TEXT' },
  { table: 'jobs', column: 'started_fire_at', definition: 'TEXT' },
  { table: 'runs', column: 'usage_delta', definition: 'REAL' },
  { table: 'runs', column: 'reason', definition: 'TEXT' },
  { table: 'usage_rows', column: 'refused_at', definition: 'TEXT' },
  { table: 'usage_rows', column: 'chosen_model', definition: 'TEXT' },
  { table: 'directives', column: 'urgent', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'runs', column: 'keg_credential_id', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_id', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_since', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_commit', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_unreachable_since', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_parked_at', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_diff', definition: 'TEXT' },
  { table: 'runs', column: 'model', definition: 'TEXT' },
  { table: 'runs', column: 'retry_model', definition: 'TEXT' },
  { table: 'runs', column: 'cost_usd', definition: 'REAL' },
  { table: 'runs', column: 'cost_complete', definition: 'INTEGER' },
  { table: 'notices', column: 'pending_send', definition: 'TEXT' },
  { table: 'notices', column: 'message_id', definition: 'INTEGER' },
  { table: 'notices', column: 'settled', definition: 'TEXT' },
  { table: 'runs', column: 'plain_title', definition: 'TEXT' },
  { table: 'release_now', column: 'urgent', definition: 'TEXT' },
  { table: 'pacer_state', column: 'five_hour_target', definition: 'REAL' },
  { table: 'pacer_state', column: 'five_hour_target_until', definition: 'INTEGER' },
  { table: 'pacer_state', column: 'five_hour_absent_at', definition: 'TEXT' },
  { table: 'pacer_state', column: 'five_hour_mode', definition: 'TEXT' },
  { table: 'pacer_state', column: 'week_share', definition: 'REAL' },
  { table: 'notices', column: 'topic', definition: 'TEXT' },
  { table: 'shadow_turns', column: 'advisor_tokens', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'advisor_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'live_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'shadow_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'live_turn_cost_usd', definition: 'REAL' },
  { table: 'self_releases', column: 'notes', definition: 'TEXT' },
  { table: 'self_releases', column: 'reviewed_files', definition: 'TEXT' },
  { table: 'self_releases', column: 'shipped_commits', definition: 'TEXT' },
  { table: 'self_releases', column: 'reverted', definition: 'TEXT' },
  { table: 'self_releases', column: 'review', definition: 'TEXT' },
  { table: 'self_releases', column: 'findings', definition: 'TEXT' },
  { table: 'self_releases', column: 'record_attempts', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'self_releases', column: 'candidate_branch', definition: 'TEXT' },
  { table: 'self_releases', column: 'candidate_picked', definition: 'TEXT' },
  { table: 'self_releases', column: 'held_tickets', definition: 'TEXT' },
  { table: 'self_releases', column: 'held_blamed', definition: 'TEXT' },
  { table: 'self_releases', column: 'candidate_of', definition: 'TEXT' },
  { table: 'self_releases', column: 'joined_head', definition: 'TEXT' },
  { table: 'prototypes', column: 'brief_hash', definition: 'TEXT' },
  { table: 'prototype_tickets', column: 'brief_hash', definition: 'TEXT' },
  { table: 'runs', column: 'started_by', definition: 'TEXT' },
  { table: 'decision_queue', column: 'standalone', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'decision_queue', column: 'walk_at', definition: 'TEXT' },
  { table: 'decision_summary', column: 'lead', definition: 'TEXT' },
  { table: 'decision_summary', column: 'lead_ref', definition: 'TEXT' },
  { table: 'decision_summary', column: 'unsent', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'decision_summary', column: 'news_through', definition: 'TEXT' },
  { table: 'agent_runs', column: 'container_token_hash', definition: 'TEXT' },
  { table: 'agent_runs', column: 'launcher_target', definition: 'TEXT' },
  { table: 'runs', column: 'launcher_target', definition: 'TEXT' },
  { table: 'runs', column: 'bullpen_pushes', definition: 'INTEGER' },
  { table: 'runs', column: 'server', definition: 'TEXT' },
  { table: 'runs', column: 'slot_uid', definition: 'INTEGER' },
  { table: 'agent_runs', column: 'takes_commits', definition: 'INTEGER' },
  { table: 'agent_runs', column: 'read_through', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'agent_run_records', column: 'received_at', definition: 'TEXT' },
  { table: 'run_attempts', column: 'pass', definition: 'INTEGER' },
  { table: 'run_attempts', column: 'pass_attempt', definition: 'INTEGER' },
  { table: 'run_attempts', column: 'earlier_result_left', definition: 'INTEGER' },
  { table: 'run_attempts', column: 'agent_run_id', definition: 'TEXT' },
  { table: 'run_attempts', column: 'restarted', definition: 'INTEGER' },
  { table: 'run_attempts', column: 'result', definition: 'TEXT' },
  { table: 'run_attempts', column: 'visual_allowed', definition: 'INTEGER' },
  { table: 'project_lifecycles', column: 'blocker', definition: 'TEXT' },
  { table: 'failover_switches', column: 'limit_until_ms', definition: 'INTEGER' },
  { table: 'pr_watches', column: 'write_refused_since', definition: 'TEXT' },
];

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  return columns.some((row) => row['name'] === column);
}

function addMissingColumns(db: DatabaseSync): void {
  for (const { table, column, definition } of ADDED_COLUMNS) {
    if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

const FILL_RECORDED_SERVERS = `UPDATE runs SET server = COALESCE(launcher_target, (
  SELECT MIN(agent_runs.launcher_id) FROM run_attempts LEFT JOIN agent_runs ON agent_runs.id = run_attempts.agent_run_id
  WHERE run_attempts.run_id = runs.id
  HAVING COUNT(agent_runs.launcher_id) = COUNT(*) AND COUNT(DISTINCT agent_runs.launcher_id) = 1
)) WHERE server IS NULL`;

function restrictDbFiles(path: string): void {
  for (const suffix of DB_SIDE_FILE_SUFFIXES) {
    const file = `${path}${suffix}`;
    if (realFsOps.kind(file) !== 'missing') realFsOps.chmod(file, DB_FILE_MODE);
  }
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
  if (path !== MEMORY_DB) restrictDbFiles(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  addMissingColumns(db);
  db.exec(FILL_RECORDED_SERVERS);
  relaxUsageRows(db);
  widenLiveOverrideNames(db);
  if (path !== MEMORY_DB) restrictDbFiles(path);
  return db;
}
