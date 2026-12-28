import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { linkedinWriterOf } from "./config.ts";
import type {
  LearningChannel,
  LearningEvidence,
  LearningGuidanceStatus,
  LearningGuidanceView,
  LearningKind,
  LearningProposalStatus,
  LearningProposalView,
  LearningScope,
  LearningStage,
} from "@oneshot-gtm/shared-types";

/**
 * Unified learning proposals (issue #813). One ledger-resident store for
 * every learned change the founder must approve — writing preferences,
 * prospect angles, campaign angle sets and the ICP one-liner — plus the
 * guidance rows that approved preferences become, and the lease/cooldown
 * state of the background jobs that generate proposals.
 *
 * Active values keep living where they always did (config.icpOneLiner, a
 * trigger's `yourEdge`, `prospects.angle_json`, `learning_guidance`): a
 * proposal only holds the before (`current`, for rollback) and the after
 * (`proposed`), and a `baseline_key` fingerprint of the before so an
 * approval against a value that has since moved is refused. Tables are
 * created by `ledger-schema.ts` migration v13.
 */

interface ProposalRow {
  id: string;
  kind: LearningKind;
  scope_json: string;
  scope_key: string;
  current_json: string | null;
  proposed_json: string;
  evidence_json: string;
  evidence_summary: string;
  baseline_key: string;
  dedupe_key: string;
  status: LearningProposalStatus;
  legacy: number;
  source_version: number | null;
  created_at: string;
  decided_at: string | null;
  decided_json: string | null;
  applied_at: string | null;
  rolled_back_at: string | null;
}

interface GuidanceRow {
  id: string;
  instruction: string;
  source: LearningGuidanceView["source"];
  channel: LearningChannel | null;
  stage: LearningStage | null;
  proposal_id: string | null;
  evidence_json: string;
  status: LearningGuidanceStatus;
  approved_at: string;
  updated_at: string;
}

export interface LearningJobState {
  kind: string;
  attempted_ms: number;
  token: string | null;
  until_ms: number;
  watermark: number;
  refreshed_at: string | null;
  error: string | null;
}

/** A human-sent draft and the machine drafts the founder rejected for the same slot. */
export interface DraftObservation {
  id: number;
  playName: string;
  prospectKey: string;
  prospectId: number | null;
  stepIndex: number;
  stage: Extract<LearningStage, "first_touch" | "follow_up">;
  channel: string;
  subject: string;
  body: string;
  /** Earlier versions of the same slot discarded with reason `regenerate` (text rejected, angle kept). */
  rejected: Array<{ id: number; subject: string; body: string }>;
  closedAt: string | null;
  /** True for a send past the watermark; false for the older context the window carries along. */
  isNew: boolean;
}

/** Active guidance per workspace, mirroring v1's twelve-preference ceiling. */
export const MAX_ENABLED_GUIDANCE = 12;

/**
 * Why a pending proposal went `stale` without a founder decision, kept in
 * its `decided_json` as `{ reason }`: a newer proposal in its area replaced
 * it, it waited past `learning.expireAfterDays`, the prospect an angle was
 * for has nothing left to draft, or it was a LinkedIn writing preference in
 * a workspace whose LinkedIn copy is templates (nothing would read it). A
 * stale row counts as a dismissal (`wasJustDismissed`,
 * `excludedPreferenceTexts`), so none of these comes back on its own.
 */
export type LearningStaleReason = "superseded" | "expired" | "sequence-ended" | "template";

/**
 * Kinds that keep one pending proposal per area (`learningScopeKey`): a newer
 * one replaces the one waiting. Campaign angles are asked for by the founder
 * and the ICP has its own once-a-day job, so neither competes this way.
 */
const SUPERSEDING_KINDS: ReadonlySet<LearningKind> = new Set([
  "preference",
  "prospect_angle",
  "offer",
]);

/** The sweep's UPDATE of pending rows to `stale` for one reason; callers add the WHERE terms. */
const staleUpdate = (reason: LearningStaleReason) =>
  `UPDATE learning_proposals SET status='stale', decided_at=?, decided_json='${JSON.stringify({ reason })}'
    WHERE status='pending'`;

/**
 * The learned-guidance areas no LinkedIn draft of this workspace reads,
 * because templates write those steps; style and reply-based alike. Under
 * `model-last` the model writes the last message, which reads follow-up guidance.
 */
export function templatedLinkedInAreas(cfg: { linkedin?: unknown }): ReadonlySet<string> {
  const stages = [
    ...(linkedinWriterOf(cfg, "invite") === "template" ? ["first_touch"] : []),
    ...(linkedinWriterOf(cfg, "last") === "template" ? ["follow_up"] : []),
  ];
  return new Set(stages.flatMap((s) => [`pref:linkedin:${s}`, `pref:linkedin:${s}:replies`]));
}

/** Lower-cased, punctuation collapsed: the identity of a learned text. */
export function normalizeLearnedText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Short stable fingerprint of a value, for baseline and guidance keys. */
export function learningKeyOf(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** The scope a proposal competes within for staleness: one prospect, one play, one ICP. */
export function learningScopeKey(kind: LearningKind, scope: LearningScope): string {
  switch (kind) {
    case "prospect_angle":
      return scope.prospectId != null ? `prospect:${scope.prospectId}` : "";
    case "campaign_angle":
      return scope.playName ? `play:${scope.playName}` : "";
    case "preference":
      // A reply-based preference has its own area beside the style one.
      return `pref:${scope.channel ?? "any"}:${scope.stage ?? "any"}${scope.basis === "replies" ? ":replies" : ""}`;
    case "icp":
      return "";
    case "offer":
      return scope.offerId ? `offer:${scope.offerId}` : "";
  }
}

const parse = <T>(raw: string | null, fallback: T): T => {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

function toProposalView(row: ProposalRow): LearningProposalView {
  return {
    id: row.id,
    kind: row.kind,
    scope: parse<LearningScope>(row.scope_json, {}),
    current: parse<unknown>(row.current_json, null),
    proposed: parse<unknown>(row.proposed_json, null),
    evidence: parse<LearningEvidence>(row.evidence_json, { refs: [] }),
    evidenceSummary: row.evidence_summary,
    baselineKey: row.baseline_key,
    dedupeKey: row.dedupe_key,
    status: row.status,
    legacy: row.legacy === 1,
    sourceVersion: row.source_version,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decided: parse<unknown>(row.decided_json, null),
    appliedAt: row.applied_at,
    rolledBackAt: row.rolled_back_at,
  };
}

function toGuidanceView(row: GuidanceRow): LearningGuidanceView {
  return {
    id: row.id,
    instruction: row.instruction,
    source: row.source,
    channel: row.channel,
    stage: row.stage,
    proposalId: row.proposal_id,
    evidence: parse<LearningEvidence>(row.evidence_json, { refs: [] }),
    status: row.status,
    approvedAt: row.approved_at,
    updatedAt: row.updated_at,
  };
}

export class LearningStore {
  constructor(readonly db: Database) {}

  /** Immutable context for the draft that consumed it; old drafts are never backfilled. */
  captureContext(context: unknown): string {
    const json = JSON.stringify(context);
    const key = createHash("sha256").update(json).digest("hex");
    this.db
      .query("INSERT OR IGNORE INTO learning_contexts VALUES(?,?,?)")
      .run(key, json, new Date().toISOString());
    return key;
  }

  context(key: string): unknown | null {
    const row = this.db
      .query<{ context_json: string }, [string]>(
        "SELECT context_json FROM learning_contexts WHERE key=?",
      )
      .get(key);
    return row ? JSON.parse(row.context_json) : null;
  }

  // ---- proposals --------------------------------------------------------

  /**
   * Record a proposal. Returns null when an identical pending proposal
   * (same kind and dedupe key) already exists: the partial unique index on
   * pending rows makes a retried generation idempotent. For a preference or
   * a prospect angle, a different proposal waiting in the same area is
   * marked `stale` (reason `superseded`) in the same transaction: one
   * pending per area, the newest.
   */
  insert(input: {
    kind: LearningKind;
    scope?: LearningScope;
    current: unknown;
    proposed: unknown;
    evidence: LearningEvidence;
    evidenceSummary: string;
    baselineKey: string;
    dedupeKey: string;
    legacy?: boolean;
    sourceVersion?: number;
    createdAt?: string;
  }): LearningProposalView | null {
    const id = randomUUID();
    const scope = input.scope ?? {};
    if (input.evidence.refs.length) {
      const refs = new Set(input.evidence.refs.map((r) => JSON.stringify(r)));
      const rejected = this.db
        .query<{ evidence_json: string }, [string, string]>(
          "SELECT evidence_json FROM learning_proposals WHERE kind=? AND scope_key=? AND status IN ('dismissed','rolled_back')",
        )
        .all(input.kind, learningScopeKey(input.kind, scope));
      if (
        rejected.some((r) => {
          const previous = new Set(
            parse<LearningEvidence>(r.evidence_json, { refs: [] }).refs.map((ref) =>
              JSON.stringify(ref),
            ),
          );
          return [...refs].every((ref) => previous.has(ref));
        })
      )
        return null;
    }
    if (this.hasPendingDuplicate(input.kind, input.dedupeKey)) return null;
    const scopeKey = learningScopeKey(input.kind, scope);
    const createdAt = input.createdAt ?? new Date().toISOString();
    try {
      const inserted = this.db
        .transaction(() => {
          // Again under the write lock: a concurrent insert of the same
          // proposal is a no-op, never a replacement of the one it raced.
          if (this.hasPendingDuplicate(input.kind, input.dedupeKey)) return false;
          if (SUPERSEDING_KINDS.has(input.kind) && scopeKey)
            this.markStale(input.kind, scopeKey, createdAt, undefined, "superseded");
          this.db
            .query(
              `INSERT INTO learning_proposals(
                 id, kind, scope_json, scope_key, current_json, proposed_json, evidence_json,
                 evidence_summary, baseline_key, dedupe_key, status, legacy, source_version, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`,
            )
            .run(
              id,
              input.kind,
              JSON.stringify(scope),
              scopeKey,
              input.current === undefined ? null : JSON.stringify(input.current),
              JSON.stringify(input.proposed),
              JSON.stringify(input.evidence),
              input.evidenceSummary,
              input.baselineKey,
              input.dedupeKey,
              input.legacy ? 1 : 0,
              input.sourceVersion ?? null,
              createdAt,
            );
          return true;
        })
        .immediate();
      if (!inserted) return null;
    } catch (err) {
      if (/UNIQUE constraint failed/i.test((err as Error).message ?? "")) return null;
      throw err;
    }
    return toProposalView(this.row(id)!);
  }

  private row(id: string): ProposalRow | null {
    return this.db
      .query<ProposalRow, [string]>("SELECT * FROM learning_proposals WHERE id=?")
      .get(id);
  }

  get(id: string): LearningProposalView | null {
    const row = this.row(id);
    return row ? toProposalView(row) : null;
  }

  list(
    filter: {
      kind?: LearningKind;
      status?: LearningProposalStatus | "all";
      prospectId?: number;
      playName?: string;
      limit?: number;
    } = {},
  ): LearningProposalView[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.kind) {
      where.push("kind=?");
      args.push(filter.kind);
    }
    if (filter.status && filter.status !== "all") {
      where.push("status=?");
      args.push(filter.status);
    }
    if (filter.prospectId != null) {
      where.push("json_extract(scope_json,'$.prospectId')=?");
      args.push(filter.prospectId);
    }
    if (filter.playName) {
      where.push("json_extract(scope_json,'$.playName')=?");
      args.push(filter.playName);
    }
    const sql = `SELECT * FROM learning_proposals${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, rowid DESC${filter.limit ? ` LIMIT ${Math.max(1, Math.floor(filter.limit))}` : ""}`;
    return this.db
      .query<ProposalRow, Array<string | number>>(sql)
      .all(...args)
      .map(toProposalView);
  }

  hasPendingDuplicate(kind: LearningKind, dedupeKey: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM learning_proposals WHERE kind=? AND dedupe_key=? AND status='pending'")
      .get(kind, dedupeKey);
  }

  /**
   * True when the most recently decided proposal of this kind (and scope,
   * when given) — of ANY text — was a dismissal of this dedupe key. A
   * dismissal is a decision, not silence: the same text must not recur on
   * the very next tick, but the ban lifts once any later decision lands, so
   * evidence that has moved on can bring the text back. Filtering by text
   * first would make the ban permanent (see v1's `wasJustDismissed`).
   */
  wasJustDismissed(kind: LearningKind, dedupeKey: string, scopeKey?: string): boolean {
    const latest = this.db
      .query<{ dedupe_key: string; status: LearningProposalStatus }, Array<string>>(
        `SELECT dedupe_key, status FROM learning_proposals
          WHERE kind=? AND decided_at IS NOT NULL${scopeKey !== undefined ? " AND scope_key=?" : ""}
          ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
      )
      .get(...(scopeKey !== undefined ? [kind, scopeKey] : [kind]));
    if (!latest || (latest.status !== "dismissed" && latest.status !== "stale")) return false;
    return latest.dedupe_key === dedupeKey;
  }

  /**
   * Flip a PENDING proposal to approved or dismissed. The UPDATE's own
   * `WHERE status='pending'` runs under the write lock, so a racing second
   * decision loses. `decided` is the founder's edited value on an
   * edit-and-approve; it is what the apply step writes, never `proposed`.
   */
  decide(
    id: string,
    status: "approved" | "dismissed",
    now: string,
    decided?: unknown,
  ): { view: LearningProposalView } | { error: string } {
    const existing = this.row(id);
    if (!existing) return { error: `proposal '${id}' not found` };
    const changes = this.db
      .query(
        "UPDATE learning_proposals SET status=?, decided_at=?, decided_json=? WHERE id=? AND status='pending'",
      )
      .run(status, now, decided === undefined ? null : JSON.stringify(decided), id).changes;
    if (changes === 0) return { error: `proposal '${id}' was already ${existing.status}` };
    return { view: toProposalView(this.row(id)!) };
  }

  /** Compensation when applying an approval failed: the decision never took effect. */
  revertToPending(id: string): void {
    this.db
      .query(
        "UPDATE learning_proposals SET status='pending', decided_at=NULL, decided_json=NULL, applied_at=NULL WHERE id=?",
      )
      .run(id);
  }

  markApplied(id: string, now: string): void {
    this.db.query("UPDATE learning_proposals SET applied_at=? WHERE id=?").run(now, id);
  }

  /**
   * After an approval changes the active value of a scope, every other
   * pending proposal in that scope was computed against the baseline just
   * replaced and can no longer be approved as-is. Marking them `stale`
   * (rather than deleting) keeps the record and lets `wasJustDismissed`
   * treat them like a dismissal. `reason` is recorded when the row went
   * stale without an approval (`LearningStaleReason`). Returns the number of
   * rows marked.
   */
  markStale(
    kind: LearningKind,
    scopeKey: string,
    now: string,
    exceptId?: string,
    reason?: LearningStaleReason,
  ): number {
    const decided = reason ? JSON.stringify({ reason }) : null;
    return this.db
      .query(
        `UPDATE learning_proposals SET status='stale', decided_at=?, decided_json=?
          WHERE kind=? AND scope_key=? AND status='pending'${exceptId ? " AND id<>?" : ""}`,
      )
      .run(
        ...(exceptId ? [now, decided, kind, scopeKey, exceptId] : [now, decided, kind, scopeKey]),
      ).changes;
  }

  /**
   * The sweep (`expireLearningProposals` on the scheduler tick): every
   * pending proposal created before `before` goes stale as `expired`; a
   * pending prospect angle whose prospect has no live sequence (active,
   * paused, or replied: a reply's drafts read the angle too) and no
   * pending or approved queue row goes stale as `sequence-ended`; with
   * `templatedAreas` (`templatedLinkedInAreas`), a pending preference in one
   * of them goes stale as `template`. Idempotent: only pending rows
   * move. Returns the count per reason.
   */
  expirePending(input: {
    now: string;
    before: string;
    templatedAreas: ReadonlySet<string>;
  }): Record<Exclude<LearningStaleReason, "superseded">, number> {
    const prospectId = "json_extract(learning_proposals.scope_json, '$.prospectId')";
    return this.db
      .transaction(() => {
        const expired = this.db
          .query(`${staleUpdate("expired")} AND julianday(created_at) < julianday(?)`)
          .run(input.now, input.before).changes;
        const sequenceEnded = this.db
          .query(
            `${staleUpdate("sequence-ended")} AND kind='prospect_angle'
               AND NOT EXISTS(SELECT 1 FROM cadence_state cs
                               WHERE cs.prospect_id = ${prospectId}
                                 AND cs.status IN ('active','paused','replied'))
               AND NOT EXISTS(SELECT 1 FROM target_queue q LEFT JOIN prospects p ON p.id = ${prospectId}
                               WHERE q.status IN ('pending','approved')
                                 AND (q.prospect_id = ${prospectId}
                                      OR (NULLIF(TRIM(p.email), '') IS NOT NULL
                                          AND lower(json_extract(q.payload_json, '$.email')) = lower(TRIM(p.email)))
                                      OR (NULLIF(TRIM(p.linkedin_url), '') IS NOT NULL
                                          AND json_extract(q.payload_json, '$.linkedinUrl') = TRIM(p.linkedin_url))))`,
          )
          .run(input.now).changes;
        const template = input.templatedAreas.size
          ? this.db
              .query(
                `${staleUpdate("template")} AND kind='preference'
                   AND scope_key IN (${Array.from(input.templatedAreas, () => "?").join(",")})`,
              )
              .run(input.now, ...input.templatedAreas).changes
          : 0;
        return { expired, "sequence-ended": sequenceEnded, template };
      })
      .immediate();
  }

  /** An approved proposal the founder reverted; the caller restores `current`. */
  rollback(id: string, now: string): { view: LearningProposalView } | { error: string } {
    const existing = this.row(id);
    if (!existing) return { error: `proposal '${id}' not found` };
    const changes = this.db
      .query(
        "UPDATE learning_proposals SET status='rolled_back', rolled_back_at=? WHERE id=? AND status='approved'",
      )
      .run(now, id).changes;
    if (changes === 0) return { error: `proposal '${id}' is ${existing.status}, not approved` };
    return { view: toProposalView(this.row(id)!) };
  }

  // ---- guidance (approved writing preferences) -----------------------------

  private guidanceRows(includeInactive: boolean): GuidanceRow[] {
    return this.db
      .query<GuidanceRow, []>(
        `SELECT * FROM learning_guidance${includeInactive ? "" : " WHERE status='enabled'"} ORDER BY approved_at, rowid`,
      )
      .all();
  }

  private enabledGuidanceCount(): number {
    return (
      this.db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM learning_guidance WHERE status='enabled'",
        )
        .get()?.n ?? 0
    );
  }

  guidanceVersion(): number {
    this.db.query("INSERT OR IGNORE INTO learning_state(id) VALUES(1)").run();
    return (
      this.db
        .query<{ guidance_version: number }, []>(
          "SELECT guidance_version FROM learning_state WHERE id=1",
        )
        .get()?.guidance_version ?? 0
    );
  }

  private bumpGuidanceVersion(): void {
    this.db.query("INSERT OR IGNORE INTO learning_state(id) VALUES(1)").run();
    this.db.query("UPDATE learning_state SET guidance_version=guidance_version+1 WHERE id=1").run();
  }

  /**
   * The enabled instructions that apply to a draft on this channel and
   * stage: rows scoped to it plus rows with no scope. A filter left out
   * matches every row. At most `MAX_ENABLED_GUIDANCE`, oldest approval
   * first. `key` fingerprints the exact set a draft was written with.
   */
  guidance(filter: { channel?: LearningChannel; stage?: LearningStage } = {}): {
    version: number;
    key: string | null;
    instructions: Array<{ id: string; instruction: string }>;
  } {
    const rows = this.guidanceRows(false).filter(
      (r) =>
        (filter.channel === undefined || r.channel === null || r.channel === filter.channel) &&
        (filter.stage === undefined || r.stage === null || r.stage === filter.stage),
    );
    const instructions = rows
      .slice(0, MAX_ENABLED_GUIDANCE)
      .map((r) => ({ id: r.id, instruction: r.instruction }));
    const version = this.guidanceVersion();
    return {
      version,
      key: instructions.length
        ? learningKeyOf(`${version}:${instructions.map((i) => i.id).join(",")}`)
        : null,
      instructions,
    };
  }

  listGuidance(includeInactive = false): LearningGuidanceView[] {
    return this.guidanceRows(includeInactive).map(toGuidanceView);
  }

  getGuidance(id: string): LearningGuidanceView | null {
    const row = this.db
      .query<GuidanceRow, [string]>("SELECT * FROM learning_guidance WHERE id=?")
      .get(id);
    return row ? toGuidanceView(row) : null;
  }

  /** Approved preference → active guidance. Throws at the enabled ceiling. */
  addGuidance(input: {
    id?: string;
    instruction: string;
    source: LearningGuidanceView["source"];
    channel?: LearningChannel | null;
    stage?: LearningStage | null;
    proposalId?: string | null;
    evidence?: LearningEvidence;
    now?: string;
  }): LearningGuidanceView {
    return this.db
      .transaction(() => {
        if (this.enabledGuidanceCount() >= MAX_ENABLED_GUIDANCE)
          throw new Error(
            `Disable another preference first (${MAX_ENABLED_GUIDANCE} active maximum)`,
          );
        const id = input.id ?? randomUUID();
        const now = input.now ?? new Date().toISOString();
        this.db
          .query(
            `INSERT INTO learning_guidance(id, instruction, source, channel, stage, proposal_id, evidence_json, status, approved_at, updated_at)
             VALUES (?,?,?,?,?,?,?,'enabled',?,?)`,
          )
          .run(
            id,
            input.instruction.trim(),
            input.source,
            input.channel ?? null,
            input.stage ?? null,
            input.proposalId ?? null,
            JSON.stringify(input.evidence ?? { refs: [] }),
            now,
            now,
          );
        this.bumpGuidanceVersion();
        return this.getGuidance(id)!;
      })
      .immediate();
  }

  /** Founder toggle. Re-enabling counts against the ceiling like a new row. */
  setGuidanceEnabled(id: string, enabled: boolean, now = new Date().toISOString()): void {
    this.db
      .transaction(() => {
        const row = this.db
          .query<GuidanceRow, [string]>("SELECT * FROM learning_guidance WHERE id=?")
          .get(id);
        if (!row) throw new Error("Learned preference not found");
        if (row.status === "rolled_back")
          throw new Error("A rolled-back preference cannot be re-enabled");
        if (
          enabled &&
          row.status !== "enabled" &&
          this.enabledGuidanceCount() >= MAX_ENABLED_GUIDANCE
        )
          throw new Error(
            `Disable another preference first (${MAX_ENABLED_GUIDANCE} active maximum)`,
          );
        this.db
          .query("UPDATE learning_guidance SET status=?, updated_at=? WHERE id=?")
          .run(enabled ? "enabled" : "disabled", now, id);
        this.bumpGuidanceVersion();
      })
      .immediate();
  }

  /** Revert an approved preference: it stops applying and cannot be re-enabled. */
  rollbackGuidance(id: string, now = new Date().toISOString()): boolean {
    return this.db
      .transaction(() => {
        const changes = this.db
          .query(
            "UPDATE learning_guidance SET status='rolled_back', updated_at=? WHERE id=? AND status<>'rolled_back'",
          )
          .run(now, id).changes;
        if (changes > 0) this.bumpGuidanceVersion();
        return changes > 0;
      })
      .immediate();
  }

  /** Normalized instruction texts the founder said no to (dismissed/stale/rolled back): never re-propose them. */
  excludedPreferenceTexts(limit = 50): string[] {
    const rows = this.db
      .query<{ proposed_json: string }, [number]>(
        `SELECT proposed_json FROM learning_proposals
          WHERE kind='preference' AND status IN ('dismissed','stale')
          ORDER BY decided_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit);
    const rolled = this.db
      .query<{ instruction: string }, [number]>(
        "SELECT instruction FROM learning_guidance WHERE status IN ('rolled_back','disabled') ORDER BY updated_at DESC LIMIT ?",
      )
      .all(limit);
    const texts = rows
      .map((r) => parse<{ instruction?: unknown }>(r.proposed_json, {}).instruction)
      .filter((t): t is string => typeof t === "string")
      .concat(rolled.map((r) => r.instruction));
    return [...new Set(texts.map(normalizeLearnedText))].filter(Boolean);
  }

  /**
   * Every instruction already raised in one preference area: its proposals
   * in any status (pending, applied, dismissed, stale, rolled back), newest
   * first, and the guidance rows on the same channel and stage. A new
   * proposal that rewords one of these is not a new preference.
   */
  preferenceTextsInArea(
    area: {
      channel: LearningChannel | null;
      stage: LearningStage | null;
      basis?: LearningScope["basis"];
    },
    limit = 50,
  ): string[] {
    const scopeKey = learningScopeKey("preference", {
      ...(area.channel ? { channel: area.channel } : {}),
      ...(area.stage ? { stage: area.stage } : {}),
      ...(area.basis ? { basis: area.basis } : {}),
    });
    const proposed = this.db
      .query<{ proposed_json: string; decided_json: string | null }, [string, number]>(
        `SELECT proposed_json, decided_json FROM learning_proposals
          WHERE kind='preference' AND scope_key=? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(scopeKey, limit)
      .flatMap((r) =>
        [
          parse<{ instruction?: unknown }>(r.proposed_json, {}).instruction,
          // An edit-and-approve applied the founder's wording.
          parse<{ instruction?: unknown } | null>(r.decided_json, null)?.instruction,
        ].filter((t): t is string => typeof t === "string" && !!t.trim()),
      );
    const guidance = this.guidanceRows(true)
      .filter((g) => g.channel === area.channel && g.stage === area.stage)
      .map((g) => g.instruction);
    return [...new Set([...proposed, ...guidance])];
  }

  /**
   * When a preference area last saw a proposal or a decision: the latest
   * `created_at` or `decided_at` among its proposals, or null when none was
   * ever made. New evidence for the area is counted from here.
   */
  preferenceAreaWatermark(scopeKey: string): string | null {
    return (
      this.db
        .query<{ at: string | null }, [string]>(
          `SELECT MAX(COALESCE(decided_at, created_at)) AS at FROM learning_proposals
            WHERE kind='preference' AND scope_key=?`,
        )
        .get(scopeKey)?.at ?? null
    );
  }

  /**
   * Reviewed sends on a channel and drafting stage, closed after `since`,
   * that count as writing evidence by `draftObservationsSince`'s rule:
   * `sent`, and not a template's text. With `unattended`, drain sends
   * (`auto_sent`) count too: reply-based evidence is about who answered,
   * not about who reviewed the text.
   */
  draftEvidenceSendsSince(
    channel: string,
    stage: Extract<LearningStage, "first_touch" | "follow_up">,
    since: string,
    opts: { unattended?: boolean } = {},
  ): number {
    return (
      this.db
        .query<{ n: number }, [string, string]>(
          `SELECT COUNT(*) AS n FROM draft_versions
            WHERE outcome IN (${opts.unattended ? "'sent','auto_sent'" : "'sent'"}) AND channel=?
              AND ${stage === "first_touch" ? "step_index=0" : "step_index>0"}
              AND writer IS NOT 'template' AND julianday(closed_at) > julianday(?)`,
        )
        .get(channel, since)?.n ?? 0
    );
  }

  // ---- background job leases -----------------------------------------------

  jobState(kind: string): LearningJobState {
    this.db.query("INSERT OR IGNORE INTO learning_jobs(kind) VALUES(?)").run(kind);
    return this.db
      .query<LearningJobState, [string]>("SELECT * FROM learning_jobs WHERE kind=?")
      .get(kind)!;
  }

  /**
   * Take a job's lease, gated by an in-progress lease and a cooldown since
   * the last attempt (successful or not). Taking the lease stamps
   * `attempted_ms`, so the cooldown is spent whether or not a proposal is
   * produced — callers check their evidence floor first. Returns the token,
   * or null when another process holds the lease or the cooldown is live.
   */
  claimJob(
    kind: string,
    now: number,
    opts: { cooldownMs: number; leaseMs: number },
  ): string | null {
    const s = this.jobState(kind);
    if (s.until_ms > now) return null;
    if (s.attempted_ms && now - s.attempted_ms < opts.cooldownMs) return null;
    const token = randomUUID();
    this.db
      .query(
        `UPDATE learning_jobs SET token=?, until_ms=?, attempted_ms=?
          WHERE kind=? AND until_ms<=? AND (attempted_ms=0 OR ?-attempted_ms>=?)`,
      )
      .run(token, now + opts.leaseMs, now, kind, now, now, opts.cooldownMs);
    // Re-read: the guarded UPDATE is a no-op if another connection raced
    // this one; only re-reading tells us who actually won.
    return this.jobState(kind).token === token ? token : null;
  }

  /** Extend a live lease (a provider retry sequence) without reviving an expired one. */
  renewJob(kind: string, token: string, now: number, leaseMs: number): boolean {
    return (
      this.db
        .query("UPDATE learning_jobs SET until_ms=? WHERE kind=? AND token=? AND until_ms>?")
        .run(now + leaseMs, kind, token, now).changes > 0
    );
  }

  /** A completed run, successful or a deliberate no-op: release the lease, advance the watermark. */
  finishJob(
    kind: string,
    token: string,
    input: { watermark?: number; now?: string } = {},
  ): boolean {
    const refreshedAt = input.now ?? new Date().toISOString();
    return (
      this.db
        .query(
          `UPDATE learning_jobs SET token=NULL, until_ms=0, error=NULL, refreshed_at=?,
             watermark=COALESCE(?, watermark) WHERE kind=? AND token=?`,
        )
        .run(refreshedAt, input.watermark ?? null, kind, token).changes > 0
    );
  }

  /** A live lease clears without producing a proposal: retried after the cooldown. */
  failJob(kind: string, token: string, reason: string): void {
    this.db
      .query("UPDATE learning_jobs SET token=NULL, until_ms=0, error=? WHERE kind=? AND token=?")
      .run(reason, kind, token);
  }

  // ---- draft-derived evidence ---------------------------------------------------

  /**
   * Human-reviewed sends after `watermark` (a `draft_versions.id`), each with
   * the machine drafts the founder regenerated away from in the same slot,
   * plus the newest `contextLimit` sends at or before the watermark. The
   * older rows ride along as context (`isNew: false`) so a pattern that
   * needs five prospects can still be seen when the fifth arrives in a
   * later batch; the caller advances its watermark over the new rows only.
   * Only `sent` counts: a drain send (`auto_sent`) was never judged, and a
   * `rotate` sibling rejected the angle rather than the text, so neither is
   * writing-style evidence; nor is a template's text (`writer` 'template'):
   * the founder sent the workspace's own copy, not a style of theirs. Empty
   * when nothing is new.
   */
  draftObservationsSince(watermark: number, limit = 100, contextLimit = 100): DraftObservation[] {
    type SentRow = {
      id: number;
      play_name: string;
      prospect_key: string;
      prospect_id: number | null;
      step_index: number;
      queue_id: number | null;
      channel: string;
      subject: string;
      body: string;
      closed_at: string | null;
    };
    const fresh = this.db
      .query<SentRow, [number, number]>(
        `SELECT id, play_name, prospect_key, prospect_id, step_index, queue_id, channel, subject, body, closed_at
           FROM draft_versions WHERE outcome='sent' AND writer IS NOT 'template' AND id>?
          ORDER BY id LIMIT ?`,
      )
      .all(watermark, Math.max(1, Math.floor(limit)));
    if (fresh.length === 0) return [];
    const context = this.db
      .query<SentRow, [number, number]>(
        `SELECT id, play_name, prospect_key, prospect_id, step_index, queue_id, channel, subject, body, closed_at
           FROM draft_versions WHERE outcome='sent' AND writer IS NOT 'template' AND id<=?
          ORDER BY id DESC LIMIT ?`,
      )
      .all(watermark, Math.max(0, Math.floor(contextLimit)))
      .toReversed();
    const newIds = new Set(fresh.map((r) => r.id));
    const sent = [...context, ...fresh];
    const byQueue = this.db.query<{ id: number; subject: string; body: string }, [number, number]>(
      `SELECT id, subject, body FROM draft_versions
        WHERE queue_id=? AND id<? AND outcome='discarded' AND discard_reason='regenerate' ORDER BY id`,
    );
    const bySlot = this.db.query<
      { id: number; subject: string; body: string },
      [string, string, number, number]
    >(
      `SELECT id, subject, body FROM draft_versions
        WHERE prospect_key=? AND play_name=? AND step_index=? AND id<? AND queue_id IS NULL
          AND outcome='discarded' AND discard_reason='regenerate' ORDER BY id`,
    );
    return sent.map((row) => ({
      id: row.id,
      playName: row.play_name,
      prospectKey: row.prospect_key,
      prospectId: row.prospect_id,
      stepIndex: row.step_index,
      stage: row.step_index === 0 ? "first_touch" : "follow_up",
      channel: row.channel,
      subject: row.subject,
      body: row.body,
      rejected:
        row.queue_id != null
          ? byQueue.all(row.queue_id, row.id)
          : bySlot.all(row.prospect_key, row.play_name, row.step_index, row.id),
      closedAt: row.closed_at,
      isNew: newIds.has(row.id),
    }));
  }
}
