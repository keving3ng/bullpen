import { DatabaseSync } from 'node:sqlite';
import { realFsOps } from '../fs-ops.js';

const MEMORY_DB = ':memory:';
/** Bullpen's database file inside the data dir. */
export const DB_FILE_NAME = 'bullpen.db';
/** Root-only: coordinators (uid coord) must not read or write Bullpen's database. */
const DB_FILE_MODE = 0o600;
/** BULLPEN-184: how long a statement waits for another connection's lock. It blocks the event loop, so it stays short. */
const LOCK_WAIT_MS = 5000;
const DB_SIDE_FILE_SUFFIXES = ['', '-wal', '-shm'];

const LIVE_OVERRIDES_TABLE = `CREATE TABLE IF NOT EXISTS live_overrides (
  name TEXT PRIMARY KEY CHECK(name IN ('sprint', 'run_limit', 'starts_paused')),
  value INTEGER NOT NULL,
  set_by TEXT NOT NULL,
  set_at TEXT NOT NULL
);`;

const SCHEMA = `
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
  requeued_at TEXT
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
-- BULLPEN-61: open pull requests of PR-mode projects, watched until GitHub merges or closes them (src/coordinator/pr-watch.ts).
CREATE TABLE IF NOT EXISTS pr_watches (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  ticket TEXT NOT NULL,
  pr_url TEXT NOT NULL,
  since TEXT NOT NULL,
  unreachable_since TEXT,
  verified INTEGER NOT NULL DEFAULT 0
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
CREATE TABLE IF NOT EXISTS self_releases (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  head TEXT NOT NULL,
  tickets TEXT NOT NULL,
  anchor TEXT NOT NULL,
  closable TEXT NOT NULL DEFAULT '[]',
  untrusted TEXT NOT NULL DEFAULT '[]',
  close_attempts INTEGER NOT NULL DEFAULT 0,
  counts_toward_cap INTEGER NOT NULL DEFAULT 0,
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
  status TEXT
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
`;

/**
 * BULLPEN-219: a count or cost NULL is one Bullpen did not measure (never a stand-in 0), as Workbench's BENCH-237
 * receiver takes it; run_id and attempt link a coordinator row to its run; model_usage is the per-model detail.
 */
function usageRowsTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ticket_id TEXT,
  source TEXT NOT NULL,
  run_id TEXT,
  attempt INTEGER,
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

/**
 * BULLPEN-219: a volume from before the counts could be unknown has them NOT NULL: rebuild the table nullable.
 * A pending row that measured nothing (no model, every count and the cost 0) was an unknown stored as zeros: it goes
 * out as unknown. A posted one stays as Workbench holds it.
 */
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

/** A failed migration rethrows its own error; a rollback that also fails is reported with both, not in place of it. */
function rollbackAndRethrow(db: DatabaseSync, cause: unknown): never {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackError) {
    throw new AggregateError([cause, rollbackError], 'migration failed and its rollback failed', { cause });
  }
  throw cause;
}

function allowStartsPausedOverride(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'live_overrides'").get();
  if (table === undefined || String(table['sql']).includes("'starts_paused'")) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`ALTER TABLE live_overrides RENAME TO live_overrides_before_429;
      ${LIVE_OVERRIDES_TABLE}
      INSERT INTO live_overrides (name, value, set_by, set_at) SELECT name, value, set_by, set_at FROM live_overrides_before_429;
      DROP TABLE live_overrides_before_429;`);
    db.exec('COMMIT');
  } catch (error) {
    rollbackAndRethrow(db, error);
  }
}

/** Columns added after the first release: ALTER TABLE ... ADD COLUMN when missing (old volumes). */
const ADDED_COLUMNS: { table: string; column: string; definition: string }[] = [
  // BULLPEN-179: buttons botkit shows under a prototype bot message (JSON [{label, reply}]); NULL for none.
  { table: 'prototype_messages', column: 'buttons', definition: 'TEXT' },
  // BULLPEN-61: 1 once GitHub confirmed the watched PR's branch, base and auto-merge (until then each check requires them).
  { table: 'pr_watches', column: 'verified', definition: 'INTEGER NOT NULL DEFAULT 0' },
  // Audit trail of a direct directive: the Telegram message (id, redacted text) of the turn that created it.
  { table: 'directives', column: 'source_message_id', definition: 'INTEGER' },
  { table: 'directives', column: 'source_text', definition: 'TEXT' },
  // Plan B scheduler: what a job does, which standing directive gates it, and when/how it last fired.
  { table: 'jobs', column: 'kind', definition: "TEXT NOT NULL DEFAULT 'prompt'" },
  { table: 'jobs', column: 'directive_id', definition: 'INTEGER' },
  { table: 'jobs', column: 'last_fire_at', definition: 'TEXT' },
  { table: 'jobs', column: 'last_status', definition: 'TEXT' },
  // Plan B pacer: the run's five-hour utilization delta (last minus first reading; NULL when unknown or negative).
  { table: 'runs', column: 'usage_delta', definition: 'REAL' },
  // BULLPEN-152: why a run ended without finishing the ticket (a requeue's reason); NULL otherwise.
  { table: 'runs', column: 'reason', definition: 'TEXT' },
  // BULLPEN-219: a usage row Workbench read and will never take (a volume may hold the table from before the column).
  { table: 'usage_rows', column: 'refused_at', definition: 'TEXT' },
  // Plan B overflow: set only by Kevin's `/urgent <id>`; an urgent directive may use the overflow API key.
  { table: 'directives', column: 'urgent', definition: 'INTEGER NOT NULL DEFAULT 0' },
  // INFRA-57: the id (never the token) of the Keg credential minted for the run; NULL once revoked or when none was minted.
  { table: 'runs', column: 'keg_credential_id', definition: 'TEXT' },
  // B3: a bullpen run's Keg self-deploy id, and when Bullpen started waiting on Keg's outcome.
  { table: 'runs', column: 'self_deploy_id', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_since', definition: 'TEXT' },
  { table: 'runs', column: 'self_deploy_commit', definition: 'TEXT' },
  // When Keg first stopped answering about the awaited self-deploy (cleared when it answers again).
  { table: 'runs', column: 'self_deploy_unreachable_since', definition: 'TEXT' },
  // When the ticket was blocked for Kevin's keg-stamper approval while the self-deploy waited.
  { table: 'runs', column: 'self_deploy_parked_at', definition: 'TEXT' },
  // BULLPEN-56: the recorded diff stat (JSON {files, insertions, deletions}) for Kevin's approval notice.
  { table: 'runs', column: 'self_deploy_diff', definition: 'TEXT' },
  // BULLPEN-71: the run's model (model.ts), the model of its one retry (NULL when none), and the summed cost its
  // attempts reported (total_cost_usd; NULL when none reported one).
  { table: 'runs', column: 'model', definition: 'TEXT' },
  { table: 'runs', column: 'retry_model', definition: 'TEXT' },
  { table: 'runs', column: 'cost_usd', definition: 'REAL' },
  // BULLPEN-96: 1 while every started attempt has reported its cost, 0 once one has not (or is still running). NULL on
  // rows from before this column, which cannot be told apart: the history reads their cost as unknown.
  { table: 'runs', column: 'cost_complete', definition: 'INTEGER' },
  // BULLPEN-55: a notice whose send failed with a retryable error: JSON send state (buttons, layout, delivered bubbles)
  // until it is delivered (then NULL, sent = 1) or fails for good (then NULL, sent = 0).
  { table: 'notices', column: 'pending_send', definition: 'TEXT' },
  // BULLPEN-100: the Telegram message_id of a one-bubble notice (NULL otherwise), so a stale message can be edited in place,
  // and why Bullpen stopped tracking it: 'answered' (Kevin tapped it), 'edited', or 'edit_failed'. NULL while tracked.
  { table: 'notices', column: 'message_id', definition: 'INTEGER' },
  { table: 'notices', column: 'settled', definition: 'TEXT' },
  // BULLPEN-125: the ticket's plain title as the web page shows it for a running ticket.
  { table: 'runs', column: 'plain_title', definition: 'TEXT' },
  // BULLPEN-146: Kevin's time-boxed five-hour usage target (a fraction) and when it ends (Unix seconds); NULL when none.
  { table: 'pacer_state', column: 'five_hour_target', definition: 'REAL' },
  { table: 'pacer_state', column: 'five_hour_target_until', definition: 'INTEGER' },
  // BULLPEN-122: the project whose group topic a notice went to (NULL: Kevin's private chat). Its message_id is the group's.
  { table: 'notices', column: 'topic', definition: 'TEXT' },
  // BULLPEN-129: the candidate's advisor tokens and cost, and each side's list-price turn cost (0 on older rows).
  { table: 'shadow_turns', column: 'advisor_tokens', definition: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'advisor_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'live_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  { table: 'shadow_turns', column: 'shadow_cost_usd', definition: 'REAL NOT NULL DEFAULT 0' },
  // BULLPEN-129: the live turn's own cost, NULL when unknown. live_cost_usd held the whole session's sum and is no longer used.
  { table: 'shadow_turns', column: 'live_turn_cost_usd', definition: 'REAL' },
  // BULLPEN-208: the release's plain notes (JSON {changes, together}) as sent to Keg, for the approval and live notices.
  { table: 'self_releases', column: 'notes', definition: 'TEXT' },
  { table: 'self_releases', column: 'reviewed_files', definition: 'TEXT' },
  // BULLPEN-201: the main commits a release ships (JSON list), recorded in Workbench once it is live.
  { table: 'self_releases', column: 'shipped_commits', definition: 'TEXT' },
  // BULLPEN-452: the release reviewer's verdict and reason (JSON {clean, reason}), for the approval notice.
  { table: 'self_releases', column: 'review', definition: 'TEXT' },
  // BULLPEN-236: the blocking findings of a release the reviewer refused (JSON list of severity, ticket, text).
  { table: 'self_releases', column: 'findings', definition: 'TEXT' },
  // BULLPEN-201 (decision 6): a held-out release candidate's branch and the main commits it carries (JSON list).
  { table: 'self_releases', column: 'candidate_branch', definition: 'TEXT' },
  { table: 'self_releases', column: 'candidate_picked', definition: 'TEXT' },
  // BULLPEN-201: the tickets held out of a main head's release, so a retry of that head rebuilds the candidate instead.
  { table: 'self_releases', column: 'held_tickets', definition: 'TEXT' },
  // BULLPEN-201: the held tickets the reviewer blamed (the rest of held_tickets are their dependents); NULL on older rows.
  { table: 'self_releases', column: 'held_blamed', definition: 'TEXT' },
  // BULLPEN-201: the main head a candidate was built from; a candidate refused for good makes that head final.
  { table: 'self_releases', column: 'candidate_of', definition: 'TEXT' },
  // BULLPEN-83: the full brief hash of Keg's active prototype record, and the one each first-version ticket was filed
  // from. A ticket counts as approved only while the two match (src/prototypes/approval.ts); NULL on older rows.
  { table: 'prototypes', column: 'brief_hash', definition: 'TEXT' },
  { table: 'prototype_tickets', column: 'brief_hash', definition: 'TEXT' },
  // BULLPEN-84: who started the run: 'auto' (Bullpen by itself) or 'tap' (Kevin). Only 'auto' runs spend a prototype's
  // run budget; NULL on older rows, which count as automatic.
  { table: 'runs', column: 'started_by', definition: 'TEXT' },
  { table: 'decision_queue', column: 'standalone', definition: 'INTEGER NOT NULL DEFAULT 0' },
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

/**
 * chmod 0600 the db file and any WAL/SHM file (SQLite gives side files the main file's mode when it
 * creates them). Never follows a symlink: a symlinked db file makes this throw (startup fails closed).
 */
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
  relaxUsageRows(db);
  allowStartsPausedOverride(db);
  if (path !== MEMORY_DB) restrictDbFiles(path);
  return db;
}
