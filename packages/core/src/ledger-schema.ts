import { Database } from "bun:sqlite";
import {
  CALL_CONVERSATION_OUTCOMES,
  mergeCountry,
  parseCountryEntry,
  resolveCountryFromPayload,
  resolveCountryFromRecord,
  type CountrySource,
  type ResolvedCountry,
} from "@oneshot-gtm/shared-types";

/**
 * Ledger schema and migrations over a raw Database handle. Ledger.migrate calls
 * this once per connection after opening the database and setting PRAGMAs.
 *
 * SQL-stamped timestamps use YYYY-MM-DD HH:MM:SS, JS writes use toISOString(),
 * and provider timestamps retain their input format. String comparison is valid
 * only within a format: normalize cutoffs with toSqliteUtc and compare mixed
 * formats with julianday().
 *
 * Existing USD columns use REAL, with totals and caps compared in integer cents.
 * New money columns use INTEGER micro-dollars. Foreign keys are enforced: rows
 * referencing prospects(id) require an existing prospect.
 */
export interface LedgerMigration {
  version: number;
  name: string;
  up(db: Database): void;
}

/**
 * The ledger's schema history, oldest first; `PRAGMA user_version` records the
 * last one applied. To change the schema, append `{ version: N + 1, ... }` and
 * never edit a shipped step: an install on version N runs only what comes
 * after it, all in one transaction. A step may be non-idempotent (a table
 * rebuild, a data move) since it runs once per file.
 *
 * Version 1 is everything before versioning existed: `migrateLedgerSchema`,
 * which is idempotent, so it brings any older ledger (user_version 0) to the
 * same shape a fresh install gets.
 */
/** The migration that records which way the ledger's Bun release counts changes. */
const COUNT_RECORDED = 46;

export const LEDGER_MIGRATIONS: ReadonlyArray<LedgerMigration> = [
  { version: 1, name: "baseline", up: (db) => migrateLedgerSchema(db) },
  {
    // Which first-touch format arm (`standard` / `brief`) a draft was written
    // in, NULL when its trigger never set one, so outcomes split by format
    // the way `voice_key` splits them by voice card.
    version: 2,
    name: "draft-versions-format-key",
    up: (db) => {
      addColumnIfMissing(db, "draft_versions", "format_key", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_draft_versions_format ON draft_versions(play_name, format_key)",
      );
    },
  },
  {
    // Monotonic per-trigger rotation counter for hiring-signal/job-change's
    // company batches: unlike last_polled_at (a wall-clock value whose modulo
    // can repeat across runs), it steps by exactly 1 per completed run, so
    // the starting batch visits every index before repeating.
    version: 3,
    name: "triggers-company-batch-seq",
    up: (db) => {
      addColumnIfMissing(db, "triggers", "company_batch_seq", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // Outreach channel per queue row and per draft version (channels.ts).
    // Email is the default. X DMs were the only non-email first touch, and
    // the x-amplify-dm play is where they lived.
    version: 4,
    name: "outreach-channel",
    up: (db) => {
      for (const table of ["target_queue", "draft_versions"]) {
        const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === "channel")) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN channel TEXT NOT NULL DEFAULT 'email'`);
        }
      }
      db.exec("UPDATE target_queue SET channel = 'x' WHERE play_name = 'x-amplify-dm'");
      db.exec("UPDATE draft_versions SET channel = 'x' WHERE play_name = 'x-amplify-dm'");
    },
  },
  {
    // The channel a cadence runs on. A LinkedIn first touch enrolls the
    // prospect in the LinkedIn sequence (message after the invite is
    // accepted), not in its play's email follow-ups.
    version: 5,
    name: "cadence-channel",
    up: (db) => {
      const cols = db.query("PRAGMA table_info(cadence_state)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "channel")) {
        db.exec("ALTER TABLE cadence_state ADD COLUMN channel TEXT NOT NULL DEFAULT 'email'");
      }
    },
  },
  {
    // Whether a draft's angle was assigned by the trigger's even split
    // (`angleAssignment: "arm"`) rather than chosen for fit, so an angle
    // comparison can read only the controlled arm drafts. NULL = fit.
    version: 6,
    name: "draft-versions-angle-assignment",
    up: (db) => {
      addColumnIfMissing(db, "draft_versions", "angle_assignment", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_draft_versions_assignment ON draft_versions(play_name, angle_assignment)",
      );
    },
  },
  {
    // Learning-loop v2 (issue #750): founder-approved ICP rewrite proposals.
    // `icp_proposal_state` is a single evaluation lease/cooldown row (mirrors
    // `reply_learning_state`'s token/until_ms shape); `icp_proposals` holds
    // the generated proposals themselves, reviewed on `/queue`.
    version: 7,
    name: "icp-proposals",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS icp_proposal_state (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          attempted_ms INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          token TEXT,
          until_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS icp_proposals (
          id TEXT PRIMARY KEY,
          current_icp TEXT NOT NULL,
          proposed_icp TEXT NOT NULL,
          evidence_summary TEXT NOT NULL,
          created_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_icp_proposals_status ON icp_proposals(status, created_at DESC);
      `);
    },
  },
  {
    // Delivery checks for email sends on transports with no idempotency key
    // (Smartlead mailboxes, Gmail): how many copies the sending mailbox's
    // Sent folder actually holds for one recorded send. One row per checked
    // receipt; a provider-side retry shows up as observed > expected.
    version: 8,
    name: "send-delivery-checks",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS send_delivery_checks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          receipt_id INTEGER NOT NULL UNIQUE,
          sequence_event_id INTEGER,
          queue_id INTEGER,
          prospect_id INTEGER,
          transport TEXT NOT NULL,
          identity TEXT NOT NULL,
          recipient TEXT NOT NULL,
          subject TEXT NOT NULL,
          sent_at TEXT NOT NULL,
          status TEXT NOT NULL,
          expected INTEGER NOT NULL DEFAULT 1,
          observed INTEGER,
          message_ids TEXT NOT NULL DEFAULT '[]',
          delivered_at TEXT NOT NULL DEFAULT '[]',
          checked_at TEXT NOT NULL,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_send_delivery_status ON send_delivery_checks(status, checked_at DESC);
        CREATE INDEX IF NOT EXISTS idx_send_delivery_queue ON send_delivery_checks(queue_id);
        CREATE INDEX IF NOT EXISTS idx_send_delivery_event ON send_delivery_checks(sequence_event_id);
      `);
    },
  },
  {
    // How each reply's intent was decided: the classifier's confidence and
    // per-label probabilities (the decisions engine returns both), which
    // engine/model produced it, its cost in micro-dollars, when, and whether
    // the confidence was under the workspace's review threshold.
    version: 9,
    name: "inbox-reply-intent-details",
    up: (db) => {
      addColumnIfMissing(db, "inbox_replies", "intent_confidence", "REAL");
      addColumnIfMissing(db, "inbox_replies", "intent_probs", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "intent_classifier", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "intent_cost_micros", "INTEGER");
      addColumnIfMissing(db, "inbox_replies", "intent_classified_at", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "intent_review", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // One row per INTENDED outbound email, keyed by a semantic idempotency key
    // the caller derives from what the email is (workspace, play, recipient or
    // prospect, step), never from its text. The key is the claim: a second
    // attempt for the same key is refused or replayed instead of sent, and a
    // retry reuses the Message-ID on SMTP, but gets a new one on Gmail. The confirm
    // sweep moves submitted/uncertain rows to confirmed, failed or not_found
    // by finding the send in the mailbox's Sent folder.
    version: 10,
    name: "outbound-sends",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS outbound_sends (
          key TEXT PRIMARY KEY,
          identity_id TEXT NOT NULL,
          transport TEXT NOT NULL,
          recipient TEXT NOT NULL,
          subject TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          message_id TEXT,
          status TEXT NOT NULL,
          sent_evidence INTEGER NOT NULL DEFAULT 0,
          exact_resend INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          first_attempt_at TEXT NOT NULL,
          last_attempt_at TEXT NOT NULL,
          submitted_at TEXT,
          confirmed_at TEXT,
          checked_at TEXT,
          observed INTEGER,
          receipt_id INTEGER,
          queue_id INTEGER,
          prospect_id INTEGER,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_outbound_sends_status ON outbound_sends(status, last_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_sends_receipt ON outbound_sends(receipt_id);
      `);
    },
  },
  {
    // Mailbox replies move onto outbound_sends: the reply's threading (inbound
    // message, thread, In-Reply-To, References, MIME Date) is stored with the
    // claim, and a partial unique index allows one reply in flight per inbound
    // message. Rows of the old mailbox_attempts table are copied in under the
    // key the reply path already used; the table itself is left, unread.
    version: 11,
    name: "replies-on-outbound-sends",
    up: (db) => migrateRepliesOntoOutboundSends(db),
  },
  {
    // Capacity held by a sender pick until its email.send receipt lands, so
    // concurrent sends (any process) can't all read the same remaining cap.
    version: 12,
    name: "send-reservations",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS send_reservations (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          group_key   TEXT NOT NULL,
          identity_id TEXT NOT NULL,
          created_at  TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_send_reservations_created ON send_reservations(created_at);
      `);
    },
  },
  {
    // Unified learning proposals (issue #813): every learned change —
    // writing preference, prospect angle, campaign angle set, ICP rewrite —
    // waits for founder approval in `learning_proposals`; approved
    // preferences become `learning_guidance` rows; `learning_jobs` holds
    // one lease/cooldown row per generating job. The #750 ICP proposals are
    // copied in as kind `icp` (their old tables stay, unread). Drafts
    // record the guidance set they were written with (`learning_key`),
    // queue decisions may carry a structured reason, and prospects record
    // when their angle was approved or last proposed.
    version: 13,
    name: "learning-proposals",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS learning_proposals (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          scope_json TEXT NOT NULL DEFAULT '{}',
          scope_key TEXT NOT NULL DEFAULT '',
          current_json TEXT,
          proposed_json TEXT NOT NULL,
          evidence_json TEXT NOT NULL DEFAULT '{"refs":[]}',
          evidence_summary TEXT NOT NULL DEFAULT '',
          baseline_key TEXT NOT NULL DEFAULT '',
          dedupe_key TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          legacy INTEGER NOT NULL DEFAULT 0,
          source_version INTEGER,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          decided_json TEXT,
          applied_at TEXT,
          rolled_back_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_learning_proposals_status
          ON learning_proposals(status, kind, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_learning_proposals_scope
          ON learning_proposals(kind, scope_key, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_learning_proposals_pending_dedupe
          ON learning_proposals(kind, dedupe_key) WHERE status='pending';
        CREATE TABLE IF NOT EXISTS learning_guidance (
          id TEXT PRIMARY KEY,
          instruction TEXT NOT NULL,
          source TEXT NOT NULL,
          channel TEXT,
          stage TEXT,
          proposal_id TEXT,
          evidence_json TEXT NOT NULL DEFAULT '{"refs":[]}',
          status TEXT NOT NULL DEFAULT 'enabled',
          approved_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS learning_jobs (
          kind TEXT PRIMARY KEY,
          attempted_ms INTEGER NOT NULL DEFAULT 0,
          token TEXT,
          until_ms INTEGER NOT NULL DEFAULT 0,
          watermark INTEGER NOT NULL DEFAULT 0,
          refreshed_at TEXT,
          error TEXT
        );
        CREATE TABLE IF NOT EXISTS learning_state (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          guidance_version INTEGER NOT NULL DEFAULT 0
        );
      `);
      addColumnIfMissing(db, "draft_versions", "learning_key", "TEXT");
      addColumnIfMissing(db, "target_queue", "decision_reason", "TEXT");
      addColumnIfMissing(db, "prospects", "angle_approved_at", "TEXT");
      addColumnIfMissing(db, "prospects", "angle_proposed_at", "TEXT");
      copyIcpProposals(db);
    },
  },
  {
    // One pending angle revision per prospect, one per play (#813): the
    // pre-synthesis check in `listProspectsForAngle` runs outside the insert,
    // so two concurrent refreshes could both pass it. `LearningStore.insert`
    // already reads a unique-constraint failure as "already pending".
    version: 14,
    name: "learning-one-pending-angle-per-scope",
    up: (db) => {
      // v13 allowed several pending revisions per scope when their hooks
      // differed. Settle those first, keeping the newest for review, or the
      // index below would refuse to build and block the upgrade.
      db.exec(`
        UPDATE learning_proposals
           SET status = 'stale', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE status = 'pending'
           AND kind IN ('prospect_angle', 'campaign_angle')
           AND rowid <> (
             SELECT MAX(p2.rowid) FROM learning_proposals p2
              WHERE p2.kind = learning_proposals.kind
                AND p2.scope_key = learning_proposals.scope_key
                AND p2.status = 'pending');
        CREATE UNIQUE INDEX IF NOT EXISTS idx_learning_proposals_pending_scope
          ON learning_proposals(kind, scope_key)
          WHERE status = 'pending' AND kind IN ('prospect_angle', 'campaign_angle');
      `);
    },
  },
  {
    version: 15,
    name: "learning-context-and-applications",
    up: (db) => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS learning_contexts (
        key TEXT PRIMARY KEY, context_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS learning_applications (
        id TEXT PRIMARY KEY, action TEXT NOT NULL, value_json TEXT NOT NULL,
        previous_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
      addColumnIfMissing(db, "learning_proposals", "applied_key", "TEXT");
    },
  },
  {
    // The sequence owns its offer: `offer_json` (`{ offer, candidates,
    // origin }`) is written at enrollment and changed only through the
    // cadence, and `queue_id` links the cadence to the queue row it started
    // from. Until now the offer was pieced together on every read from the
    // intro's step-0 record and the sent row found by its address.
    version: 16,
    name: "cadence-offer",
    up: (db) => {
      addColumnIfMissing(db, "cadence_state", "offer_json", "TEXT");
      addColumnIfMissing(db, "cadence_state", "queue_id", "INTEGER");
      copyCadenceOffers(db);
    },
  },
  {
    // Answers from your code (code-answers-store.ts): one row per
    // how-it-works question a prospect asked, read against the founder's
    // source repo and approved before it joins the brief. `question_key`
    // is the normalized question; near-duplicates fold into an existing
    // row in the store, the unique index only catches exact repeats.
    // `files_json` pins the files the answer was read from ([{path,
    // sha256}]) so a change to any of them marks the answer stale.
    version: 17,
    name: "code-answers",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS code_answers (
          id TEXT PRIMARY KEY,
          question TEXT NOT NULL,
          question_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'open',
          answer TEXT,
          founder_edited INTEGER NOT NULL DEFAULT 0,
          why_unresolved TEXT,
          files_json TEXT NOT NULL DEFAULT '[]',
          commit_sha TEXT,
          prompt_version TEXT,
          digest TEXT,
          asked_count INTEGER NOT NULL DEFAULT 1,
          threads_json TEXT NOT NULL DEFAULT '[]',
          source_thread_key TEXT,
          deriving_at TEXT,
          derive_token TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          decided_at TEXT,
          decided_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_code_answers_status ON code_answers(status, updated_at DESC);
      `);
    },
  },
  {
    version: 18,
    name: "queue-lookup-indexes",
    up: (db) => {
      // Existing versioned ledgers do not re-run the baseline DDL below.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_queue_status_found ON target_queue(status, found_at DESC);
        CREATE INDEX IF NOT EXISTS idx_queue_prospect ON target_queue(prospect_id);
      `);
    },
  },
  {
    // A run hit by a OneShot outage is tried again soon (platform-health.ts):
    // the time of that try and how many have been made for the current outage.
    version: 19,
    name: "triggers-outage-retry",
    up: (db) => {
      addColumnIfMissing(db, "triggers", "retry_after", "TEXT");
      addColumnIfMissing(db, "triggers", "outage_retries", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // LinkedIn sends OneShot accepted whose outcome was not known when the
    // sender stopped waiting (ledger-linkedin-pending.ts). The LinkedIn sweep
    // resolves each one from OneShot's records; a retry checks it instead of
    // sending again.
    version: 20,
    name: "linkedin-pending-sends",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS linkedin_pending_sends (
          idempotency_key   TEXT PRIMARY KEY,
          kind              TEXT NOT NULL,  -- 'message' | 'invite'
          request_id        TEXT NOT NULL,
          account_workspace TEXT NOT NULL,
          account_id        TEXT NOT NULL,
          prospect_id       INTEGER,
          play_name         TEXT NOT NULL,
          step_index        INTEGER,
          queue_id          INTEGER,
          detail_json       TEXT NOT NULL,
          created_at        TEXT NOT NULL DEFAULT (datetime('now')),
          last_checked_at   TEXT,
          checks            INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_linkedin_pending_cadence
          ON linkedin_pending_sends(prospect_id, play_name);
      `);
    },
  },
  {
    // Failed LinkedIn sends per idempotency key (ledger-linkedin-attempts.ts):
    // OneShot never sends twice under one key, so a send whose job failed is
    // tried again under `<base_key>:r<attempt>`.
    version: 21,
    name: "linkedin-send-attempts",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS linkedin_send_attempts (
          base_key   TEXT PRIMARY KEY,
          attempt    INTEGER NOT NULL DEFAULT 0,
          last_code  TEXT,
          updated_at TEXT
        );
      `);
    },
  },
  {
    // What an automatic reply says (auto-reply.ts): the reason ('left_company'
    // | 'out_of_office' | 'other'), the first day back, the successor it names
    // (JSON, with the queue row once queued), and when it was read. On the
    // cadence: the time a hold lets the next step go (`held_until`), why
    // ('out-of-office', or 'left-company' / 'blocked' for a sequence the
    // reply or a policy bounce stopped), and the return date it came from.
    version: 22,
    name: "auto-reply-reasons",
    up: (db) => {
      addColumnIfMissing(db, "inbox_replies", "auto_reason", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "return_date", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "successor_json", "TEXT");
      addColumnIfMissing(db, "inbox_replies", "auto_classified_at", "TEXT");
      addColumnIfMissing(db, "cadence_state", "held_until", "TEXT");
      addColumnIfMissing(db, "cadence_state", "hold_reason", "TEXT");
      addColumnIfMissing(db, "cadence_state", "return_date", "TEXT");
    },
  },
  {
    // One pending writing preference per area (channel and stage), as v14
    // did for angles: a newer proposal supersedes the one waiting
    // (`LearningStore.insert`). Settle the backlog first, keeping the newest
    // per area, or the index would refuse to build. Drafts record who wrote
    // them (`writer`: 'template' | 'model'; NULL when unrecorded, as on every
    // older row), so a template's own text is never read as founder style.
    version: 23,
    name: "learning-one-pending-preference-per-area",
    up: (db) => {
      db.exec(`
        UPDATE learning_proposals
           SET status = 'stale', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               decided_json = '{"reason":"superseded"}'
         WHERE status = 'pending'
           AND kind = 'preference'
           AND rowid <> (
             SELECT p2.rowid FROM learning_proposals p2
              WHERE p2.kind = learning_proposals.kind
                AND p2.scope_key = learning_proposals.scope_key
                AND p2.status = 'pending'
              ORDER BY p2.created_at DESC, p2.rowid DESC LIMIT 1);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_learning_proposals_pending_preference
          ON learning_proposals(kind, scope_key)
          WHERE status = 'pending' AND kind = 'preference';
      `);
      addColumnIfMissing(db, "draft_versions", "writer", "TEXT");
    },
  },
  {
    // One row per finished finder run (ledger-finder-funnel.ts), so the
    // daily funnel can read what each finder found and spent. `source` is
    // the run's `FinderResult.source`, the key queue rows carry too.
    // Timestamps are ISO (JS-written); `halted` is the reason a run stopped
    // early, NULL when it ran to the end.
    version: 24,
    name: "finder-runs",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS finder_runs (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          name           TEXT NOT NULL,
          source         TEXT NOT NULL,
          started_at     TEXT NOT NULL,
          finished_at    TEXT NOT NULL,
          candidates     INTEGER NOT NULL DEFAULT 0,
          enqueued       INTEGER NOT NULL DEFAULT 0,
          dropped_dup    INTEGER NOT NULL DEFAULT 0,
          dropped_enrich INTEGER NOT NULL DEFAULT 0,
          dropped_role   INTEGER NOT NULL DEFAULT 0,
          dropped_icp    INTEGER NOT NULL DEFAULT 0,
          cost_usd       REAL NOT NULL DEFAULT 0,
          halted         TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_finder_runs_finished ON finder_runs(finished_at);
      `);
    },
  },
  {
    version: 25,
    name: "member-attribution",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "decided_by_member", "TEXT");
      addColumnIfMissing(db, "inbox_drafts", "edited_by", "TEXT");
      db.exec(`CREATE TABLE IF NOT EXISTS config_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member TEXT,
        section TEXT NOT NULL,
        changed_at TEXT NOT NULL
      )`);
    },
  },
  {
    version: 26,
    name: "queue-send-member",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "sent_by_member", "TEXT");
    },
  },
  {
    // The dialler (ledger-calls.ts): one row per call. `provider` is 'tel'
    // (nothing recorded) or 'twilio' (a bridged call: its SIDs, transcript and
    // suggested outcome). `outcome` is a `CallOutcome`, NULL until logged;
    // `reply_intent` the reply label it counts as. `phone` is the number
    // dialled, kept after a wrong-number clears the prospect's. `client_key`
    // is the dashboard's id for one save, so a retry writes one row.
    // `call_briefs` caches the brief for someone outside a cadence, so
    // reopening them pays nothing.
    version: 27,
    name: "calls",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS calls (
          id                 INTEGER PRIMARY KEY AUTOINCREMENT,
          prospect_id        INTEGER NOT NULL,
          play_name          TEXT,
          started_at         TEXT NOT NULL,
          duration_sec       INTEGER,
          outcome            TEXT,
          reply_intent       TEXT,
          note               TEXT,
          phone              TEXT,
          provider           TEXT NOT NULL DEFAULT 'tel',
          provider_call_sid  TEXT,
          client_key         TEXT,
          recording_sid      TEXT,
          transcript_status  TEXT NOT NULL DEFAULT 'none',
          transcript_json    TEXT,
          summary_json       TEXT,
          created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          FOREIGN KEY(prospect_id) REFERENCES prospects(id)
        );
        CREATE INDEX IF NOT EXISTS idx_calls_prospect ON calls(prospect_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_calls_outcome ON calls(outcome);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_client_key ON calls(client_key)
          WHERE client_key IS NOT NULL;
        CREATE TABLE IF NOT EXISTS call_briefs (
          prospect_id  INTEGER PRIMARY KEY,
          play_name    TEXT,
          brief_json   TEXT NOT NULL,
          brief_at     TEXT NOT NULL,
          FOREIGN KEY(prospect_id) REFERENCES prospects(id)
        );
      `);
    },
  },
  {
    // Bridged calls (call-bridge.ts) and who made each call. `member` is the
    // email of the member who placed or logged it, NULL for the install's
    // unlisted local owner (and for calls logged before this). `status` is a
    // bridged call's last-read state (shared-types CallRecordView.status);
    // `transcript_sid` the provider's transcript, once one was asked for.
    // `bridged_at` is set once, by the one poll that dials the prospect.
    // `discard_recording`: 1 = the prospect declined recording, delete it; 2 = deleted.
    version: 28,
    name: "calls-bridge",
    up: (db) => {
      addColumnIfMissing(db, "calls", "member", "TEXT");
      addColumnIfMissing(db, "calls", "status", "TEXT");
      addColumnIfMissing(db, "calls", "transcript_sid", "TEXT");
      addColumnIfMissing(db, "calls", "status_reason", "TEXT");
      addColumnIfMissing(db, "calls", "member_phone", "TEXT");
      addColumnIfMissing(db, "calls", "bridged_at", "TEXT");
      addColumnIfMissing(db, "calls", "commitments_json", "TEXT");
      addColumnIfMissing(db, "calls", "discard_recording", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // A bridged call's recording. `recording_from` is how it was asked for:
    // 'answer' (recorded from the prospect's answer) or 'consent' (the member
    // pressed Record); NULL = never. `recording_requested_at` starts the
    // transcript's give-up window. `discard_next_at` is when a pending
    // deletion is retried, so one that keeps failing waits behind the rest.
    version: 29,
    name: "calls-recording",
    up: (db) => {
      addColumnIfMissing(db, "calls", "recording_from", "TEXT");
      addColumnIfMissing(db, "calls", "recording_requested_at", "TEXT");
      addColumnIfMissing(db, "calls", "discard_next_at", "TEXT");
    },
  },
  {
    // The opt-out check (contact-optout.ts) runs once per prospect. Its
    // `lower(from_email)` match ruled out every index, so each check scanned
    // all replies. These hold only the unsubscribes, a handful of rows, which
    // the planner reads in place of the table.
    version: 30,
    name: "unsubscribe-reply-indexes",
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_inbox_replies_unsubscribe_kind
          ON inbox_replies(prospect_id) WHERE kind = 'unsubscribe';
        CREATE INDEX IF NOT EXISTS idx_inbox_replies_unsubscribe_intent
          ON inbox_replies(prospect_id) WHERE intent = 'unsubscribe';
      `);
    },
  },
  {
    // The reply credit on draft usage (ledger-drafts.ts DV_REPLIED) looks up
    // each sent version's slot and, for intro versions with no prospect id,
    // the prospect by lower-cased email. Without these, every lookup walked
    // the table: GET /api/triggers took ~37 s on a 7k-version ledger.
    version: 31,
    name: "draft-usage-indexes",
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_draft_versions_slot
          ON draft_versions(play_name, prospect_key, step_index, outcome);
        CREATE INDEX IF NOT EXISTS idx_prospects_email_lower ON prospects(lower(email));
      `);
    },
  },
  {
    // A LinkedIn reply's label (REPLY_INTENTS), copied from the shared inbox
    // store's message label when the reply is delivered here or labelled
    // later. NULL = not labelled yet. `intent_review` is the classifier's
    // under-the-floor flag. The opt-out check reads `intent = 'unsubscribe'`
    // once per prospect, so it gets a partial index like migration 30's.
    version: 32,
    name: "linkedin-reply-intent",
    up: (db) => {
      addColumnIfMissing(db, "channel_events", "intent", "TEXT");
      addColumnIfMissing(db, "channel_events", "intent_review", "INTEGER");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_channel_events_unsubscribe
          ON channel_events(prospect_id) WHERE intent = 'unsubscribe';
      `);
    },
  },
  {
    // How an email draft version opens (offer, bet, figure, question), read
    // from its body when it is recorded, so intro outcomes split by opening
    // the way `format_key` splits them by format. Older rows stay NULL.
    version: 33,
    name: "draft-versions-opening-key",
    up: (db) => {
      addColumnIfMissing(db, "draft_versions", "opening_key", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_draft_versions_opening ON draft_versions(play_name, opening_key)",
      );
    },
  },
  {
    // When a bridged call was first read connected, written once, so the
    // call timer reads the same on every page and after a reload. The live
    // bar reads calls that are not over yet; the partial index keeps that a
    // seek however many calls the workspace has made.
    version: 34,
    name: "calls-connected-at",
    up: (db) => {
      addColumnIfMissing(db, "calls", "connected_at", "TEXT");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_calls_live
          ON calls(started_at) WHERE provider = 'twilio' AND COALESCE(status, '') NOT IN ('ended', 'failed');
      `);
    },
  },
  {
    // The member stopped the recording mid-call (Stop recording); Record
    // clears it. What was recorded before is kept and transcribed.
    version: 35,
    name: "calls-recording-paused",
    up: (db) => {
      addColumnIfMissing(db, "calls", "recording_paused", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 36,
    name: "calls-neutral-references",
    up: (db) => {
      const columns = db.query("PRAGMA table_info(calls)").all() as Array<{ name: string }>;
      if (columns.some((c) => c.name === "call_ref")) return;
      db.exec(`
        ALTER TABLE calls RENAME COLUMN provider_call_sid TO call_ref;
        ALTER TABLE calls RENAME COLUMN recording_sid TO recording_ref;
        ALTER TABLE calls RENAME COLUMN transcript_sid TO transcript_ref;
        ALTER TABLE calls ADD COLUMN bridged INTEGER NOT NULL DEFAULT 0;
        UPDATE calls SET bridged = 1 WHERE provider = 'twilio';
        DROP INDEX idx_calls_live;
        CREATE INDEX idx_calls_live ON calls(started_at)
          WHERE bridged = 1 AND COALESCE(status, '') NOT IN ('ended', 'failed');
      `);
    },
  },
  {
    version: 37,
    name: "outbound-provider-key-generation",
    up: (db) => {
      addColumnIfMissing(
        db,
        "outbound_sends",
        "provider_key_generation",
        "INTEGER NOT NULL DEFAULT 0",
      );
    },
  },
  {
    // What an approval is bound to. `queue_revision.seq` steps on each write to
    // a queue row's channel, payload or draft, and the row takes the new value:
    // it never repeats, and a row changed or found after a page was read
    // carries a higher one. Earlier rows stay at 0 until they change.
    version: 38,
    name: "queue-row-revision",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "revision", "INTEGER NOT NULL DEFAULT 0");
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_revision (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          seq INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO queue_revision (id, seq) VALUES (1, 0);
      `);
    },
  },
  {
    version: 39,
    name: "queue-legacy-writer-revision",
    up: (db) => {
      // Older processes share this file but do not know to invalidate review tokens.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS queue_revision_insert AFTER INSERT ON target_queue
        WHEN NEW.revision = 0
        BEGIN
          UPDATE queue_revision SET seq = seq + 1 WHERE id = 1;
          UPDATE target_queue SET revision = (SELECT seq FROM queue_revision WHERE id = 1)
            WHERE id = NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS queue_revision_update
        AFTER UPDATE OF channel, payload_json, last_draft_json ON target_queue
        WHEN NEW.revision = OLD.revision AND
          (NEW.channel IS NOT OLD.channel OR NEW.payload_json IS NOT OLD.payload_json
            OR NEW.last_draft_json IS NOT OLD.last_draft_json)
        BEGIN
          UPDATE queue_revision SET seq = seq + 1 WHERE id = 1;
          UPDATE target_queue SET revision = (SELECT seq FROM queue_revision WHERE id = 1)
            WHERE id = NEW.id;
        END;
      `);
    },
  },
  {
    version: 40,
    name: "outbound-unresolved-compatibility",
    up: (db) => {
      addColumnIfMissing(db, "outbound_sends", "unresolved", "INTEGER NOT NULL DEFAULT 0");
      // Old workers hold uncertain sends; they misread unfamiliar statuses as accepted.
      db.exec(`
        UPDATE outbound_sends SET status = 'uncertain', unresolved = 1 WHERE status = 'unresolved';
        CREATE TRIGGER IF NOT EXISTS outbound_unresolved_hold BEFORE UPDATE OF status ON outbound_sends
        WHEN OLD.unresolved = 1 AND NEW.unresolved = 1 AND NEW.status != 'uncertain'
        BEGIN
          SELECT RAISE(ABORT, 'unresolved send requires accepted receipt evidence');
        END;
      `);
    },
  },
  {
    version: 41,
    name: "queue-approval-revision",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "approved_revision", "INTEGER");
      // An approval stores the revision it was written against. An older process
      // sharing this file stores none, so its approvals fail instead of landing
      // on a row its reviewer may not have read. Evidence ends with the approval.
      // The same process rewrites a channel, payload or draft without moving the
      // revision: an approved row it changes returns to pending, because its
      // drain reads status alone. A phone lookup's own marker is not outreach
      // content; the review time stays for the send that may follow.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS queue_approval_revision BEFORE UPDATE OF status ON target_queue
        WHEN NEW.status = 'approved' AND NEW.approved_revision IS NOT OLD.revision
        BEGIN
          SELECT RAISE(ABORT, 'approval requires the reviewed row revision');
        END;
        CREATE TRIGGER IF NOT EXISTS queue_approval_withdrawn AFTER UPDATE OF status ON target_queue
        WHEN NEW.status != 'approved' AND NEW.approved_revision IS NOT NULL
        BEGIN
          UPDATE target_queue SET approved_revision = NULL WHERE id = NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS queue_approval_outlived
        AFTER UPDATE OF channel, payload_json, last_draft_json ON target_queue
        WHEN OLD.status = 'approved' AND NEW.status = 'approved' AND NEW.sent_at IS NULL
          AND NEW.revision = OLD.revision
          AND (NEW.channel IS NOT OLD.channel OR NEW.last_draft_json IS NOT OLD.last_draft_json
            OR (NEW.payload_json IS NOT OLD.payload_json AND NOT COALESCE(
              CASE WHEN json_valid(NEW.payload_json) AND json_valid(OLD.payload_json)
                THEN json_remove(NEW.payload_json, '$.phoneLookup')
                  = json_remove(OLD.payload_json, '$.phoneLookup') END, 0)))
        BEGIN
          UPDATE target_queue SET status = 'pending' WHERE id = NEW.id;
        END;
      `);
    },
  },
  {
    version: 42,
    name: "queue-legacy-edit-refusal",
    up: (db) => {
      // A statement's change count includes its triggers' writes, and an older
      // build reads any count but 1 from its guarded draft, details and phone
      // statements as a refusal. So no trigger writes where one of those can
      // land: a sent row and a lookup's own marker keep their revision, and
      // any other edit to an idle unsent row is refused before it is stored.
      // What stays is what those statements never write: a channel switch, a
      // send in flight, and the draft that records a send.
      const details = `(NEW.payload_json IS NOT OLD.payload_json AND NOT COALESCE(
        CASE WHEN json_valid(NEW.payload_json) AND json_valid(OLD.payload_json)
          THEN json_remove(NEW.payload_json, '$.phoneLookup')
            = json_remove(OLD.payload_json, '$.phoneLookup') END, 0))`;
      const unsent = "NEW.revision = OLD.revision AND OLD.status != 'sent' AND OLD.sent_at IS NULL";
      db.exec(`
        DROP TRIGGER IF EXISTS queue_revision_update;
        CREATE TRIGGER queue_revision_update
        AFTER UPDATE OF channel, payload_json, last_draft_json ON target_queue
        WHEN ${unsent} AND (NEW.channel IS NOT OLD.channel
          OR NEW.last_draft_json IS NOT OLD.last_draft_json OR ${details})
        BEGIN
          UPDATE queue_revision SET seq = seq + 1 WHERE id = 1;
          UPDATE target_queue SET revision = (SELECT seq FROM queue_revision WHERE id = 1)
            WHERE id = NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS queue_legacy_edit
        BEFORE UPDATE OF payload_json, last_draft_json ON target_queue
        WHEN ${unsent} AND OLD.send_started_at IS NULL AND NEW.channel IS OLD.channel
          AND (${details} OR (NEW.last_draft_json IS NOT OLD.last_draft_json AND NOT COALESCE(
            CASE WHEN json_valid(NEW.last_draft_json)
              THEN json_extract(NEW.last_draft_json, '$.sent') = 1 END, 0)))
        BEGIN
          SELECT RAISE(ABORT, 'queue edit requires the current oneshot-gtm build: upgrade to change a draft or details');
        END;
      `);
    },
  },
  {
    version: 43,
    name: "queue-legacy-write",
    up: (db) => {
      // An older build's edit to an unsent row has to land (its sends record
      // themselves through one) and report the single change that build reads
      // as stored. So the trigger makes the write itself, with the new revision
      // and the withdrawn approval, and skips the statement's own: one counted
      // change in all. That leaves no second write for the counter, so a
      // revision is numbered past the counter and every row's, and a deleted
      // row hands its number to the counter.
      const kept = new Set(["id", "revision", "status", "approved_revision"]);
      const copied = (db.query("PRAGMA table_info(target_queue)").all() as Array<{ name: string }>)
        .filter((c) => !kept.has(c.name))
        .map((c) => `"${c.name}" = NEW."${c.name}"`)
        .join(", ");
      const head = `MAX((SELECT seq FROM queue_revision WHERE id = 1),
        (SELECT MAX(revision) FROM target_queue))`;
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_queue_revision ON target_queue(revision);
        DROP TRIGGER IF EXISTS queue_legacy_edit;
        DROP TRIGGER IF EXISTS queue_revision_update;
        DROP TRIGGER IF EXISTS queue_revision_insert;
        CREATE TRIGGER queue_revision_insert AFTER INSERT ON target_queue
        WHEN NEW.revision = 0
        BEGIN
          UPDATE queue_revision SET seq = ${head} + 1 WHERE id = 1;
          UPDATE target_queue SET revision = (SELECT seq FROM queue_revision WHERE id = 1)
            WHERE id = NEW.id;
        END;
        DROP TRIGGER IF EXISTS queue_legacy_write;
        CREATE TRIGGER queue_legacy_write
        BEFORE UPDATE OF channel, payload_json, last_draft_json ON target_queue
        WHEN NEW.revision = OLD.revision AND OLD.status != 'sent' AND OLD.sent_at IS NULL
          AND (NEW.channel IS NOT OLD.channel OR NEW.last_draft_json IS NOT OLD.last_draft_json
            OR (NEW.payload_json IS NOT OLD.payload_json AND NOT COALESCE(
              CASE WHEN json_valid(NEW.payload_json) AND json_valid(OLD.payload_json)
                THEN json_remove(NEW.payload_json, '$.phoneLookup')
                  = json_remove(OLD.payload_json, '$.phoneLookup') END, 0)))
        BEGIN
          UPDATE target_queue SET ${copied}, revision = ${head} + 1,
            status = CASE WHEN OLD.status = 'approved' AND NEW.status = 'approved'
              THEN 'pending' ELSE NEW.status END,
            approved_revision = CASE WHEN OLD.status != 'approved' AND NEW.status = 'approved'
              THEN NEW.approved_revision END
          WHERE id = OLD.id;
          SELECT RAISE(IGNORE);
        END;
        CREATE TRIGGER IF NOT EXISTS queue_revision_delete AFTER DELETE ON target_queue
        WHEN OLD.revision > (SELECT seq FROM queue_revision WHERE id = 1)
        BEGIN
          UPDATE queue_revision SET seq = OLD.revision WHERE id = 1;
        END;
      `);
    },
  },
  {
    version: 44,
    name: "queue-approval-write",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "approval_write", "INTEGER NOT NULL DEFAULT 0");
      // A retained revision proves the earlier approval, not this writer's review.
      db.exec(`
        DROP TRIGGER IF EXISTS queue_approval_revision;
        CREATE TRIGGER queue_approval_revision BEFORE UPDATE OF status ON target_queue
        WHEN NEW.status = 'approved' AND (NEW.approved_revision IS NOT OLD.revision
          OR NEW.approval_write IS NOT OLD.approval_write + 1)
        BEGIN
          SELECT RAISE(ABORT, 'approval requires the reviewed row revision');
        END;
      `);
    },
  },
  {
    version: 45,
    name: "queue-pending-membership-revision",
    up: (db) => {
      const kept = new Set(["id", "revision", "approved_revision"]);
      const copied = (db.query("PRAGMA table_info(target_queue)").all() as Array<{ name: string }>)
        .filter((c) => !kept.has(c.name))
        .map((c) => `"${c.name}" = NEW."${c.name}"`)
        .join(", ");
      // A bulk read excludes later arrivals to pending, including legacy restores.
      // One counted write keeps the older restore's success check truthful.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS queue_pending_revision BEFORE UPDATE OF status ON target_queue
        WHEN NEW.status = 'pending' AND OLD.status != 'pending' AND NEW.revision = OLD.revision
        BEGIN
          UPDATE target_queue SET ${copied}, approved_revision = NULL,
            revision = MAX((SELECT seq FROM queue_revision WHERE id = 1),
              (SELECT MAX(revision) FROM target_queue)) + 1
          WHERE id = OLD.id;
          SELECT RAISE(IGNORE);
        END;
      `);
    },
  },
  {
    version: COUNT_RECORDED,
    name: "queue-legacy-write-count",
    up: (db) => {
      addColumnIfMissing(db, "queue_revision", "direct_count", "INTEGER NOT NULL DEFAULT 0");
      setDirectCount(db, countsTriggerWrites());
      const head = `MAX((SELECT seq FROM queue_revision WHERE id = 1),
        (SELECT MAX(revision) FROM target_queue))`;
      installLegacyRewrite(db, {
        name: "queue_legacy_write",
        of: "channel, payload_json, last_draft_json",
        when: `NEW.revision = OLD.revision AND OLD.status != 'sent' AND OLD.sent_at IS NULL
          AND (NEW.channel IS NOT OLD.channel OR NEW.last_draft_json IS NOT OLD.last_draft_json
            OR (NEW.payload_json IS NOT OLD.payload_json AND NOT COALESCE(
              CASE WHEN json_valid(NEW.payload_json) AND json_valid(OLD.payload_json)
                THEN json_remove(NEW.payload_json, '$.phoneLookup')
                  = json_remove(OLD.payload_json, '$.phoneLookup') END, 0)))`,
        kept: ["revision", "status", "approved_revision"],
        set: `revision = ${head} + 1,
          status = CASE WHEN OLD.status = 'approved' AND NEW.status = 'approved'
            THEN 'pending' ELSE NEW.status END,
          approved_revision = CASE WHEN OLD.status != 'approved' AND NEW.status = 'approved'
            THEN NEW.approved_revision END`,
      });
      installLegacyRewrite(db, {
        name: "queue_pending_revision",
        of: "status",
        when: "NEW.status = 'pending' AND OLD.status != 'pending' AND NEW.revision = OLD.revision",
        kept: ["revision", "approved_revision"],
        set: `approved_revision = NULL, revision = ${head} + 1`,
      });
    },
  },
  {
    version: 47,
    name: "queue-move-restore",
    up: (db) => {
      // Older builds restore failed workspace moves without a revision.
      // Preserve the reviewed revision across overlapping reservations so
      // only unchanged content can regain approval. COALESCE keeps a NULL
      // note from bypassing the guard.
      const reservation = `NEW.status = 'rejected' AND COALESCE(NEW.notes ${MOVE_NOTE}, 0)
        AND (OLD.status = 'approved' OR (OLD.status = 'rejected'
          AND COALESCE(OLD.notes ${MOVE_NOTE}, 0) AND NEW.notes IS NOT OLD.notes))`;
      db.exec(`
        DROP TRIGGER IF EXISTS queue_approval_withdrawn;
        CREATE TRIGGER queue_approval_withdrawn AFTER UPDATE OF status ON target_queue
        WHEN NEW.status != 'approved' AND NEW.approved_revision IS NOT NULL
          AND NOT COALESCE(${reservation}, 0)
        BEGIN
          UPDATE target_queue SET approved_revision = NULL WHERE id = NEW.id;
        END;
        DROP TRIGGER IF EXISTS queue_approval_revision;
        CREATE TRIGGER queue_approval_revision BEFORE UPDATE OF status ON target_queue
        WHEN NEW.status = 'approved' AND (NEW.approved_revision IS NOT OLD.revision
          OR NEW.approval_write IS NOT OLD.approval_write + 1) AND NOT COALESCE(${MOVE_RESTORE}, 0)
        BEGIN
          SELECT RAISE(ABORT, 'approval requires the reviewed row revision');
        END;
      `);
      installMoveRestore(db, "OLD.approved_revision IS OLD.revision");
    },
  },
  {
    version: 48,
    name: "outbound-unresolved-acceptance",
    up: (db) => {
      // A send still in flight when another caller held its expired claim as
      // unresolved confirms with the receipt of its own acceptance. That is the
      // evidence `sends resolve` asks for, so it lands and releases the hold
      // instead of leaving accepted mail for manual resolution.
      const accepted = `NEW.status = 'confirmed' AND NEW.transport = 'oneshot' AND EXISTS (
        SELECT 1 FROM receipts r WHERE r.id = NEW.receipt_id AND r.call_type = 'email.send'
          AND r.sender_identity = NEW.identity_id AND r.oneshot_request_id = NEW.message_id
          AND json_valid(r.signed_receipt)
          AND json_extract(r.signed_receipt, '$.request_id') = r.oneshot_request_id
          AND json_extract(r.signed_receipt, '$.status') = 'sent'
          AND json_extract(r.signed_receipt, '$.email.status') = 'sent'
          AND json_extract(r.signed_receipt, '$.email.id') IS NOT NULL
          AND julianday(r.created_at) >= julianday(NEW.first_attempt_at) - 1.0 / 86400)`;
      db.exec(`
        DROP TRIGGER IF EXISTS outbound_unresolved_hold;
        CREATE TRIGGER outbound_unresolved_hold BEFORE UPDATE OF status ON outbound_sends
        WHEN OLD.unresolved = 1 AND NEW.unresolved = 1 AND NEW.status != 'uncertain'
          AND NOT COALESCE(${accepted}, 0)
        BEGIN
          SELECT RAISE(ABORT, 'unresolved send requires accepted receipt evidence');
        END;
        CREATE TRIGGER IF NOT EXISTS outbound_unresolved_accepted AFTER UPDATE OF status ON outbound_sends
        WHEN OLD.unresolved = 1 AND NEW.unresolved = 1 AND COALESCE(${accepted}, 0)
        BEGIN
          UPDATE outbound_sends SET unresolved = 0 WHERE key = NEW.key;
        END;
      `);
    },
  },
  {
    version: 49,
    name: "queue-move-outcome",
    up: (db) => {
      // A move's hand-over outcome lives only in the process that made it, so
      // every server sharing the ledger records its moves here. A failed move
      // restores nothing while another move of the row imported it or may
      // still: its destination can hold the person before its process knows.
      // An older build's restore consults the same recorded outcomes. A move
      // whose response was lost stays unresolved regardless of its age.
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_moves (
          move_id TEXT PRIMARY KEY,
          queue_id INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'imported', 'failed')),
          started_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_queue_moves_queue ON queue_moves(queue_id);
      `);
      installMoveRestore(
        db,
        `OLD.approved_revision IS OLD.revision
          AND NOT EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = OLD.id
            AND m.state IN ('imported', 'pending'))`,
      );
    },
  },
  {
    version: 50,
    name: "queue-move-restore-snapshot",
    up: (db) => {
      addColumnIfMissing(db, "queue_moves", "restore_json", "TEXT");
      addColumnIfMissing(db, "queue_moves", "reserved_note", "TEXT");
      installMoveHold(db, "m.state IN ('imported', 'pending')");
    },
  },
  {
    // The connection a LinkedIn send under the current key went to, written
    // before the request (ledger-linkedin-attempts.ts): a retry or a recovery
    // of a send that may have gone out stays with that wallet and account.
    version: 51,
    name: "linkedin-send-dispatch-sender",
    up: (db) => {
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_key", "TEXT");
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_workspace", "TEXT");
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_account_id", "TEXT");
    },
  },
  {
    version: 52,
    name: "queue-move-report",
    up: (db) => {
      // A move ends only on its destination's word. `queue_imports` is that
      // word, on the destination's ledger: each move it was sent is recorded
      // `imported` with the import, or `refused` when the source asks before
      // one landed, and the import refuses a move recorded `refused`. Both
      // are written under the write lock, so the answer given is final.
      // `destination` names the workspace a source asks.
      addColumnIfMissing(db, "queue_moves", "destination", "TEXT");
      // The destination's ledger, by the token it was created with: an answer
      // from any other ledger that took the workspace's name settles nothing.
      addColumnIfMissing(db, "queue_moves", "destination_ledger", "TEXT");
      const unreported = "m.state = 'pending'";
      const unsent = "id = NEW.queue_id AND status != 'sent' AND sent_at IS NULL";
      const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
      // Any build's audited approval is left unwritten while a move of the row
      // is unreported (ignored, not aborted, so an older approve-all takes its
      // other rows); a restore is `queue_move_held`'s. A row approved under such
      // a move before this migration goes back to pending.
      // A recorded import names its move in the row's note unless a person
      // typed it, and moves the revision past any page read before it.
      db.exec(`
        CREATE TABLE IF NOT EXISTS ledger_identity (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          token TEXT NOT NULL
        );
        INSERT OR IGNORE INTO ledger_identity (id, token) VALUES (1, lower(hex(randomblob(16))));
        CREATE TABLE IF NOT EXISTS queue_imports (
          move_id TEXT PRIMARY KEY,
          outcome TEXT NOT NULL CHECK (outcome IN ('imported', 'refused')),
          queue_id INTEGER,
          recorded_at TEXT NOT NULL
        );
        DROP TRIGGER IF EXISTS queue_move_unreported_approval;
        CREATE TRIGGER queue_move_unreported_approval BEFORE UPDATE OF status ON target_queue
        WHEN NEW.status = 'approved' AND OLD.status != 'approved'
          AND NEW.approval_write IS NOT OLD.approval_write
          AND EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = OLD.id AND ${unreported})
        BEGIN
          SELECT RAISE(IGNORE);
        END;
        UPDATE target_queue SET status = 'pending', reviewed_at = NULL
        WHERE status = 'approved' AND sent_at IS NULL
          AND EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = target_queue.id AND ${unreported});
        DROP TRIGGER IF EXISTS queue_move_imported;
        CREATE TRIGGER queue_move_imported AFTER UPDATE OF state ON queue_moves
        WHEN NEW.state = 'imported' AND OLD.state != 'imported'
        BEGIN
          UPDATE target_queue SET status = 'rejected', reviewed_at = ${now}, decision = 'reject',
            decided_at = ${now}, decided_by = 'human', decided_by_member = NULL,
            decision_reason = 'other',
            notes = COALESCE(NULLIF(NEW.reserved_note, ''), notes)
          WHERE ${unsent} AND status != 'rejected';
          UPDATE target_queue SET notes = NEW.reserved_note
          WHERE ${unsent} AND status = 'rejected' AND NULLIF(NEW.reserved_note, '') IS NOT NULL
            AND notes IS NOT NEW.reserved_note
            AND notes IN (SELECT reserved_note FROM queue_moves WHERE queue_id = NEW.queue_id);
          UPDATE queue_revision
          SET seq = MAX(seq, COALESCE((SELECT MAX(revision) FROM target_queue), 0)) + 1
          WHERE id = 1;
          UPDATE target_queue SET revision = (SELECT seq FROM queue_revision WHERE id = 1)
          WHERE ${unsent};
        END;
      `);
    },
  },
  {
    version: 53,
    name: "receipt-payment-claim",
    up: (db) => {
      addColumnIfMissing(db, "receipts", "payment_claim_token", "TEXT");
      db.exec(`CREATE INDEX IF NOT EXISTS idx_receipts_payment_claim
        ON receipts(payment_claim_token) WHERE payment_claim_token IS NOT NULL`);
    },
  },
  {
    // What a dispatched LinkedIn send was, so a retry repeats it, and its
    // reservation's token and admission, which say whether the key may move.
    version: 54,
    name: "linkedin-send-dispatch-operation",
    up: (db) => {
      for (const column of ["kind", "conversation_id", "profile", "token", "admitted_at"])
        addColumnIfMissing(db, "linkedin_send_attempts", `sender_${column}`, "TEXT");
    },
  },
  {
    // A build that reserves a send by writing `sender_key` neither holds a
    // token nor admits before its request, so its send could leave from a
    // second wallet. The key moves to a column that build does not read and
    // the one it writes is refused: it stops before any request.
    version: 55,
    name: "linkedin-send-dispatch-fence",
    up: (db) => {
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_reserved_key", "TEXT");
      const refuse = `WHEN NEW.sender_key IS NOT NULL BEGIN
        SELECT RAISE(ABORT, 'LinkedIn message requires the current oneshot-gtm build: upgrade to send it');
      END`;
      db.exec(`
        UPDATE linkedin_send_attempts SET sender_reserved_key = sender_key, sender_key = NULL
          WHERE sender_key IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS linkedin_dispatch_legacy_insert
          BEFORE INSERT ON linkedin_send_attempts ${refuse};
        CREATE TRIGGER IF NOT EXISTS linkedin_dispatch_legacy_update
          BEFORE UPDATE OF sender_key ON linkedin_send_attempts ${refuse};
      `);
    },
  },
  {
    version: 56,
    name: "queue-send-owner",
    up: (db) => {
      // The process holding each sending marker: a cold boot leaves a running
      // process's claim alone (`sweepStaleQueueSends`).
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_send_owners (
          queue_id INTEGER PRIMARY KEY,
          marker TEXT NOT NULL,
          pid INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 57,
    name: "queue-import-count",
    up: (db) => {
      // `imports` counts the imports this ledger committed, from those it held
      // when it first counted (null until then); a file beside the database
      // holds the same count where a backup of it does not reach.
      // `restored_at` is when that file last did not vouch for this ledger, the
      // first time it was counted included (`QueueStore.restoredAt`).
      addColumnIfMissing(db, "ledger_identity", "imports", "INTEGER");
      addColumnIfMissing(db, "ledger_identity", "restored_at", "TEXT");
    },
  },
  {
    version: 58,
    name: "queue-move-session",
    up: (db) => {
      // The destination server's open handle the move was sent to
      // (`QueueStore.session`): only it can say the import never landed, and
      // a refusal is recorded with the handle that gave it.
      addColumnIfMissing(db, "queue_moves", "destination_session", "TEXT");
      addColumnIfMissing(db, "queue_imports", "session", "TEXT");
    },
  },
  {
    version: 59,
    name: "queue-legacy-refusal-fence",
    up: (db) => {
      // A refusal told to the source of a move that sent no id must hold
      // against every build on this ledger, and an older one writes the row
      // unasked. So the ledger refuses it, unless the write carries the mark
      // of a named move (`QueueStore.asNamedImport`), which no commit holds.
      const moved =
        "CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.movedFrom') END";
      const source = `CASE WHEN json_valid(NEW.payload_json)
            THEN 'legacy:' || json_extract(NEW.payload_json, '$.movedFrom.workspace')
              || ':' || json_extract(NEW.payload_json, '$.movedFrom.queueId') END`;
      const refused = `EXISTS (SELECT 1 FROM queue_imports
            WHERE move_id = ${source} AND outcome = 'refused')
          AND NOT EXISTS (SELECT 1 FROM queue_named_imports WHERE source = ${source})`;
      const abort = `SELECT RAISE(ABORT, 'this move was already answered as not imported: move the row again from the current oneshot-gtm build');`;
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_named_imports (source TEXT PRIMARY KEY);
        DROP TRIGGER IF EXISTS queue_legacy_refused_import;
        CREATE TRIGGER queue_legacy_refused_import BEFORE INSERT ON target_queue
        WHEN ${refused}
        BEGIN
          ${abort}
        END;
        DROP TRIGGER IF EXISTS queue_legacy_refused_reopen;
        CREATE TRIGGER queue_legacy_refused_reopen BEFORE UPDATE OF payload_json ON target_queue
        WHEN ${moved} IS NOT ${moved.replaceAll("NEW.", "OLD.")} AND ${refused}
        BEGIN
          ${abort}
        END;
      `);
    },
  },
  {
    version: 60,
    name: "linkedin-send-dispatch-text",
    up: (db) => {
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_text", "TEXT");
    },
  },
  {
    version: 61,
    name: "linkedin-send-dispatch-text-key",
    up: (db) => {
      // Older writers can leave another attempt's text, so its owner cannot be backfilled.
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_text_key", "TEXT");
    },
  },
  {
    // A build that reserves, admits or releases without storing the text
    // would leave another send's text under the key. Only writes that also
    // advance `sender_write`, which that build does not know, get through.
    version: 62,
    name: "linkedin-send-dispatch-writer-fence",
    up: (db) => {
      addColumnIfMissing(db, "linkedin_send_attempts", "sender_write", "INTEGER");
      const refuse = `BEGIN
        SELECT RAISE(ABORT, 'LinkedIn message requires the current oneshot-gtm build: upgrade to send it');
      END`;
      db.exec(`
        DROP TRIGGER IF EXISTS linkedin_dispatch_writer_insert;
        CREATE TRIGGER linkedin_dispatch_writer_insert
          BEFORE INSERT ON linkedin_send_attempts
          WHEN NEW.sender_reserved_key IS NOT NULL AND NEW.sender_write IS NULL ${refuse};
        DROP TRIGGER IF EXISTS linkedin_dispatch_writer_update;
        CREATE TRIGGER linkedin_dispatch_writer_update
          BEFORE UPDATE OF sender_reserved_key, sender_token, sender_admitted_at
          ON linkedin_send_attempts
          WHEN NEW.sender_write IS OLD.sender_write
            AND (NEW.sender_reserved_key IS NOT OLD.sender_reserved_key
              OR NEW.sender_token IS NOT OLD.sender_token
              OR NEW.sender_admitted_at IS NOT OLD.sender_admitted_at) ${refuse};
      `);
    },
  },
  {
    version: 63,
    name: "linkedin-send-dispatch-readmission-fence",
    up: (db) => {
      // An unchanged admission timestamp still authorizes the older sender to submit.
      db.exec(`
        DROP TRIGGER IF EXISTS linkedin_dispatch_writer_update;
        CREATE TRIGGER linkedin_dispatch_writer_update
          BEFORE UPDATE OF sender_reserved_key, sender_token, sender_admitted_at
          ON linkedin_send_attempts
          WHEN NEW.sender_write IS OLD.sender_write
        BEGIN
          SELECT RAISE(ABORT, 'LinkedIn message requires the current oneshot-gtm build: upgrade to send it');
        END;
      `);
    },
  },
  {
    version: 64,
    name: "oneshot-bridge-admission",
    up: (db) => {
      addColumnIfMissing(db, "calls", "bridge_start_key", "TEXT");
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_bridge_start ON calls(bridge_start_key)
          WHERE bridge_start_key IS NOT NULL;
        CREATE TABLE IF NOT EXISTS bridge_starts (
          key TEXT PRIMARY KEY NOT NULL,
          prospect_id INTEGER NOT NULL UNIQUE,
          member TEXT NOT NULL UNIQUE,
          started_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 65,
    name: "bridge-cleanup-and-wallet",
    up: (db) => {
      addColumnIfMissing(db, "bridge_starts", "cleanup_call_ref", "TEXT");
      addColumnIfMissing(db, "calls", "bridge_wallet", "TEXT");
    },
  },
  {
    version: 66,
    name: "dashboard-query-indexes",
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_target_queue_source_reviewed ON target_queue(source, reviewed_at);
        CREATE INDEX IF NOT EXISTS idx_target_queue_found_at ON target_queue(found_at);
        CREATE INDEX IF NOT EXISTS idx_target_queue_decided_at ON target_queue(decided_at);
        CREATE INDEX IF NOT EXISTS idx_sequence_events_created ON sequence_events(created_at);
        CREATE INDEX IF NOT EXISTS idx_sequence_events_channel ON sequence_events(channel);
        CREATE INDEX IF NOT EXISTS idx_sequence_events_status ON sequence_events(status);
      `);
    },
  },
  {
    version: 67,
    name: "call-script-technique",
    up: (db) => {
      addColumnIfMissing(db, "calls", "script_technique", "TEXT");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_calls_technique ON calls(script_technique, started_at);",
      );
    },
  },
  {
    version: 68,
    name: "outbound-queue-provenance",
    up: (db) => {
      addColumnIfMissing(db, "outbound_sends", "queue_revision", "INTEGER");
      addColumnIfMissing(db, "outbound_sends", "queue_source", "TEXT");
    },
  },
  {
    version: 69,
    name: "call-offer-and-confirmed-notes",
    up: (db) => {
      // The offer a call was made with, and what the founder confirmed of it.
      for (const column of ["offer_key", "offer_json", "objection", "current_process", "next_step"])
        addColumnIfMissing(db, "calls", column, "TEXT");
      // Every offer a brief was written from, so a call can name the one its
      // caller read after the brief itself is gone. `ref` hashes the whole
      // snapshot; `offer_key` is the offer's version.
      // The trigger: confirmed notes belong to a conversation. `setCallOutcome`
      // clears them in the statement that sets a missed-call outcome. A writer
      // that does not know the columns (an older build) is refused: it can
      // neither erase them nor leave them behind that outcome.
      const spoke = CALL_CONVERSATION_OUTCOMES.map((o) => `'${o}'`).join(", ");
      db.exec(`
        CREATE TABLE IF NOT EXISTS call_offers_shown (
          prospect_id    INTEGER NOT NULL,
          play_name      TEXT NOT NULL,
          ref            TEXT NOT NULL,
          offer_key      TEXT NOT NULL,
          snapshot_json  TEXT NOT NULL,
          shown_at       TEXT NOT NULL,
          PRIMARY KEY (prospect_id, play_name, ref),
          FOREIGN KEY(prospect_id) REFERENCES prospects(id)
        );
        CREATE INDEX IF NOT EXISTS idx_call_offers_shown_key
          ON call_offers_shown(prospect_id, offer_key, shown_at);
        DROP TRIGGER IF EXISTS calls_notes_need_conversation;
        CREATE TRIGGER IF NOT EXISTS calls_refuse_notes_without_conversation
          BEFORE UPDATE OF outcome ON calls
          WHEN (NEW.outcome IS NULL OR NEW.outcome NOT IN (${spoke}))
            AND (NEW.objection IS NOT NULL OR NEW.current_process IS NOT NULL
                 OR NEW.next_step IS NOT NULL)
        BEGIN
          SELECT RAISE(ABORT, 'this call has confirmed notes: update the server to change it to an outcome where nobody spoke');
        END;
      `);
    },
  },
  {
    version: 70,
    name: "call-first-touch",
    up: (db) => {
      // The queue row a call settled as its first touch: a later log of the
      // call goes by it.
      addColumnIfMissing(db, "calls", "first_touch_queue_id", "INTEGER");
      // What a bridged call's start said of it: the first-call row it was
      // placed from, 0 for none, NULL when the start did not say.
      addColumnIfMissing(db, "calls", "first_touch_choice", "INTEGER");
      // A row on the call channel is never claimed, drafted or sent. An older
      // build reads the channel as email, so the ledger skips its claim, its
      // sending marker and its draft, and takes the row to sent only once it
      // is marked reached by a call (`queue_call_reached`), which that build
      // cannot write.
      const call = "OLD.channel = 'call' AND NEW.channel = 'call'";
      const [leased, marked, drafted] = [
        "drain_claimed_at",
        "send_started_at",
        "last_draft_json",
      ].map((column) => `(NEW.${column} IS NOT NULL AND NEW.${column} IS NOT OLD.${column})`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS queue_call_reached (queue_id INTEGER PRIMARY KEY);
        CREATE INDEX IF NOT EXISTS idx_calls_first_touch ON calls(first_touch_queue_id)
          WHERE first_touch_queue_id IS NOT NULL;
        DROP TRIGGER IF EXISTS queue_call_claim;
        CREATE TRIGGER queue_call_claim
        BEFORE UPDATE OF drain_claimed_at, send_started_at ON target_queue
        WHEN ${call} AND (${leased} OR ${marked})
        BEGIN
          SELECT RAISE(IGNORE);
        END;
        DROP TRIGGER IF EXISTS queue_call_draft;
        CREATE TRIGGER queue_call_draft BEFORE UPDATE OF last_draft_json ON target_queue
        WHEN ${call} AND ${drafted}
        BEGIN
          SELECT RAISE(IGNORE);
        END;
        DROP TRIGGER IF EXISTS queue_call_sent;
        CREATE TRIGGER queue_call_sent BEFORE UPDATE OF status ON target_queue
        WHEN ${call} AND NEW.status = 'sent' AND OLD.status != 'sent'
          AND NOT EXISTS (SELECT 1 FROM queue_call_reached r WHERE r.queue_id = OLD.id)
        BEGIN
          SELECT RAISE(IGNORE);
        END;
      `);
    },
  },
  {
    version: 71,
    name: "named-offer-versions",
    up: (db) => {
      // One row per body a named offer has had: an edit is the next version.
      db.exec(`
        CREATE TABLE IF NOT EXISTS named_offer_versions (
          offer_id   TEXT NOT NULL,
          version    INTEGER NOT NULL,
          body_json  TEXT NOT NULL,
          body_hash  TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (offer_id, version)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_named_offer_versions_body
          ON named_offer_versions(offer_id, body_hash);
      `);
    },
  },
  {
    version: 72,
    name: "call-followups",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS call_followups (
          call_id          INTEGER PRIMARY KEY,
          draft_json       TEXT NOT NULL,
          offer_key        TEXT,
          context_key      TEXT NOT NULL,
          revision         INTEGER NOT NULL DEFAULT 1,
          created_at       TEXT NOT NULL,
          send_started_at  TEXT,
          sent_at          TEXT,
          unconfirmed_at   TEXT,
          no_thread        INTEGER NOT NULL DEFAULT 0,
          send_keyed       INTEGER,
          FOREIGN KEY(call_id) REFERENCES calls(id)
        );
      `);
    },
  },
  {
    version: 73,
    name: "deal-outcome-offer",
    up: (db) => {
      // The named offer version a deal outcome is recorded under. Rows written before stay null.
      addColumnIfMissing(db, "deal_outcomes", "named_offer_id", "TEXT");
      addColumnIfMissing(db, "deal_outcomes", "named_offer_version", "INTEGER");
    },
  },
  {
    version: 74,
    name: "country-columns",
    up: (db) => {
      addColumnIfMissing(db, "target_queue", "country", "TEXT");
      addColumnIfMissing(db, "target_queue", "country_source", "TEXT");
      addColumnIfMissing(db, "prospects", "country", "TEXT");
      addColumnIfMissing(db, "prospects", "country_source", "TEXT");
      backfillCountries(db);
    },
  },
];

function recordObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function countryFromDossierObject(obj: Record<string, unknown>): ResolvedCountry {
  let geo = resolveCountryFromPayload(obj);
  const company = recordObj(obj["company"]);
  const companyAddr =
    recordObj(obj["company_address"]) ??
    recordObj(obj["companyAddress"]) ??
    recordObj(obj["businessAddress"]);
  const direct = resolveCountryFromRecord({
    profileLocation: obj["location"],
    companyCountry:
      company?.["country"] ?? companyAddr?.["address_country"] ?? companyAddr?.["country"],
    companyLocation: company?.["location"],
  });
  geo = mergeCountry(geo, direct);
  for (const key of ["person", "profile", "enrichment", "result"]) {
    const nested = recordObj(obj[key]);
    if (nested) geo = mergeCountry(geo, countryFromDossierObject(nested));
  }
  return geo;
}

function countryFromDossierJson(raw: string): ResolvedCountry {
  try {
    const parsed: unknown = JSON.parse(raw);
    const obj = recordObj(parsed);
    return obj ? countryFromDossierObject(obj) : { country: null, source: null };
  } catch {
    return { country: null, source: null };
  }
}

function backfillCountries(db: Database): void {
  const queueRows = db
    .query(
      "SELECT id, prospect_id, payload_json FROM target_queue WHERE country IS NULL AND payload_json IS NOT NULL",
    )
    .all() as Array<{ id: number; prospect_id: number | null; payload_json: string }>;
  const updateQueue = db.prepare(
    "UPDATE target_queue SET country = ?, country_source = ? WHERE id = ?",
  );
  const byProspectId = new Map<number, ResolvedCountry>();
  const byEmail = new Map<string, ResolvedCountry>();

  const recordProspectGeo = (pid: number, geo: ResolvedCountry) => {
    if (!geo.country) return;
    byProspectId.set(pid, mergeCountry(byProspectId.get(pid) ?? null, geo));
  };
  const recordEmailGeo = (email: string, geo: ResolvedCountry) => {
    if (!geo.country) return;
    byEmail.set(email, mergeCountry(byEmail.get(email) ?? null, geo));
  };

  for (const row of queueRows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    const geo = resolveCountryFromPayload(payload);
    if (!geo.country) continue;
    updateQueue.run(geo.country, geo.source, row.id);
    if (row.prospect_id != null) recordProspectGeo(row.prospect_id, geo);
    const rec = recordObj(payload);
    if (rec) {
      for (const key of ["email", "founderEmail"]) {
        const val = rec[key];
        if (typeof val === "string" && val.trim()) {
          recordEmailGeo(val.trim().toLowerCase(), geo);
        }
      }
    }
  }

  const populatedQueue = db
    .query(
      "SELECT prospect_id, country, country_source FROM target_queue WHERE prospect_id IS NOT NULL AND country IS NOT NULL",
    )
    .all() as Array<{ prospect_id: number; country: string; country_source: string | null }>;
  for (const row of populatedQueue) {
    const code = parseCountryEntry(row.country);
    if (!code) continue;
    recordProspectGeo(row.prospect_id, {
      country: code,
      source: row.country_source === "company" ? "company" : "profile",
    });
  }

  const prospects = db
    .query("SELECT id, email, dossier_json FROM prospects WHERE country IS NULL")
    .all() as Array<{ id: number; email: string | null; dossier_json: string | null }>;
  const updateProspect = db.prepare(
    "UPDATE prospects SET country = ?, country_source = ? WHERE id = ?",
  );
  for (const p of prospects) {
    let geo: ResolvedCountry = { country: null, source: null };
    if (p.dossier_json) geo = mergeCountry(geo, countryFromDossierJson(p.dossier_json));
    const fromLinked = byProspectId.get(p.id);
    if (fromLinked) geo = mergeCountry(geo, fromLinked);
    if (p.email?.trim()) {
      const fromMail = byEmail.get(p.email.trim().toLowerCase());
      if (fromMail) geo = mergeCountry(geo, fromMail);
    }
    if (geo.country) {
      updateProspect.run(geo.country, geo.source, p.id);
    }
  }
}

const MOVE_NOTE = "LIKE '%moved to % #%'";

/** An older build approving its failed move's reservation again, with no reviewed revision. */
const MOVE_RESTORE = `NEW.status = 'approved' AND OLD.status = 'rejected'
        AND NEW.approval_write IS OLD.approval_write
        AND COALESCE(OLD.notes ${MOVE_NOTE}, 0) AND NEW.notes IS NOT OLD.notes`;

/** Completes that restore: approved again only where `covered` holds, else pending. */
function installMoveRestore(db: Database, covered: string, when = MOVE_RESTORE): void {
  installLegacyRewrite(db, {
    name: "queue_move_restore",
    of: "status",
    when,
    kept: ["revision", "status", "approved_revision", "approval_write", "reviewed_at"],
    set: `status = CASE WHEN ${covered} THEN 'approved' ELSE 'pending' END,
          approved_revision = CASE WHEN ${covered} THEN OLD.revision END,
          approval_write = OLD.approval_write + 1,
          revision = CASE WHEN ${covered} THEN OLD.revision
            ELSE MAX((SELECT seq FROM queue_revision WHERE id = 1),
              (SELECT MAX(revision) FROM target_queue)) + 1 END,
          reviewed_at = CASE WHEN ${covered} THEN NEW.reviewed_at END`,
  });
}

/** Keeps a row that a move matching `moves` holds out of an older build's restore. */
function installMoveHold(db: Database, moves: string): void {
  const held = `EXISTS (SELECT 1 FROM queue_moves m WHERE m.queue_id = OLD.id AND ${moves})`;
  installMoveRestore(
    db,
    "OLD.approved_revision IS OLD.revision",
    `(${MOVE_RESTORE}) AND NOT ${held}`,
  );
  // A stale move restore must leave an imported or unresolved row outside freshly reviewed batches.
  const preserve = [
    "status",
    "notes",
    "decision",
    "reviewed_at",
    "decided_at",
    "decided_by",
    "decided_by_member",
    "decision_reason",
    "send_started_at",
    "approval_write",
    "revision",
  ];
  installLegacyRewrite(db, {
    name: "queue_move_held",
    of: "status",
    when: `OLD.status = 'rejected' AND NEW.status IN ('approved','pending') AND NEW.approval_write IS OLD.approval_write
          AND COALESCE(OLD.notes ${MOVE_NOTE}, 0) AND NEW.notes IS NOT OLD.notes AND ${held}`,
    kept: [...preserve, "approved_revision"],
    set: [
      ...preserve.map((column) => `${column} = OLD.${column}`),
      "approved_revision = NULL",
    ].join(", "),
  });
}

/** Whether the ledger's recorded runtime counts a statement's changes without its triggers' writes. */
const directCount = (is: "=" | "!="): string =>
  `COALESCE((SELECT direct_count FROM queue_revision WHERE id = 1), 0) ${is} 0`;

/**
 * A write an older build makes without this build's columns, finished by a
 * trigger so that build still reads the one change it takes as stored. Bun
 * through 1.4.3 adds a trigger's writes to a statement's change count and later
 * releases leave them out, so each shape reports one change on one of them:
 * the first makes the whole write and skips the statement's own, the
 * `_direct` one lets the statement's write land and amends it.
 */
function installLegacyRewrite(
  db: Database,
  rewrite: { name: string; of: string; when: string; kept: string[]; set: string },
): void {
  const kept = new Set(["id", ...rewrite.kept]);
  const copied = (db.query("PRAGMA table_info(target_queue)").all() as Array<{ name: string }>)
    .filter((c) => !kept.has(c.name))
    .map((c) => `"${c.name}" = NEW."${c.name}"`)
    .join(", ");
  db.exec(`
    DROP TRIGGER IF EXISTS ${rewrite.name};
    CREATE TRIGGER ${rewrite.name} BEFORE UPDATE OF ${rewrite.of} ON target_queue
    WHEN (${rewrite.when}) AND ${directCount("=")}
    BEGIN
      UPDATE target_queue SET ${copied}, ${rewrite.set} WHERE id = OLD.id;
      SELECT RAISE(IGNORE);
    END;
    DROP TRIGGER IF EXISTS ${rewrite.name}_direct;
    CREATE TRIGGER ${rewrite.name}_direct AFTER UPDATE OF ${rewrite.of} ON target_queue
    WHEN (${rewrite.when}) AND ${directCount("!=")}
    BEGIN
      UPDATE target_queue SET ${rewrite.set} WHERE id = OLD.id;
    END;
  `);
}

let triggerWritesCounted: boolean | undefined;

/** Whether this runtime's change count for a statement includes rows its triggers wrote. */
export function countsTriggerWrites(): boolean {
  if (triggerWritesCounted === undefined) {
    const probe = new Database(":memory:");
    try {
      probe.exec(`
        CREATE TABLE written (n INTEGER);
        CREATE TABLE echoed (n INTEGER);
        INSERT INTO written VALUES (0);
        CREATE TRIGGER echo AFTER UPDATE ON written BEGIN INSERT INTO echoed VALUES (NEW.n); END;
      `);
      triggerWritesCounted = probe.query("UPDATE written SET n = 1").run().changes > 1;
    } finally {
      probe.close();
    }
  }
  return triggerWritesCounted;
}

const setDirectCount = (db: Database, counted: boolean): void => {
  db.prepare("UPDATE queue_revision SET direct_count = ? WHERE id = 1").run(counted ? 0 : 1);
};

/** Whether the ledger's legacy writes are counted with their triggers' writes; null before migration 46. */
function recordedCount(db: Database): boolean | null {
  const columns = db.query("PRAGMA table_info(queue_revision)").all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === "direct_count")) return null;
  const row = db.query("SELECT direct_count FROM queue_revision WHERE id = 1").get() as {
    direct_count: number;
  } | null;
  return row ? row.direct_count === 0 : null;
}

const counting = (counted: boolean): string =>
  counted
    ? "with the writes its triggers make (Bun through 1.4.3)"
    : "without the writes its triggers make (Bun 1.4.4 and later)";

/** A ledger whose recorded change counting is not this runtime's. */
export class LedgerBunReleaseError extends Error {
  override name = "LedgerBunReleaseError";
}

/**
 * Refuse a ledger whose legacy-write shape was chosen for a runtime that
 * counts changes differently. An older build sharing the ledger cannot see
 * this check, so the shape never follows whichever process opened last.
 */
export function assertLegacyWriteCount(db: Database, counted = countsTriggerWrites()): void {
  const recorded = recordedCount(db);
  if (recorded === null || recorded === counted) return;
  throw new LedgerBunReleaseError(
    `This ledger is set up for a Bun release that counts a statement's changes ${counting(recorded)}; ` +
      `Bun ${Bun.version} counts them ${counting(counted)}, so an older oneshot-gtm build sharing the ledger would misreport its edits. Nothing was changed. ` +
      "Run every oneshot-gtm build that uses this workspace on one Bun release. To move the workspace to this release, stop every process using it " +
      "(the dashboard, CLI runs and any older build), then run `oneshot-gtm adopt-bun-release --all-stopped`.",
  );
}

/**
 * Refuse to migrate an existing ledger that records no change counting yet.
 * An older build may have it open on a Bun release that counts the other way,
 * so only an adoption made with every process stopped may record one. A file
 * with no tables yet has no such writer.
 */
export function refuseUnrecordedLedger(db: Database, current: number): void {
  if (current >= COUNT_RECORDED) return;
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) return;
  throw new LedgerBunReleaseError(
    "This ledger was last migrated by a oneshot-gtm build that does not record which Bun release its writers run on, " +
      `and an older build still using it on a Bun release that counts changes other than Bun ${Bun.version} would misreport its edits after this build upgraded it. Nothing was changed. ` +
      "Stop every process using this workspace (the dashboard, CLI runs and any older build), then run `oneshot-gtm adopt-bun-release --all-stopped` " +
      "on the Bun release every build of this workspace will use.",
  );
}

/**
 * Record this runtime's change counting in a ledger. Only for a ledger no
 * other process has open: an older build already running keeps counting the
 * way its release does.
 */
export function recordLegacyWriteCount(
  db: Database,
  counted = countsTriggerWrites(),
): { from: boolean; to: boolean } | null {
  return db
    .transaction(() => {
      const from = recordedCount(db);
      if (from === null) return null;
      if (from !== counted) setDirectCount(db, counted);
      return { from, to: counted };
    })
    .immediate();
}

/**
 * Migration 13: carry the #750 ICP proposals into the unified store so the
 * founder's pending and decided rows survive the move. Idempotent by id.
 * The text normalization matches `normalizeIcpText` (icp-proposal-store.ts),
 * which is the baseline/dedupe identity the `icp` kind keeps using.
 */
const normalizeLearnedTextForMigration = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function copyIcpProposals(db: Database): void {
  const normalize = normalizeLearnedTextForMigration;
  const rows = db
    .query<
      {
        id: string;
        current_icp: string;
        proposed_icp: string;
        evidence_summary: string;
        created_at: string;
        status: string;
        decided_at: string | null;
      },
      []
    >("SELECT * FROM icp_proposals ORDER BY created_at, rowid")
    .all();
  const insert = db.query(
    `INSERT OR IGNORE INTO learning_proposals(
       id, kind, scope_json, scope_key, current_json, proposed_json, evidence_json,
       evidence_summary, baseline_key, dedupe_key, status, legacy, source_version, created_at, decided_at, applied_at)
     VALUES (?, 'icp', '{}', '', ?, ?, '{"refs":[]}', ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
  );
  for (const r of rows) {
    insert.run(
      r.id,
      JSON.stringify(r.current_icp),
      JSON.stringify(r.proposed_icp),
      r.evidence_summary,
      normalize(r.current_icp),
      normalize(r.proposed_icp),
      r.status,
      r.created_at,
      r.decided_at,
      r.status === "approved" ? r.decided_at : null,
    );
  }
}

type MigrationJson = Record<string, unknown>;

function parseJsonObjectForMigration(text: string | null): MigrationJson | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as MigrationJson)
      : null;
  } catch {
    return null;
  }
}

/** `isProspectOffer` (plays/_prospect-offer.ts), inlined to keep this module import-free. */
function isOfferForMigration(value: unknown): value is MigrationJson {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const o = value as { offer?: unknown; steps?: unknown };
  return typeof o.offer === "string" && o.offer.trim().length > 0 && typeof o.steps === "string";
}

function addressForMigration(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

/**
 * Migration 16: link every cadence to its queue row and give it the offer
 * its follow-ups were restating, read once the way they read it then.
 *
 * - The row: the newest SENT row of the cadence's play linked to its
 *   prospect, else the newest whose `$.email` or `$.founderEmail` is the
 *   prospect's address (a row linked to someone else is not theirs). A
 *   matched row with no prospect link gets this one.
 * - The offer: the intro's step-0 `offer` text when it has one (origin
 *   `intro`), as the whole offer and its candidates when the row's offer is
 *   the same text (the `angleTextKey` comparison), else as `{offer, steps}`;
 *   else the row's own offer and candidates (origin `derived`); else none.
 *
 * Idempotent: only a NULL `queue_id`, `offer_json` or row `prospect_id` is
 * filled, so a second run changes nothing.
 */
function copyCadenceOffers(db: Database): void {
  const cadences = db
    .query<
      {
        prospect_id: number;
        play_name: string;
        queue_id: number | null;
        offer_json: string | null;
        email: string | null;
      },
      []
    >(
      `SELECT c.prospect_id, c.play_name, c.queue_id, c.offer_json, p.email
         FROM cadence_state c JOIN prospects p ON p.id = c.prospect_id
        WHERE c.queue_id IS NULL OR c.offer_json IS NULL`,
    )
    .all();
  if (cadences.length === 0) return;

  // Every sent row of the plays involved, newest first, indexed once.
  const plays = [...new Set(cadences.map((c) => c.play_name))];
  const sentRows = db
    .query<
      { id: number; play_name: string; prospect_id: number | null; payload_json: string },
      string[]
    >(
      `SELECT id, play_name, prospect_id, payload_json FROM target_queue
        WHERE status = 'sent' AND play_name IN (${plays.map(() => "?").join(", ")})
        ORDER BY sent_at DESC, id DESC`,
    )
    .all(...plays);
  const rowsById = new Map<
    number,
    { payload: MigrationJson | null; playName: string; prospectId: number | null }
  >();
  const byProspect = new Map<string, number>();
  const byAddress = new Map<string, Array<{ id: number; prospectId: number | null }>>();
  for (const row of sentRows) {
    const payload = parseJsonObjectForMigration(row.payload_json);
    rowsById.set(row.id, { payload, playName: row.play_name, prospectId: row.prospect_id });
    if (row.prospect_id != null) {
      const key = `${row.play_name}|${row.prospect_id}`;
      if (!byProspect.has(key)) byProspect.set(key, row.id);
    }
    const addresses = new Set(
      [
        addressForMigration(payload?.["email"]),
        addressForMigration(payload?.["founderEmail"]),
      ].filter((a): a is string => a != null),
    );
    for (const address of addresses) {
      const key = `${row.play_name}|${address}`;
      const list = byAddress.get(key) ?? [];
      list.push({ id: row.id, prospectId: row.prospect_id });
      byAddress.set(key, list);
    }
  }

  const step0 = db.query<{ metadata_json: string | null }, [number, string]>(
    `SELECT metadata_json FROM sequence_events
      WHERE prospect_id = ? AND play_name = ? AND step_index = 0
        AND status IN ('sent','delivered','replied','skipped')
      ORDER BY id ASC LIMIT 1`,
  );
  const linkCadence = db.query(
    `UPDATE cadence_state SET queue_id = ?
      WHERE prospect_id = ? AND play_name = ? AND queue_id IS NULL`,
  );
  const linkRow = db.query(
    "UPDATE target_queue SET prospect_id = ? WHERE id = ? AND prospect_id IS NULL",
  );
  const writeOffer = db.query(
    `UPDATE cadence_state SET offer_json = ?
      WHERE prospect_id = ? AND play_name = ? AND offer_json IS NULL`,
  );
  // The same normalization as `angleTextKey` (ledger-drafts.ts).
  const textKey = normalizeLearnedTextForMigration;

  for (const c of cadences) {
    const meta = parseJsonObjectForMigration(
      step0.get(c.prospect_id, c.play_name)?.metadata_json ?? null,
    );
    let queueId = c.queue_id;
    if (queueId == null) {
      // The row the intro recorded it went out from wins over the newest one.
      const recorded =
        typeof meta?.["queueId"] === "number" && Number.isInteger(meta["queueId"])
          ? rowsById.get(meta["queueId"])
          : undefined;
      queueId =
        recorded &&
        recorded.playName === c.play_name &&
        (recorded.prospectId == null || recorded.prospectId === c.prospect_id)
          ? (meta!["queueId"] as number)
          : (byProspect.get(`${c.play_name}|${c.prospect_id}`) ?? null);
      const address = addressForMigration(c.email);
      if (queueId == null && address) {
        const match = byAddress
          .get(`${c.play_name}|${address}`)
          ?.find((r) => r.prospectId == null || r.prospectId === c.prospect_id);
        queueId = match?.id ?? null;
      }
      if (queueId != null) {
        linkCadence.run(queueId, c.prospect_id, c.play_name);
        linkRow.run(c.prospect_id, queueId);
      }
    }
    if (c.offer_json != null) continue;

    const payload = queueId != null ? (rowsById.get(queueId)?.payload ?? null) : null;
    const rowOffer = isOfferForMigration(payload?.["offer"]) ? payload["offer"] : null;
    const rowCandidates = Array.isArray(payload?.["offerCandidates"])
      ? (payload["offerCandidates"] as unknown[]).filter(isOfferForMigration)
      : [];
    const introText =
      typeof meta?.["offer"] === "string" && meta["offer"].trim() ? meta["offer"] : null;
    let stored: { offer: unknown; candidates: unknown[]; origin: "intro" | "derived" } | null =
      null;
    if (introText) {
      const same = rowOffer != null && textKey(String(rowOffer["offer"])) === textKey(introText);
      const steps =
        typeof meta?.["offerSteps"] === "string" && meta["offerSteps"].trim()
          ? meta["offerSteps"]
          : "";
      stored = same
        ? { offer: rowOffer, candidates: rowCandidates, origin: "intro" }
        : { offer: { offer: introText, steps }, candidates: [], origin: "intro" };
    } else if (rowOffer) {
      stored = { offer: rowOffer, candidates: rowCandidates, origin: "derived" };
    }
    if (stored) writeOffer.run(JSON.stringify(stored), c.prospect_id, c.play_name);
  }
}

/** Legacy attempt status → outbound_sends status (see migration 11). */
const ATTEMPT_STATUS: Record<string, string> = {
  sending: "uncertain",
  uncertain: "uncertain",
  sent: "confirmed",
  failed: "failed",
};

/**
 * Migration 11. Idempotent: the columns and index are added only when
 * missing, and the copy upserts by key, so a second run leaves the same rows.
 * A copied row overwrites the outcome-only mirror row #765 wrote for the same
 * key (it had no body), keeping that row's receipt.
 */
export function migrateRepliesOntoOutboundSends(db: Database): void {
  const has = new Set(
    (db.query("PRAGMA table_info(outbound_sends)").all() as { name: string }[]).map((c) => c.name),
  );
  const columns: [string, string][] = [
    ["kind", "TEXT NOT NULL DEFAULT 'initial'"],
    ["inbound_id", "TEXT"],
    ["thread_key", "TEXT"],
    ["in_reply_to", "TEXT"],
    ["references_json", "TEXT"],
    ["date_header", "TEXT"],
  ];
  for (const [name, type] of columns) {
    if (!has.has(name)) db.exec(`ALTER TABLE outbound_sends ADD COLUMN ${name} ${type}`);
  }
  const tableExists = (name: string) =>
    db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) != null;
  // Rebuilt below, after the copy has settled any duplicate in-flight rows.
  db.exec("DROP INDEX IF EXISTS outbound_reply_inflight");
  if (tableExists("mailbox_attempts")) {
    // Same rule as currentWorkspaceName() (shared-db.ts), inlined to keep the
    // schema module free of imports: the key the reply path has always used.
    const workspace = process.env["ONESHOT_GTM_WORKSPACE"]?.trim() || "default";
    const inboundMessageId = tableExists("mailbox_messages")
      ? db.query<{ message_id: string | null }, [string]>(
          "SELECT message_id FROM mailbox_messages WHERE id=?",
        )
      : null;
    const upsert = db.query(
      `INSERT INTO outbound_sends
         (key, identity_id, transport, recipient, subject, body, message_id, status,
          sent_evidence, exact_resend, attempts, first_attempt_at, last_attempt_at,
          submitted_at, confirmed_at, error, kind, inbound_id, thread_key, in_reply_to,
          references_json, date_header)
       VALUES (?, ?, 'smtp', ?, ?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?, ?, 'reply', ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         identity_id = excluded.identity_id, transport = excluded.transport,
         recipient = excluded.recipient, subject = excluded.subject, body = excluded.body,
         message_id = excluded.message_id, status = excluded.status,
         sent_evidence = excluded.sent_evidence, exact_resend = excluded.exact_resend,
         attempts = excluded.attempts, first_attempt_at = excluded.first_attempt_at,
         last_attempt_at = excluded.last_attempt_at, submitted_at = excluded.submitted_at,
         confirmed_at = excluded.confirmed_at, error = excluded.error, kind = excluded.kind,
         inbound_id = excluded.inbound_id, thread_key = excluded.thread_key,
         in_reply_to = excluded.in_reply_to, references_json = excluded.references_json,
         date_header = excluded.date_header`,
    );
    const rows = db
      .query("SELECT id, inbound_id, status, data FROM mailbox_attempts ORDER BY rowid")
      .all() as { id: string; inbound_id: string; status: string; data: string }[];
    for (const row of rows) {
      let attempt: {
        error?: string | null;
        message?: {
          identityId?: string;
          to?: string[];
          subject?: string;
          body?: string;
          messageId?: string | null;
          references?: string[];
          threadKey?: string;
          at?: string;
        };
      };
      try {
        attempt = JSON.parse(row.data);
      } catch {
        continue;
      }
      const m = attempt.message;
      if (!m?.identityId || !m.at) continue;
      const status = ATTEMPT_STATUS[row.status] ?? "uncertain";
      const references = m.references ?? [];
      const inReplyTo =
        inboundMessageId?.get(row.inbound_id)?.message_id ?? references.at(-1) ?? null;
      const settledAt = status === "confirmed" ? m.at : null;
      upsert.run(
        `gtm:${workspace}:reply:${row.id}`,
        m.identityId,
        (m.to?.[0] ?? "").trim().toLowerCase(),
        m.subject ?? "",
        m.body ?? "",
        m.messageId ?? null,
        status,
        status === "uncertain" ? 1 : 0,
        m.at,
        m.at,
        settledAt,
        settledAt,
        attempt.error ?? null,
        row.inbound_id,
        m.threadKey ?? null,
        inReplyTo,
        JSON.stringify(references),
        m.at,
      );
    }
  }
  // The old store allowed one in-flight attempt per inbound message, so this
  // only guards an impossible state: keep the newest, settle the rest.
  db.exec(`
    UPDATE outbound_sends SET status = 'not_found',
           error = 'superseded by a later reply attempt to the same message'
     WHERE kind = 'reply' AND status IN ('pending', 'uncertain')
       AND EXISTS (
         SELECT 1 FROM outbound_sends o
          WHERE o.kind = 'reply' AND o.status IN ('pending', 'uncertain')
            AND o.inbound_id = outbound_sends.inbound_id
            AND (o.last_attempt_at > outbound_sends.last_attempt_at
                 OR (o.last_attempt_at = outbound_sends.last_attempt_at AND o.key > outbound_sends.key))
       );
    CREATE UNIQUE INDEX IF NOT EXISTS outbound_reply_inflight ON outbound_sends(inbound_id)
      WHERE kind = 'reply' AND status IN ('pending', 'uncertain');
  `);
}

export const LEDGER_SCHEMA_VERSION = LEDGER_MIGRATIONS[LEDGER_MIGRATIONS.length - 1]!.version;

function userVersion(db: Database): number {
  return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
}

/**
 * Bring a ledger to the latest schema. Up to date (the normal case): one
 * pragma read. Behind: every missing step, then the new user_version, in one
 * BEGIN IMMEDIATE, so a crash leaves the file on its old version rather than
 * half-migrated, and a second process waiting on the lock sees the new
 * version and does nothing. A file from a newer build is left alone.
 * `migrations` is for tests. `check` sees the version under the lock and may
 * throw to leave the file untouched.
 */
export function runLedgerMigrations(
  db: Database,
  migrations: ReadonlyArray<LedgerMigration> = LEDGER_MIGRATIONS,
  check?: (db: Database, current: number) => void,
): void {
  if (userVersion(db) >= migrations[migrations.length - 1]!.version) return;
  immediately(db, () => migrateHeld(db, migrations, check));
}

/** The missing steps and the new user_version, for a caller holding the write lock. */
function migrateHeld(
  db: Database,
  migrations: ReadonlyArray<LedgerMigration>,
  check?: (db: Database, current: number) => void,
): void {
  const latest = migrations[migrations.length - 1]!.version;
  const current = userVersion(db);
  if (current >= latest) return;
  check?.(db, current);
  for (const step of migrations) {
    if (step.version > current) step.up(db);
  }
  // PRAGMA values can't be bound; `latest` is a number from our own list.
  db.exec(`PRAGMA user_version = ${Math.trunc(latest)}`);
}

function immediately<T>(db: Database, body: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = body();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    rollbackQuietly(db);
    throw err;
  }
}

/**
 * Record this runtime's change counting and bring the ledger to the latest
 * schema in one transaction: a failed or interrupted upgrade leaves the
 * recorded release as it was, so the former runtime still opens the ledger.
 * Only for a ledger no other process has open. `from` is null for a ledger
 * that recorded none. `migrations` is for tests.
 */
export function adoptLegacyWriteCount(
  db: Database,
  migrations: ReadonlyArray<LedgerMigration> = LEDGER_MIGRATIONS,
): { from: boolean | null; to: boolean } {
  const counted = countsTriggerWrites();
  return immediately(db, () => {
    const from = recordedCount(db);
    if (from !== null && from !== counted) setDirectCount(db, counted);
    migrateHeld(db, migrations);
    return { from, to: counted };
  });
}

/**
 * Roll back if a transaction is still open, never masking the error that got
 * us here: SQLite ends the transaction itself on some failures (SQLITE_FULL,
 * SQLITE_IOERR, SQLITE_NOMEM), and a bare ROLLBACK would then throw "no
 * transaction is active" in place of the real cause.
 */
function rollbackQuietly(db: Database): void {
  if (!db.inTransaction) return;
  try {
    db.exec("ROLLBACK");
  } catch {
    // The original error is the one worth reporting.
  }
}

export function migrateLedgerSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS cadence_plans (
    prospect_id INTEGER NOT NULL, play_name TEXT NOT NULL, enrollment TEXT NOT NULL, steps TEXT NOT NULL,
    PRIMARY KEY(prospect_id, play_name, enrollment)
  );
  CREATE TABLE IF NOT EXISTS mail_address_metadata (key TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mail_preparations (
    prospect_id INTEGER NOT NULL, play_name TEXT NOT NULL, enrollment TEXT NOT NULL, step_index INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(prospect_id,play_name,enrollment,step_index)
  );
  CREATE TABLE IF NOT EXISTS direct_mail_drafts (
    id TEXT PRIMARY KEY, prospect_id INTEGER NOT NULL, play_name TEXT NOT NULL,
    enrollment TEXT NOT NULL, step_index INTEGER NOT NULL, data TEXT NOT NULL,
    UNIQUE(prospect_id,play_name,enrollment,step_index)
  );
  CREATE TABLE IF NOT EXISTS direct_mail_addresses (key TEXT PRIMARY KEY, address TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS direct_mail_receipts (receipt_id TEXT PRIMARY KEY, local_id INTEGER NOT NULL);`);

  db.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        play_name TEXT NOT NULL,
        call_type TEXT NOT NULL,
        cost_usd REAL,
        signed_receipt TEXT,
        oneshot_request_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_receipts_play ON receipts(play_name);
      CREATE INDEX IF NOT EXISTS idx_receipts_created ON receipts(created_at);
      -- listReceipts / spend rollups filter (play_name, created_at) together and
      -- sort by created_at; the composite serves both without a separate sort scan.
      CREATE INDEX IF NOT EXISTS idx_receipts_play_created ON receipts(play_name, created_at);
      -- Backs recordReceipt's dedup-by-job-id lookup. Partial (non-null only):
      -- many receipts have no request_id and must NOT collapse together.
      CREATE INDEX IF NOT EXISTS idx_receipts_request ON receipts(oneshot_request_id)
        WHERE oneshot_request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS prospects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        email TEXT,
        phone TEXT,
        company TEXT,
        linkedin_url TEXT,
        dossier_json TEXT,
        source TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_prospects_email ON prospects(email) WHERE email IS NOT NULL;

      CREATE TABLE IF NOT EXISTS sequence_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL,
        play_name TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY(prospect_id) REFERENCES prospects(id)
      );
      -- sequence_events is read by listColdProspects (MAX(created_at) per
      -- prospect), per-play send counts, and cadence scans — all by
      -- prospect_id and/or created_at. Without this it's a full table scan.
      CREATE INDEX IF NOT EXISTS idx_sequence_events_prospect_created ON sequence_events(prospect_id, created_at);
      -- listSequenceEventsForProspectPlay (per-row in /api/cadences toView)
      -- and listSequenceEventsForCadences (bulk variant) both filter on
      -- (prospect_id, play_name) and ORDER BY step_index — composite index
      -- serves both the seek and the sort, no temp B-tree.
      CREATE INDEX IF NOT EXISTS idx_sequence_events_prospect_play ON sequence_events(prospect_id, play_name, step_index);

      CREATE TABLE IF NOT EXISTS interviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        person TEXT NOT NULL,
        transcript_path TEXT,
        jtbd TEXT,
        pain_quotes_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS cadence_state (
        prospect_id INTEGER NOT NULL,
        play_name TEXT NOT NULL,
        current_step INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        enrolled_at TEXT NOT NULL DEFAULT (datetime('now')),
        next_due_at TEXT,
        last_polled_at TEXT,
        PRIMARY KEY (prospect_id, play_name)
      );
      CREATE INDEX IF NOT EXISTS idx_cadence_status ON cadence_state(status);
      CREATE INDEX IF NOT EXISTS idx_cadence_next_due ON cadence_state(next_due_at);

      CREATE TABLE IF NOT EXISTS deal_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL,
        play_name TEXT,
        outcome TEXT NOT NULL,
        amount_usd REAL,
        notes TEXT,
        recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY(prospect_id) REFERENCES prospects(id)
      );
      CREATE INDEX IF NOT EXISTS idx_outcomes_prospect ON deal_outcomes(prospect_id);
      CREATE INDEX IF NOT EXISTS idx_outcomes_outcome ON deal_outcomes(outcome);
      CREATE INDEX IF NOT EXISTS idx_outcomes_play ON deal_outcomes(play_name);

      CREATE TABLE IF NOT EXISTS target_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        play_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        found_at TEXT NOT NULL DEFAULT (datetime('now')),
        reviewed_at TEXT,
        sent_at TEXT,
        notes TEXT,
        prospect_id INTEGER,
        last_draft_json TEXT,
        last_drafted_at TEXT,
        FOREIGN KEY(prospect_id) REFERENCES prospects(id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_dedupe ON target_queue(play_name, dedupe_key);
      CREATE INDEX IF NOT EXISTS idx_queue_status ON target_queue(status);
      CREATE INDEX IF NOT EXISTS idx_queue_play ON target_queue(play_name);
      -- The /queue page filters by (status, play) together; the composite
      -- serves that pair without falling back to a single-column scan.
      CREATE INDEX IF NOT EXISTS idx_queue_status_play ON target_queue(status, play_name);
      CREATE INDEX IF NOT EXISTS idx_queue_status_found ON target_queue(status, found_at DESC);
      CREATE INDEX IF NOT EXISTS idx_queue_prospect ON target_queue(prospect_id);

      CREATE TABLE IF NOT EXISTS triggers (
        name TEXT PRIMARY KEY,
        last_polled_at TEXT,
        last_run_summary TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT,
        running_started_at TEXT
      );

      CREATE TABLE IF NOT EXISTS enrichment_cache (
        email TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS product_research_cache (
        cache_key TEXT PRIMARY KEY,
        dossier_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      -- v17 (2026-08): persistent LinkedIn-lookup cache. findLinkedInUrl used a
      -- per-process Map, so every scheduler restart re-paid ~$0.01/webSearch for
      -- the same misses. Keyed by the normalized (fullName, disambiguators)
      -- query. A NULL url with status 'miss' = searched and genuinely not found;
      -- transient failures are NEVER cached (see the isTransientToolError guard
      -- at the call site) or an outage would suppress lookups for weeks.
      CREATE TABLE IF NOT EXISTS linkedin_lookup_cache (
        query_key  TEXT PRIMARY KEY,
        url        TEXT,
        status     TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        play_name TEXT NOT NULL,
        dry_run INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','done','interrupted','cancelled')),
        started_at TEXT NOT NULL,
        completed_at TEXT,
        target_count INTEGER NOT NULL,
        drafted_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        targets_json TEXT NOT NULL,
        dedupe_keys_json TEXT NOT NULL DEFAULT '[]',
        events_json TEXT NOT NULL DEFAULT '[]',
        prospect_emails_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

      -- Legacy: never advanced past 6. PRAGMA user_version is the schema
      -- version (see LEDGER_MIGRATIONS); this table stays for old readers.
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY
      );
      INSERT OR IGNORE INTO schema_version(version) VALUES(6);
    `);

  // Lightweight migrations for installs that pre-date a column.
  addColumnIfMissing(db, "prospects", "phone", "TEXT");
  // v17: source profile URL (GitHub / X / Luma) as a re-enrichment key:
  // `linkedin_url` is polymorphic and can't serve that role.
  addColumnIfMissing(db, "prospects", "source_profile_url", "TEXT");
  // v18: job title at contact time (person-level ICP gate, _qualify.ts).
  // NULL on rows contacted before the gate existed.
  addColumnIfMissing(db, "prospects", "title", "TEXT");
  // v18: person-level ICP verdict ('pass' | 'reject', NULL = unjudged) +
  // reason. The cadence step runner refuses follow-ups to 'reject' rows:
  // the gate must be code-level, not prompt-level.
  addColumnIfMissing(db, "prospects", "icp_verdict", "TEXT");
  addColumnIfMissing(db, "prospects", "icp_verdict_reason", "TEXT");
  // v5: trigger run-state, so a restart doesn't strand fire-and-forget runs.
  // See sweepStaleRunningTriggers + fireTriggerNow.
  addColumnIfMissing(db, "triggers", "running_started_at", "TEXT");
  // v6: persisted per-row drafts (the /run SSE stream is ephemeral).
  addColumnIfMissing(db, "target_queue", "last_draft_json", "TEXT");
  addColumnIfMissing(db, "target_queue", "last_drafted_at", "TEXT");
  // v7: lease column: dequeueApproved flips it in a transaction so
  // concurrent drains claim disjoint slices; 15-min lease self-heals a
  // crashed drain.
  addColumnIfMissing(db, "target_queue", "drain_claimed_at", "TEXT");
  // v8: per-cadence next-step draft preview; cleared on cadence advance.
  addColumnIfMissing(db, "cadence_state", "next_step_draft_json", "TEXT");
  addColumnIfMissing(db, "cadence_state", "next_step_drafted_at", "TEXT");
  // v9: send-in-flight marker so a fire-and-forget cadence send survives a
  // restart. CAS-claimed (claimCadenceSendingMarker); cleared on success and
  // failure; sweepStaleCadenceSends treats cold-boot markers as stranded.
  addColumnIfMissing(db, "cadence_state", "sending_started_at", "TEXT");
  // Stops are distinct from natural completion and carry a durable reason:
  // breakup-revive reads it (a not-a-fit or do-not-contact stop is never
  // revived), /cadences labels and counts it.
  addColumnIfMissing(db, "cadence_state", "stop_reason", "TEXT");
  addColumnIfMissing(db, "cadence_state", "stop_note", "TEXT");
  addColumnIfMissing(db, "cadence_state", "stopped_at", "TEXT");
  // v10: mirror of v9 for the queue Send-draft path (claimQueueSendingMarker
  // + sweepStaleQueueSends; cleared by setQueueStatus on terminal states).
  addColumnIfMissing(db, "target_queue", "send_started_at", "TEXT");
  // v11: sender rotation. sender_identity feeds the per-identity daily
  // counter + warm-up date; sender_assignments pins each prospect to their
  // first-touch identity so follow-ups never switch From address mid-thread.
  // Keyed by email, NOT prospect_id: some sends predate the prospect row.
  addColumnIfMissing(db, "receipts", "sender_identity", "TEXT");
  // v12: negative enrichment caching. NULL/"ok" = success, "failed" = skip
  // retries within the failure window instead of re-paying ~70s timeouts.
  addColumnIfMissing(db, "enrichment_cache", "status", "TEXT");
  db.exec(`
      CREATE TABLE IF NOT EXISTS sender_assignments (
        email TEXT PRIMARY KEY,
        identity_id TEXT NOT NULL,
        assigned_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_receipts_calltype_sender
        ON receipts(call_type, sender_identity, created_at);
    `);
  // v13: inbox reply persistence. thread_key = Gmail thread_id (else email
  // id). inbox_drafts = single mutable draft per thread (cleared on send);
  // inbox_sent = append-only history of replies actually sent.
  db.exec(`
      CREATE TABLE IF NOT EXISTS inbox_drafts (
        thread_key       TEXT PRIMARY KEY,
        inbound_email_id TEXT NOT NULL,
        to_email         TEXT NOT NULL,
        subject          TEXT,
        identity_id      TEXT,
        body             TEXT NOT NULL,
        updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS inbox_sent (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key  TEXT NOT NULL,
        to_email    TEXT NOT NULL,
        subject     TEXT,
        body        TEXT NOT NULL,
        identity_id TEXT,
        request_id  TEXT,
        sent_at     TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_sent_thread
        ON inbox_sent(thread_key, sent_at);
    `);
  // v14: last cadence send FAILURE, so /cadences can distinguish "blocked
  // upstream" from "waiting on the founder". Set by recordCadenceSendError;
  // cleared on any forward progress.
  addColumnIfMissing(db, "cadence_state", "last_send_error", "TEXT");
  addColumnIfMissing(db, "cadence_state", "last_send_error_at", "TEXT");
  // v15: candidates whose contact-resolution failed on a TRANSIENT platform
  // error. Time-windowed finders (luma, show-hn) can't re-discover an expired
  // source, so the scheduler retry pass drains this; the (play_name,
  // dedupe_key) PK doubles as the de-dup key against re-scan.
  db.exec(`
      CREATE TABLE IF NOT EXISTS pending_resolution (
        play_name       TEXT NOT NULL,
        dedupe_key      TEXT NOT NULL,
        source          TEXT NOT NULL,
        raw_json        TEXT NOT NULL,
        first_seen_at   TEXT NOT NULL DEFAULT (datetime('now')),
        last_attempt_at TEXT,
        attempts        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (play_name, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS idx_pending_resolution_seen
        ON pending_resolution(first_seen_at);
    `);
  // v16: receipt annotation. memo + decision_context mirror the audit fields
  // sent to OneShot at call time; value_tag(_at) hold the outcome value set
  // by tagOutcomeValue. sequence_events.receipt_id links a sent step to its
  // send receipt so outcomes know which receipts to tag (resolved upstream
  // via request_id: no platform receipt-id backfill needed).
  addColumnIfMissing(db, "receipts", "memo", "TEXT");
  addColumnIfMissing(db, "receipts", "decision_context", "TEXT");
  addColumnIfMissing(db, "receipts", "value_tag", "TEXT");
  addColumnIfMissing(db, "receipts", "value_tagged_at", "TEXT");
  addColumnIfMissing(db, "sequence_events", "receipt_id", "INTEGER");
  db.exec(`
      -- value-tag filter on the /receipts page; partial (tagged rows only).
      CREATE INDEX IF NOT EXISTS idx_receipts_value_tag
        ON receipts(value_tag, created_at) WHERE value_tag IS NOT NULL;
    `);
  // v17: goal-level value attribution: goal_id mirrors decisionContext.goalId
  // so an outcome tags every receipt in the cadence at once.
  addColumnIfMissing(db, "receipts", "goal_id", "TEXT");
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_receipts_goal
        ON receipts(goal_id) WHERE goal_id IS NOT NULL;
    `);
  // v18: delivery failures parsed from DSNs. PK (message_id, recipient):
  // the provider's message id makes the every-tick re-sweep idempotent, and
  // recipient keeps multi-recipient reports from collapsing into one row.
  db.exec(`
      CREATE TABLE IF NOT EXISTS bounces (
        message_id  TEXT NOT NULL,
        recipient   TEXT NOT NULL,
        identity_id TEXT,
        kind        TEXT NOT NULL,
        status_code TEXT,
        diagnostic  TEXT,
        prospect_id INTEGER,
        bounced_at  TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (message_id, recipient)
      );
      -- doctor's per-identity rate over a trailing window.
      CREATE INDEX IF NOT EXISTS idx_bounces_identity ON bounces(identity_id, bounced_at);
      -- suppressionFor, on the send pre-flight path — must be an index seek.
      CREATE INDEX IF NOT EXISTS idx_bounces_recipient ON bounces(recipient, kind);
    `);
  // v19: inbox-placement canary results: one row per manual A→B test.
  // Append-only so the reputation trend stays visible.
  db.exec(`
      CREATE TABLE IF NOT EXISTS canary_results (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        from_identity TEXT NOT NULL,
        to_identity   TEXT NOT NULL,
        placement     TEXT NOT NULL,
        labels_json   TEXT,
        spf           TEXT NOT NULL,
        dkim          TEXT NOT NULL,
        dmarc         TEXT NOT NULL,
        subject       TEXT,
        source_play   TEXT,
        same_domain   INTEGER NOT NULL DEFAULT 0,
        latency_ms    INTEGER,
        created_at    TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_canary_created ON canary_results(created_at DESC);
    `);
  // v20: reply-poll watermark: persisted high-water mark makes the inbox
  // poll "everything since last success"; a failed tick leaves the mark in
  // place so the next good poll re-covers the gap.
  db.exec(`
      CREATE TABLE IF NOT EXISTS poll_state (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  // Local, per-prospect inbox organization; independent of drafts and provider mailboxes.
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_archives (
    prospect_id INTEGER PRIMARY KEY,
    archived_at TEXT NOT NULL
  )`);
  // v21: inbound replies persisted at detection (body included). The ledger,
  // not the mailbox, is the store; a reply must never depend on a live fetch
  // window. PK is the provider email id so the poll's overlap re-sweeps and
  // the /inbox route's opportunistic captures are idempotent (mirrors
  // bounces). Only prospect-matched mail is stored.
  db.exec(`
      CREATE TABLE IF NOT EXISTS inbox_replies (
        id                 TEXT PRIMARY KEY,
        thread_key         TEXT NOT NULL,
        prospect_id        INTEGER NOT NULL,
        play_name          TEXT,
        from_email         TEXT NOT NULL,
        subject            TEXT,
        body               TEXT NOT NULL,
        received_at        TEXT NOT NULL,
        source_identity_id TEXT,
        thread_id          TEXT,
        message_id         TEXT,
        created_at         TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_replies_prospect
        ON inbox_replies(prospect_id, received_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_replies_thread
        ON inbox_replies(thread_key, received_at);

      CREATE TABLE IF NOT EXISTS channel_events (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        source            TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        prospect_id       INTEGER NOT NULL,
        channel           TEXT NOT NULL,
        event_type        TEXT NOT NULL,
        occurred_at       TEXT NOT NULL,
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(source, external_event_id),
        FOREIGN KEY(prospect_id) REFERENCES prospects(id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_events_prospect_time
        ON channel_events(prospect_id, occurred_at);
    `);
  // v23: reply classification ('human' | 'auto' | 'auto_permanent' |
  // 'unsubscribe', see reply-classify.ts). NULL = row predates the
  // classifier and reads as 'human' everywhere (coalesce). Must run after
  // the CREATE TABLE above: ALTER on a fresh install needs the table.
  addColumnIfMissing(db, "inbox_replies", "kind", "TEXT");
  // contactSuppressionFor, on the send pre-flight path: must be an index seek.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_inbox_replies_from_kind ON inbox_replies(from_email, kind)`,
  );
  // v22: tweets the x-reposters finder already paid to harvest. Both X data
  // providers bill per resource RETURNED, and the finder's freshness window
  // (48h) is wider than its daily cadence, without this ledger every fresh
  // tweet would be re-bought on two consecutive runs.
  db.exec(`
      CREATE TABLE IF NOT EXISTS x_harvested_tweets (
        tweet_id     TEXT PRIMARY KEY,
        harvested_at TEXT NOT NULL
      );
    `);
  // v24: 'cancelled'. The terminal state a run lands in when the SSE client
  // disconnects or POST /api/run/:runId/cancel fires, plus the reason that
  // got it there. The CREATE TABLE above already allows it on a fresh
  // install; older installs carry the narrower CHECK and need the rebuild.
  widenRunsStatusCheck(db);
  addColumnIfMissing(db, "runs", "cancel_reason", "TEXT");
  addColumnIfMissing(db, "runs", "dedupe_keys_json", "TEXT");
  db.exec(`UPDATE runs SET dedupe_keys_json = '[]' WHERE dedupe_keys_json IS NULL`);
  // v25: shadow-mode prospect priority (issue #410). Serialized
  // ProspectPriority computed at enqueue time from payload evidence; NULL on
  // manual/legacy rows, auto-rejections, and everything pre-v25. Read-only
  // metadata: nothing orders, gates, or drains by it in Phase 1.
  addColumnIfMissing(db, "target_queue", "priority_json", "TEXT");
  // v26: decision provenance (issue #410 Phase 3). `status` is a lossy
  // record of the decision HISTORY: expiry overwrites approvals (a reply
  // used to destroy the approval label on its own breakup-revive row),
  // re-open nulls reviewed_at, and bulk approves share one timestamp.
  // These columns record the decision itself and are never touched by
  // expiry or re-open.
  addColumnIfMissing(db, "target_queue", "decision", "TEXT"); // 'approve'|'reject'|'auto_reject'
  addColumnIfMissing(db, "target_queue", "decided_at", "TEXT");
  addColumnIfMissing(db, "target_queue", "decided_by", "TEXT"); // 'human'|'human_bulk'|'machine'
  // The text of an off-email message, when the channel gives us one. Without
  // it a recorded LinkedIn reply could stop a cadence but never feed the reply
  // composer, which needs a body to draft against.
  addColumnIfMissing(db, "channel_events", "body", "TEXT");
  backfillDecisionProvenance(db);
  // v27: signed webhook replay keys. Keeping these in the ledger makes replay
  // protection survive server restarts; expired rows are pruned when a new
  // valid delivery is consumed.
  db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_replays (
        replay_key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_replays_expiry
        ON webhook_replays(expires_at);
    `);
  // v28 (issue #481): install-wide daily USD spend ceiling: reservations
  // held for the duration of an automated call (finder trigger run,
  // automatic drain) so two concurrent automated paths across processes
  // can't both slip under the ceiling before either one's spend has
  // posted to `receipts`. `created_at` uses the same SQLite UTC format
  // (and the same local-midnight boundary, via `todayStartSqliteUtc`) as
  // `receipts.created_at`, so the spend ceiling and the per-identity send
  // caps agree about when a new day starts. A row is deleted (not
  // soft-released) once the caller finishes; a crashed process's orphaned
  // reservation is swept by age (`SPEND_RESERVATION_STALE_MS`) so it can't
  // haunt the rest of the day.
  db.exec(`
      CREATE TABLE IF NOT EXISTS spend_reservations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        amount_usd REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_spend_reservations_created ON spend_reservations(created_at);
    `);
  // v29: reply INTENT (issue #480): sentiment classification, distinct from
  // `kind` (deliverability triage, v23). Populated best-effort by
  // pollInboxReplies right after a reply classifies as `kind: 'human'`, via
  // the existing intel/triage.ts taxonomy (TriageCategory). NULL = not yet
  // triaged (a triage-call failure never blocks recording the reply itself).
  addColumnIfMissing(db, "inbox_replies", "intent", "TEXT");
  addColumnIfMissing(db, "inbox_replies", "intent_reason", "TEXT");
  // v30: founder steer + draft status (issue #480). `steer` is a short
  // standing instruction for the NEXT redraft of this thread ("docs listing
  // only, no exclusivity"), set from /inbox and read by draftInboxReply.
  // `status` is recomputed on every save from the draft body's own lint
  // state ('needs_decision' when the commits-terms flag survives, else
  // NULL). Never hand-set, so it can never drift from the text it
  // describes.
  addColumnIfMissing(db, "inbox_drafts", "steer", "TEXT");
  addColumnIfMissing(db, "inbox_drafts", "status", "TEXT");
  // v31: occurrence timestamp for a reply, separate from created_at.
  // markLatestStepReplied flips the ORIGINAL sent row's status in place, so
  // created_at stays pinned to the send time: eventsByPlay's sinceIso/
  // untilIso window (used by the Slack daily-summary aggregate) was
  // silently dropping any reply landing after the SENT step's created_at
  // window instead of the reply's own occurrence day. replied_at is stamped
  // at the moment of the flip and is what date-windowed rollups must filter
  // on for replies. (Bounces get the equivalent fix in v33: created_at
  // alone turned out NOT to be occurrence time for them either: see that
  // migration's comment.)
  addColumnIfMissing(db, "sequence_events", "replied_at", "TEXT");
  // v32: per-prospect angle (issue #355): LLM synthesis of dossier + live
  // public work + reply history, distinct from `dossier_json` (raw research
  // input) and from `yourEdge` (founder config stamped identically on every
  // target). `angle_synthesized_at` NULL = never synthesized; set alongside
  // `angle_json` by `setProspectAngle`, cleared together when passed null.
  addColumnIfMissing(db, "prospects", "angle_json", "TEXT");
  addColumnIfMissing(db, "prospects", "angle_synthesized_at", "TEXT");
  // v33: issue #71 round-2 review finding. A bounced sequence_events row IS
  // freshly inserted per occurrence (unlike the replied flip-in-place), so
  // created_at looked like occurrence time, but it's actually POLL/detection
  // time: pollInboxBounces only sees a DSN once the mailbox is next polled,
  // and a poll resuming after downtime (or a delayed bounce) can misattribute
  // the bounce to the wrong UTC calendar day in the Slack daily summary.
  // bounced_at carries the provider's own bounce timestamp (already captured
  // as `bouncedAt` from the message's internalDate: see gmail.ts) so
  // eventsByPlay can window bounces the same way it windows replies, via
  // COALESCE(bounced_at, created_at).
  addColumnIfMissing(db, "sequence_events", "bounced_at", "TEXT");
  // v34 (issue #577): past calendar meetings needing an outcome. Composite
  // PK because a Google Calendar event id is only unique WITHIN one
  // calendar. `singleEvents=true` derives a recurring instance's id from its
  // ORIGINAL start, so it survives a reschedule: recurring_event_id is kept
  // so a moved instance is never forked into a ghost row. `ical_uid` is
  // indexed (not unique) because the same meeting on two calendars produces
  // two distinct (calendar_id, event_id) rows sharing one iCalUID.
  //
  // Every write here MUST be an idempotent `ON CONFLICT DO UPDATE`, never
  // `INSERT OR REPLACE` (a cancellation stub carries almost no fields and
  // would wipe summary/prospect_id/outcome) and never `INSERT OR IGNORE`
  // (unlike an immutable inbox_replies row, an event mutates in place:
  // reschedules and cancellations are updates to the SAME row, not new
  // ones). See `upsertMeeting` in ledger.ts for the COALESCE(excluded.col,
  // meetings.col) pattern this requires.
  db.exec(`
      CREATE TABLE IF NOT EXISTS meetings (
        calendar_id                TEXT NOT NULL,
        event_id                   TEXT NOT NULL,
        ical_uid                   TEXT,
        recurring_event_id         TEXT,
        status                     TEXT NOT NULL DEFAULT 'confirmed',
        summary                    TEXT,
        all_day                    INTEGER NOT NULL DEFAULT 0,
        starts_at                  TEXT,
        ends_at                    TEXT,
        event_timezone             TEXT,
        organizer_email            TEXT,
        -- The founder's own (self:true) attendee responseStatus. Distinct
        -- from match_status (which is about PROSPECT identification, not
        -- the founder's RSVP) — a declined event is excluded from the
        -- pending-outcome nudge but the row is kept, never dropped.
        self_response              TEXT,
        external_attendee_count    INTEGER NOT NULL DEFAULT 0,
        -- Capped ~20 entries; sourced from attendees ∪ {organizer, creator}
        -- minus the founder's own addresses. Never the raw attendees[]
        -- payload — description/dial-in PINs must never land here either.
        external_attendees_json    TEXT,
        attendees_omitted          INTEGER NOT NULL DEFAULT 0,
        prospect_id                INTEGER,
        suggested_prospect_id      INTEGER,
        -- 'exact' | 'suggested' | 'ambiguous' | 'dismissed' | NULL (no
        -- candidate at all — a self-block or an unmatched event).
        match_status               TEXT,
        -- 'name_domain' | 'domain' | 'name' | 'description' | NULL for an
        -- 'exact' match (email-identity, no fuzzy method to name).
        match_method               TEXT,
        match_confidence           REAL,
        -- 'held' | 'no_show' | 'cancelled' | 'rescheduled', founder-set only.
        outcome                    TEXT,
        outcome_note               TEXT,
        outcome_recorded_at        TEXT,
        -- Cleared (not the outcome) when a reschedule changes starts_at —
        -- a stale nudge must withdraw, but a recorded outcome must survive.
        outcome_prompted_at        TEXT,
        -- The API's own 'updated' timestamp on this event — the
        -- idempotency guard: if this hasn't advanced since last_seen_at,
        -- the poll should touch only last_seen_at and skip re-deriving
        -- everything else.
        event_updated_at           TEXT,
        first_seen_at              TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at               TEXT NOT NULL DEFAULT (datetime('now')),
        -- Sorted, joined external emails. The fingerprint is what makes a
        -- founder's dismiss STICK: re-matching only runs when this value
        -- changes between polls, so a dismissed suggestion is never
        -- silently re-proposed on an unchanged attendee list.
        attendees_fingerprint      TEXT,
        PRIMARY KEY (calendar_id, event_id)
      );
      -- The pending-outcome nudge query's exact WHERE clause, as a partial
      -- index: only rows that could ever match it are indexed.
      CREATE INDEX IF NOT EXISTS idx_meetings_pending_outcome
        ON meetings(ends_at)
        WHERE outcome IS NULL AND status = 'confirmed' AND all_day = 0
          AND prospect_id IS NOT NULL;
      -- The founder-facing review list (unmatched/suggested/ambiguous rows).
      CREATE INDEX IF NOT EXISTS idx_meetings_match_status
        ON meetings(match_status, starts_at);
      -- Per-prospect meeting timeline.
      CREATE INDEX IF NOT EXISTS idx_meetings_prospect
        ON meetings(prospect_id, starts_at);
      -- Duplicate detection: the same meeting on two calendars has two ids
      -- and one iCalUID. Partial (most rows carry one) — indexing NULLs
      -- would cost space for a column that's never queried on for them.
      CREATE INDEX IF NOT EXISTS idx_meetings_ical_uid
        ON meetings(ical_uid) WHERE ical_uid IS NOT NULL;
    `);

  // v33: draft versions. Every draft put in front of the founder, intro or
  // follow-up, with what became of it (see ledger-drafts.ts). Before this,
  // `target_queue.last_draft_json` and `cadence_state.next_step_draft_json`
  // were overwritten in place, so a regenerate erased the draft it replaced
  // and no row said which angle a send was built on once the edge changed.
  db.exec(`
      CREATE TABLE IF NOT EXISTS draft_versions (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        play_name      TEXT NOT NULL,
        -- lower-cased trimmed email, else the queue row's dedupe_key /
        -- 'prospect:<id>' — one value per person so DISTINCT counts people.
        prospect_key   TEXT NOT NULL,
        -- 0 = intro, n = follow-up step n (cadence current_step + 1).
        step_index     INTEGER NOT NULL,
        queue_id       INTEGER,
        prospect_id    INTEGER,
        subject        TEXT NOT NULL,
        body           TEXT NOT NULL,
        flags_json     TEXT,
        -- angleTextKey(angle_text); NULL when the draft carried no angle.
        angle_key      TEXT,
        angle_text     TEXT,
        angle_origin   TEXT,           -- 'configured' | 'generated'
        outcome        TEXT NOT NULL,  -- 'open' | 'discarded' | 'sent' | 'auto_sent'
        discard_reason TEXT,           -- 'regenerate' | 'rotate' | 'redraft' | 'abandoned'
        created_at     TEXT NOT NULL DEFAULT (datetime('now')),
        closed_at      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_draft_versions_queue
        ON draft_versions(queue_id, outcome);
      CREATE INDEX IF NOT EXISTS idx_draft_versions_cadence
        ON draft_versions(prospect_id, play_name, step_index, outcome);
      CREATE INDEX IF NOT EXISTS idx_draft_versions_play
        ON draft_versions(play_name, angle_key);
    `);

  // v34: which founder voice card (a short hash of it) a draft was written
  // with, NULL when none was set, so approve/reject outcomes split by card
  // even if the card changes mid-review.
  addColumnIfMissing(db, "draft_versions", "voice_key", "TEXT");
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_draft_versions_voice
        ON draft_versions(play_name, voice_key);
    `);
}

/**
 * One-time (guard-idempotent, boot-run) inference of decision provenance
 * for pre-v26 rows, reproducing the status-based `isHumanDecision`
 * predicate exactly so every existing metric is unchanged by the migration.
 * Pending/expired rows stay NULL: labels machinery already destroyed are
 * not fabricated. Safe under concurrent boots: the `decision IS NULL`
 * guard makes the loser's UPDATE a no-op.
 */
export function backfillDecisionProvenance(db: Database): void {
  // Approvals. A human cannot hand-approve 20 rows in one millisecond, so
  // >=20 rows sharing (play_name, reviewed_at) is an approveAllPending
  // batch (the gauge measured a single 108-row millisecond) → human_bulk.
  db.exec(`
      UPDATE target_queue SET
        decision = 'approve',
        decided_at = reviewed_at,
        decided_by = CASE WHEN (
          SELECT COUNT(*) FROM target_queue t2
          WHERE t2.play_name = target_queue.play_name
            AND t2.reviewed_at = target_queue.reviewed_at
            AND t2.status IN ('approved','sent')
        ) >= 20 THEN 'human_bulk' ELSE 'human' END
      WHERE decision IS NULL
        AND status IN ('approved','sent')
        AND reviewed_at IS NOT NULL
    `);
  // Human rejections (COALESCE: NULL notes is a human rejection, the
  // three-valued-logic trap documented in labels.ts).
  db.exec(`
      UPDATE target_queue SET
        decision = 'reject', decided_at = reviewed_at, decided_by = 'human'
      WHERE decision IS NULL
        AND status = 'rejected'
        AND reviewed_at IS NOT NULL
        AND COALESCE(notes, '') NOT LIKE 'auto:%'
    `);
  // Machine rejections (ICP/role gates, import classifiers).
  db.exec(`
      UPDATE target_queue SET
        decision = 'auto_reject',
        -- decided_at is ISO (JS-written); found_at is SQLite-form.
        decided_at = COALESCE(reviewed_at, strftime('%Y-%m-%dT%H:%M:%fZ', found_at)),
        decided_by = 'machine'
      WHERE decision IS NULL
        AND status = 'rejected'
        AND COALESCE(notes, '') LIKE 'auto:%'
    `);
  // Earlier versions of the backfill above copied found_at verbatim, leaving
  // SQLite-form values in an otherwise-ISO column. Once converted, no row
  // matches, so re-running this on every boot is a no-op.
  db.exec(`
      UPDATE target_queue
      SET decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', decided_at)
      WHERE decided_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
    `);
}

/**
 * SQLite cannot ALTER a CHECK constraint, so admitting 'cancelled' into
 * `runs.status` means rebuilding the table. The sqlite_master probe makes
 * this a no-op on fresh installs and on every boot after the first. Only the
 * original columns are copied: `cancel_reason` is added by the ALTER that
 * follows, so this stays correct whichever order an install arrives in.
 * DROP TABLE takes the indexes with it, hence the recreate.
 */
function widenRunsStatusCheck(db: Database): void {
  // The schema probe must happen while holding the write lock, so concurrent
  // processes that see the old schema won't both migrate it and destroy each
  // other's cancel_reason data. Under runLedgerMigrations the caller already
  // holds it; a direct migrateLedgerSchema call takes it here.
  const own = !db.inTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'`)
      .get() as { sql: string | null } | null;
    if (!row?.sql || row.sql.includes("'cancelled'")) {
      if (own) db.exec("ROLLBACK");
      return;
    }
    db.exec(`
        CREATE TABLE runs_widened (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          play_name TEXT NOT NULL,
          dry_run INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('running','done','interrupted','cancelled')),
          started_at TEXT NOT NULL,
          completed_at TEXT,
          target_count INTEGER NOT NULL,
          drafted_count INTEGER NOT NULL DEFAULT 0,
          sent_count INTEGER NOT NULL DEFAULT 0,
          error_count INTEGER NOT NULL DEFAULT 0,
          targets_json TEXT NOT NULL,
          events_json TEXT NOT NULL DEFAULT '[]',
          prospect_emails_json TEXT NOT NULL DEFAULT '[]'
        );
        INSERT INTO runs_widened
          (id, play_name, dry_run, status, started_at, completed_at, target_count,
           drafted_count, sent_count, error_count, targets_json, events_json,
           prospect_emails_json)
          SELECT id, play_name, dry_run, status, started_at, completed_at, target_count,
                 drafted_count, sent_count, error_count, targets_json, events_json,
                 prospect_emails_json
          FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_widened RENAME TO runs;
        CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
      `);
    if (own) db.exec("COMMIT");
  } catch (err) {
    if (own) rollbackQuietly(db);
    throw err;
  }
}

export function addColumnIfMissing(
  db: Database,
  table: string,
  column: string,
  type: string,
): void {
  // Defense-in-depth: SQLite has no parameter binding for table/column/type
  // names, so we must validate. Whitelist to bare ASCII identifiers only.
  const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!ident.test(table) || !ident.test(column)) {
    throw new Error(`unsafe identifier in addColumnIfMissing: ${table}.${column}`);
  }
  if (!/^[A-Z][A-Z0-9_ ]*$/.test(type)) {
    throw new Error(`unsafe column type in addColumnIfMissing: ${type}`);
  }
  const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (err) {
    // Two connections can both see the column as missing (check-then-alter
    // is unlocked); the loser's ALTER must not abort Ledger construction.
    // Same tolerance as SharedDb.migrate.
    if (!/duplicate column/i.test((err as Error).message ?? "")) throw err;
  }
}
