import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  backfillDecisionProvenance,
  callReplyIntent,
  canonicalPath,
  Ledger,
  workspaceNameForHome,
} from "@oneshot-gtm/core";
import { buildDemoDataset, type DemoDataset } from "./dataset.ts";

/** Written into every demo home. `demo reset` refuses to delete a dir without it. */
export const DEMO_MARKER = ".demo-home";

export const DEFAULT_DEMO_HOME = join(homedir(), ".oneshot-gtm-demo");

/** The real install. Seeding into it would overwrite a working config and ledger. */
function realHome(): string {
  return join(homedir(), ".oneshot-gtm");
}

/**
 * Resolve a path with symlinks followed, not just lexically: `resolve()`
 * alone would let a symlinked `--home` (or a symlinked parent) slip past the
 * guards below and write into the real install. Nonexistent paths canonicalize
 * via the nearest existing ancestor plus the remainder. This is core's
 * `canonicalPath`, re-exported under the name the demo guards and `demo.ts`
 * use.
 */
export const canonicalize = canonicalPath;

export class DemoSeedError extends Error {}

/**
 * Every table a seed touches, cleared before it writes. Includes the caches and
 * retry queues the demo never populates: leftovers there would let a stale
 * enrichment or a pending candidate from an earlier run surface on screen.
 */
const SEEDED_TABLES = [
  // Keyed by queue and prospect ids a re-seed reuses: left behind, an old draft
  // or call brief would be captured under a new seeded person. `calls` is not
  // here: writeLedger clears only the seed's own calls, and capture publishes
  // only the calls calls.ts seeds.
  "draft_versions",
  "call_briefs",
  "call_offers_shown",
  "queue_call_reached",
  "learning_proposals",
  "learning_guidance",
  "learning_state",
  "receipts",
  "prospects",
  "sequence_events",
  "interviews",
  "cadence_state",
  "deal_outcomes",
  "target_queue",
  "triggers",
  "enrichment_cache",
  "linkedin_lookup_cache",
  "runs",
  "sender_assignments",
  "inbox_drafts",
  "inbox_sent",
  "pending_resolution",
  "bounces",
  "canary_results",
] as const;

export interface SeedResult {
  home: string;
  anchor: Date;
  counts: Record<string, number>;
}

/**
 * Build a complete, self-contained demo install at `home`. Deliberately avoids
 * `saveConfig()`/`getLedger()`: CONFIG_DIR is captured at module load and
 * points at the founder's REAL home, which the demo must never touch; all
 * writes go through explicit paths.
 */
export function seedDemoHome(opts: { home?: string; anchor?: Date; force?: boolean }): SeedResult {
  // Canonical (symlink-followed) on BOTH sides of every comparison, and used
  // for all writes below, so the guard and the writes refer to the same target.
  const home = canonicalize(opts.home ?? DEFAULT_DEMO_HOME);
  const anchor = opts.anchor ?? new Date();

  if (home === canonicalize(realHome())) {
    throw new DemoSeedError(
      `refusing to seed into your real install (${home}). Pass --home with a different directory.`,
    );
  }
  // Named workspaces are real installs too.
  const owner = workspaceNameForHome(home);
  if (owner) {
    throw new DemoSeedError(
      `refusing to seed into workspace '${owner}' (${home}). Pass --home with a different directory.`,
    );
  }
  if (process.env["ONESHOT_GTM_HOME"] && home === canonicalize(process.env["ONESHOT_GTM_HOME"])) {
    throw new DemoSeedError(
      `refusing to seed into the active ONESHOT_GTM_HOME (${home}). Pass --home with a different directory.`,
    );
  }

  const alreadySeeded = existsSync(join(home, DEMO_MARKER));
  if (existsSync(home) && readdirSync(home).length > 0 && !alreadySeeded && !opts.force) {
    throw new DemoSeedError(
      `${home} is not empty and has no ${DEMO_MARKER} marker. Re-run with --force to overwrite it.`,
    );
  }

  const data = buildDemoDataset(anchor);

  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, "demo"), { recursive: true });

  const dbPath = join(home, "ledger.sqlite");

  writeFileSync(join(home, "config.json"), `${JSON.stringify(data.config, null, 2)}\n`);

  const env = Object.entries(data.secrets)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  writeFileSync(
    join(home, ".env"),
    `# Demo install — these are placeholders and cannot authenticate.\n${env}\n`,
  );
  chmodSync(join(home, ".env"), 0o600);

  for (const [name, value] of Object.entries(data.fixtures)) {
    writeFileSync(join(home, "demo", name), `${JSON.stringify(value, null, 2)}\n`);
  }

  writeFileSync(
    join(home, DEMO_MARKER),
    `seeded by oneshot-gtm demo seed\nanchor=${anchor.toISOString()}\n`,
  );

  const counts = writeLedger(dbPath, data);

  return { home, anchor, counts };
}

/**
 * Open the ledger once through `Ledger` so `migrate()` builds the real schema,
 * then write rows with raw SQL: required because `datetime('now')` column
 * DEFAULTs can't be backdated through any public method. A re-seed truncates
 * tables rather than deleting the file, so a dashboard's open handle survives
 * and a mid-session re-seed only needs a browser refresh.
 */
function writeLedger(dbPath: string, data: DemoDataset): Record<string, number> {
  const migrator = new Ledger(dbPath);
  migrator.close();

  const db = new Database(dbPath);
  const counts: Record<string, number> = {};

  try {
    db.exec("BEGIN");

    for (const table of SEEDED_TABLES) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    // Reset AUTOINCREMENT counters so a re-seed reproduces the same row ids:
    // receipt #5 has to stay receipt #5 across takes.
    db.prepare(
      `DELETE FROM sqlite_sequence WHERE name IN (${SEEDED_TABLES.map(() => "?").join(", ")})`,
    ).run(...SEEDED_TABLES);
    // Only the seed's own calls go. Any other row stays: a bridged call's
    // provider work, and a logged call's retry key, are found only through it.
    // The calls sequence is left alone so a new row never reuses a kept id.
    db.prepare("DELETE FROM calls WHERE client_key LIKE 'demo-seed:%'").run();
    // A kept call no longer names a queue row: the seed reuses those ids.
    db.prepare("UPDATE calls SET first_touch_queue_id = NULL, first_touch_choice = NULL").run();

    // `title` is its own column and not only a dossier field: the cadence and
    // queue views read `prospects.title`, so omitting it here rendered every
    // seeded row as "Role unknown" while the dossier held the real one.
    const insertProspect = db.prepare(
      `INSERT INTO prospects (id, name, email, company, title, linkedin_url, dossier_json, source, source_profile_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of data.prospects) {
      insertProspect.run(
        p.id,
        p.name,
        p.email,
        p.company,
        p.title,
        p.linkedinUrl,
        p.dossierJson,
        p.source,
        p.sourceProfileUrl,
        p.createdAt,
      );
    }
    counts["prospects"] = data.prospects.length;

    // The Calls page's people (demo/calls.ts): a number on the prospect row,
    // where phoneForCall reads it first, a saved brief and any logged call.
    const setPhone = db.prepare("UPDATE prospects SET phone = ? WHERE id = ?");
    for (const p of data.calls.phones) setPhone.run(p.phone, p.prospectId);
    const insertBrief = db.prepare(
      "INSERT INTO call_briefs (prospect_id, play_name, brief_json, brief_at) VALUES (?, ?, ?, ?)",
    );
    for (const b of data.calls.briefs)
      insertBrief.run(b.prospectId, b.playName, b.briefJson, b.briefAt);
    counts["call_briefs"] = data.calls.briefs.length;
    const insertCall = db.prepare(
      `INSERT INTO calls (prospect_id, play_name, started_at, duration_sec, outcome, reply_intent,
                          note, phone, provider, transcript_status, created_at, client_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'tel', 'none', ?, ?)`,
    );
    for (const c of data.calls.logged)
      insertCall.run(
        c.prospectId,
        c.playName,
        c.startedAt,
        c.durationSec,
        c.outcome,
        callReplyIntent(c.outcome),
        c.note,
        c.phone,
        c.startedAt,
        `demo-seed:${c.prospectId}`,
      );
    counts["calls"] = data.calls.logged.length;

    const insertReceipt = db.prepare(
      `INSERT INTO receipts (id, play_name, call_type, cost_usd, signed_receipt, oneshot_request_id, sender_identity, memo, decision_context, value_tag, value_tagged_at, goal_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of data.receipts) {
      insertReceipt.run(
        r.id,
        r.playName,
        r.callType,
        r.costUsd,
        JSON.stringify(r.signedReceipt),
        r.oneshotRequestId,
        r.senderIdentity,
        r.memo,
        JSON.stringify(r.decisionContext),
        r.valueTag ? JSON.stringify(r.valueTag) : null,
        r.valueTag ? r.valueTaggedAt : null,
        r.goalId,
        r.createdAt,
      );
    }
    counts["receipts"] = data.receipts.length;

    const insertEvent = db.prepare(
      `INSERT INTO sequence_events (prospect_id, play_name, step_index, channel, status, metadata_json, receipt_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of data.sequenceEvents) {
      insertEvent.run(
        e.prospectId,
        e.playName,
        e.stepIndex,
        e.channel,
        e.status,
        e.metadataJson,
        e.receiptId,
        e.createdAt,
      );
    }
    counts["sequence_events"] = data.sequenceEvents.length;

    const insertCadence = db.prepare(
      `INSERT INTO cadence_state (prospect_id, play_name, current_step, status, enrolled_at, next_due_at, next_step_draft_json, next_step_drafted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of data.cadences) {
      insertCadence.run(
        c.prospectId,
        c.playName,
        c.currentStep,
        c.status,
        c.enrolledAt,
        c.nextDueAt,
        c.nextStepDraftJson,
        c.nextStepDraftedAt,
      );
    }
    counts["cadence_state"] = data.cadences.length;

    const insertOutcome = db.prepare(
      `INSERT INTO deal_outcomes (prospect_id, play_name, outcome, amount_usd, notes, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const o of data.outcomes) {
      insertOutcome.run(o.prospectId, o.playName, o.outcome, o.amountUsd, o.notes, o.recordedAt);
    }
    counts["deal_outcomes"] = data.outcomes.length;

    const insertQueue = db.prepare(
      `INSERT INTO target_queue (play_name, payload_json, dedupe_key, source, status, found_at, reviewed_at, sent_at, notes, prospect_id, last_draft_json, last_drafted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const q of data.queue) {
      insertQueue.run(
        q.playName,
        q.payloadJson,
        q.dedupeKey,
        q.source,
        q.status,
        q.foundAt,
        q.reviewedAt,
        q.sentAt,
        q.notes,
        q.prospectId,
        q.lastDraftJson,
        q.lastDraftedAt,
      );
    }
    counts["target_queue"] = data.queue.length;

    const insertTrigger = db.prepare(
      `INSERT INTO triggers (name, last_polled_at, last_run_summary, enabled, config_json, running_started_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    );
    for (const t of data.triggers) {
      insertTrigger.run(t.name, t.lastPolledAt, t.lastRunSummary, t.enabled, t.configJson);
    }
    counts["triggers"] = data.triggers.length;

    const insertRun = db.prepare(
      `INSERT INTO runs (play_name, dry_run, status, started_at, completed_at, target_count, drafted_count, sent_count, error_count, targets_json, events_json, prospect_emails_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of data.runs) {
      insertRun.run(
        r.playName,
        r.dryRun,
        r.status,
        r.startedAt,
        r.completedAt,
        r.targetCount,
        r.draftedCount,
        r.sentCount,
        r.errorCount,
        r.targetsJson,
        r.eventsJson,
        r.prospectEmailsJson,
      );
    }
    counts["runs"] = data.runs.length;

    const insertBounce = db.prepare(
      `INSERT INTO bounces (message_id, recipient, identity_id, kind, status_code, diagnostic, prospect_id, bounced_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of data.bounces) {
      insertBounce.run(
        b.messageId,
        b.recipient,
        b.identityId,
        b.kind,
        b.statusCode,
        b.diagnostic,
        b.prospectId,
        b.bouncedAt,
        b.createdAt,
      );
    }
    counts["bounces"] = data.bounces.length;

    const insertCanary = db.prepare(
      `INSERT INTO canary_results (from_identity, to_identity, placement, labels_json, spf, dkim, dmarc, subject, source_play, same_domain, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of data.canaries) {
      insertCanary.run(
        c.fromIdentity,
        c.toIdentity,
        c.placement,
        c.labelsJson,
        c.spf,
        c.dkim,
        c.dmarc,
        c.subject,
        c.sourcePlay,
        c.sameDomain,
        c.latencyMs,
        c.createdAt,
      );
    }
    counts["canary_results"] = data.canaries.length;

    const insertAssignment = db.prepare(
      `INSERT INTO sender_assignments (email, identity_id, assigned_at) VALUES (?, ?, ?)`,
    );
    for (const a of data.senderAssignments) {
      insertAssignment.run(a.email, a.identityId, a.assignedAt);
    }
    counts["sender_assignments"] = data.senderAssignments.length;

    const insertDraft = db.prepare(
      `INSERT INTO inbox_drafts (thread_key, inbound_email_id, to_email, subject, identity_id, body, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of data.inboxDrafts) {
      insertDraft.run(
        d.threadKey,
        d.inboundEmailId,
        d.toEmail,
        d.subject,
        d.identityId,
        d.body,
        d.updatedAt,
      );
    }
    counts["inbox_drafts"] = data.inboxDrafts.length;

    const insertSent = db.prepare(
      `INSERT INTO inbox_sent (thread_key, to_email, subject, body, identity_id, request_id, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const s of data.inboxSent) {
      insertSent.run(
        s.threadKey,
        s.toEmail,
        s.subject,
        s.body,
        s.identityId,
        s.requestId,
        s.sentAt,
      );
    }
    counts["inbox_sent"] = data.inboxSent.length;

    const insertInterview = db.prepare(
      `INSERT INTO interviews (person, transcript_path, jtbd, pain_quotes_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const iv of data.interviews) {
      insertInterview.run(iv.person, iv.transcriptPath, iv.jtbd, iv.painQuotesJson, iv.createdAt);
    }
    counts["interviews"] = data.interviews.length;

    // Learning proposals and approved guidance (#813): the /queue card reads
    // these; the demo refuses every decision on them.
    const insertProposal = db.prepare(
      `INSERT INTO learning_proposals(id, kind, scope_json, scope_key, current_json, proposed_json, evidence_json,
         evidence_summary, baseline_key, dedupe_key, status, legacy, created_at, decided_at, applied_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of data.learning.proposals) {
      const scopeKey =
        p.kind === "prospect_angle"
          ? `prospect:${String(p.scope["prospectId"])}`
          : p.kind === "campaign_angle"
            ? `play:${String(p.scope["playName"])}`
            : p.kind === "preference"
              ? `pref:${String(p.scope["channel"] ?? "any")}:${String(p.scope["stage"] ?? "any")}`
              : "";
      insertProposal.run(
        p.id,
        p.kind,
        JSON.stringify(p.scope),
        scopeKey,
        p.current === null || p.current === undefined ? null : JSON.stringify(p.current),
        JSON.stringify(p.proposed),
        JSON.stringify(p.evidence),
        p.evidenceSummary,
        p.baselineKey,
        p.dedupeKey,
        p.status,
        p.legacy ? 1 : 0,
        p.createdAt,
        p.decidedAt,
        p.status === "approved" ? p.decidedAt : null,
      );
    }
    counts["learning_proposals"] = data.learning.proposals.length;
    const insertGuidance = db.prepare(
      `INSERT INTO learning_guidance(id, instruction, source, channel, stage, proposal_id, evidence_json, status, approved_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '{"refs":[]}', 'enabled', ?, ?)`,
    );
    for (const g of data.learning.guidance)
      insertGuidance.run(
        g.id,
        g.instruction,
        g.source,
        g.channel,
        g.stage,
        g.proposalId,
        g.approvedAt,
        g.approvedAt,
      );
    db.prepare("INSERT OR REPLACE INTO learning_state(id, guidance_version) VALUES (1, ?)").run(
      data.learning.guidance.length,
    );
    counts["learning_guidance"] = data.learning.guidance.length;

    // The dataset's decided queue rows carry status + reviewed_at but not the
    // decision columns; derive them the way the ledger does for legacy rows.
    // (Migrations run once per file, so a later open no longer fills them.)
    backfillDecisionProvenance(db);

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.close();
  }

  return counts;
}

/** Remove a seeded demo home. Refuses anything without the marker file. */
export function resetDemoHome(home: string): void {
  const dir = canonicalize(home);
  if (!existsSync(dir)) return;
  if (!existsSync(join(dir, DEMO_MARKER))) {
    throw new DemoSeedError(
      `${dir} has no ${DEMO_MARKER} marker — refusing to delete a directory this command didn't create.`,
    );
  }
  rmSync(dir, { recursive: true, force: true });
}
