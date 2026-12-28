import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { LearningScope } from "@oneshot-gtm/shared-types";
import { Ledger } from "../src/ledger.ts";
import {
  MAX_ENABLED_GUIDANCE,
  learningKeyOf,
  learningScopeKey,
  normalizeLearnedText,
  templatedLinkedInAreas,
} from "../src/learning-store.ts";

// Unified learning proposals (issue #813): one store for every learned
// change that waits for founder approval, the guidance rows approved
// preferences become, and the leases of the jobs that generate proposals.

let dbPath: string;
let ledger: Ledger;

beforeEach(() => {
  dbPath = join(
    tmpdir(),
    `oneshot-gtm-learning-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`,
  );
  ledger = new Ledger(dbPath);
});

afterEach(() => {
  ledger.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }
});

const T0 = "2026-10-08T00:00:00.000Z";
const T1 = "2026-10-08T01:00:00.000Z";
const T2 = "2026-10-08T02:00:00.000Z";

const insertPreference = (instruction: string, scope: LearningScope = { channel: "email" }) =>
  ledger.learning.insert({
    kind: "preference",
    scope,
    current: null,
    proposed: { instruction, source: "edits" },
    evidence: { refs: [{ type: "reply_send", id: "s1" }] },
    evidenceSummary: "Three edited replies shortened the opener.",
    baselineKey: "",
    dedupeKey: normalizeLearnedText(instruction),
    createdAt: T0,
  });

const insertAngle = (prospectId: number, hook: string, createdAt = T0, evidenceId = "r1") =>
  ledger.learning.insert({
    kind: "prospect_angle",
    scope: { prospectId },
    current: { hook: "old hook" },
    proposed: { hook },
    evidence: { refs: [{ type: "inbox_reply", id: evidenceId }], method: "reply" },
    evidenceSummary: "They replied asking about pricing.",
    baselineKey: learningKeyOf({ hook: "old hook" }),
    dedupeKey: `${prospectId}:${learningKeyOf({ hook })}`,
    createdAt,
  });

describe("proposals", () => {
  it("insert + get + list round-trip a pending proposal with its scope and evidence", () => {
    const p = insertPreference("Open with the question, not a greeting")!;
    expect(p).toMatchObject({
      kind: "preference",
      status: "pending",
      legacy: false,
      scope: { channel: "email" },
      proposed: { instruction: "Open with the question, not a greeting", source: "edits" },
      evidence: { refs: [{ type: "reply_send", id: "s1" }] },
      decidedAt: null,
      appliedAt: null,
    });
    expect(ledger.learning.get(p.id)).toEqual(p);
    expect(ledger.learning.list({ kind: "preference", status: "pending" })).toHaveLength(1);
    expect(ledger.learning.list({ kind: "icp" })).toEqual([]);
  });

  it("refuses a second pending proposal with the same kind and dedupe key, and preserves dismissals against unchanged evidence", () => {
    const first = insertPreference("Keep it under eighty words")!;
    expect(insertPreference("Keep it under eighty words!")).toBeNull();
    expect(ledger.learning.hasPendingDuplicate("preference", "keep it under eighty words")).toBe(
      true,
    );
    ledger.learning.decide(first.id, "dismissed", T1);
    expect(insertPreference("Keep it under eighty words")).toBeNull();
    expect(insertPreference("Use fewer than eighty words")).toBeNull();
  });

  it("filters by prospect and play through the scope", () => {
    insertAngle(7, "hook A");
    insertAngle(8, "hook B");
    ledger.learning.insert({
      kind: "campaign_angle",
      scope: { playName: "show-hn" },
      current: { edge: "a // b" },
      proposed: { edge: "a // c" },
      evidence: { refs: [], counts: { offered: 12 } },
      evidenceSummary: "b never sent",
      baselineKey: learningKeyOf("a // b"),
      dedupeKey: learningKeyOf("a // c"),
      createdAt: T0,
    });
    expect(ledger.learning.list({ prospectId: 7 }).map((p) => p.scope.prospectId)).toEqual([7]);
    expect(ledger.learning.list({ playName: "show-hn" })).toHaveLength(1);
    expect(ledger.learning.list({ kind: "prospect_angle" })).toHaveLength(2);
  });

  it("decide() approves once, stores an edited value, and refuses a second decision", () => {
    const p = insertAngle(1, "new hook")!;
    const decided = ledger.learning.decide(p.id, "approved", T1, { hook: "edited hook" });
    expect("view" in decided && decided.view).toMatchObject({
      status: "approved",
      decidedAt: T1,
      decided: { hook: "edited hook" },
    });
    const again = ledger.learning.decide(p.id, "dismissed", T2);
    expect("error" in again && again.error).toContain("already approved");
    expect("error" in ledger.learning.decide("nope", "approved", T2)).toBe(true);
  });

  it("revertToPending clears the decision when applying failed", () => {
    const p = insertAngle(1, "new hook")!;
    ledger.learning.decide(p.id, "approved", T1, { hook: "x" });
    ledger.learning.markApplied(p.id, T1);
    ledger.learning.revertToPending(p.id);
    expect(ledger.learning.get(p.id)).toMatchObject({
      status: "pending",
      decidedAt: null,
      decided: null,
      appliedAt: null,
    });
  });

  it("rollback() reverts only an approved proposal", () => {
    const p = insertAngle(1, "new hook")!;
    expect("error" in ledger.learning.rollback(p.id, T1)).toBe(true);
    ledger.learning.decide(p.id, "approved", T1);
    const rolled = ledger.learning.rollback(p.id, T2);
    expect("view" in rolled && rolled.view).toMatchObject({
      status: "rolled_back",
      rolledBackAt: T2,
      current: { hook: "old hook" },
    });
  });

  it("markStale only touches pending rows in the same kind and scope", () => {
    const a = insertAngle(1, "hook A")!;
    const other = insertAngle(2, "hook C")!;
    const pref = insertPreference("Say hey")!;
    expect(
      ledger.learning.markStale(
        "prospect_angle",
        learningScopeKey("prospect_angle", { prospectId: 1 }),
        T1,
      ),
    ).toBe(1);
    expect(ledger.learning.get(a.id)).toMatchObject({ status: "stale", decidedAt: T1 });
    expect(ledger.learning.get(other.id)?.status).toBe("pending");
    expect(ledger.learning.get(pref.id)?.status).toBe("pending");
  });

  it("a retry that raced past the first duplicate check is still a no-op", () => {
    const a = insertAngle(1, "hook A")!;
    // A second connection checked before the first committed: its own check
    // under the write lock must find the first and leave it alone.
    const spy = vi.spyOn(ledger.learning, "hasPendingDuplicate").mockReturnValueOnce(false);
    expect(insertAngle(1, "hook A", T1)).toBeNull();
    spy.mockRestore();
    expect(ledger.learning.get(a.id)?.status).toBe("pending");
  });

  it("keeps one pending angle revision per prospect: a newer one replaces the one waiting", () => {
    const a = insertAngle(1, "hook A")!;
    // A refresh used to be dropped while an older revision waited.
    const b = insertAngle(1, "hook B", T1)!;
    expect(b).not.toBeNull();
    expect(ledger.learning.get(a.id)).toMatchObject({
      status: "stale",
      decidedAt: T1,
      decided: { reason: "superseded" },
    });
    expect(insertAngle(2, "hook B")).not.toBeNull();
    // The same hook again is a retry, not a newer revision: nothing moves.
    expect(insertAngle(1, "hook B", T2)).toBeNull();
    expect(ledger.learning.get(b.id)?.status).toBe("pending");
    expect(ledger.learning.list({ prospectId: 1, status: "pending" }).map((p) => p.id)).toEqual([
      b.id,
    ]);
    // Dismissed evidence still blocks, superseded or not.
    ledger.learning.decide(b.id, "dismissed", T2);
    expect(insertAngle(1, "hook C", T2)).toBeNull();
    expect(insertAngle(1, "hook C", T2, "r2")).not.toBeNull();
  });

  it("keeps one pending preference per area (channel and stage); other areas wait alongside", () => {
    const one = insertPreference("One", { channel: "email", stage: "reply" })!;
    const two = insertPreference("Two", { channel: "email", stage: "reply" })!;
    const other = insertPreference("Three", { channel: "email", stage: "first_touch" })!;
    expect(ledger.learning.get(one.id)).toMatchObject({
      status: "stale",
      decided: { reason: "superseded" },
    });
    expect(ledger.learning.get(two.id)?.status).toBe("pending");
    expect(ledger.learning.get(other.id)?.status).toBe("pending");
    // A superseded text counts as said no to, as any stale one does.
    expect(ledger.learning.excludedPreferenceTexts()).toContain("one");
    // The database holds the line too: a second pending row in the area is refused.
    expect(() =>
      ledger.learning.db
        .query(
          `INSERT INTO learning_proposals(id, kind, scope_json, scope_key, proposed_json, dedupe_key, status, created_at)
           VALUES ('raw', 'preference', '{}', ?, '{}', 'raw', 'pending', ?)`,
        )
        .run("pref:email:reply", T2),
    ).toThrow(/UNIQUE/);
  });

  it("wasJustDismissed is true only while the latest decision in scope was a dismissal of that key", () => {
    const a = insertAngle(1, "hook A")!;
    ledger.learning.decide(a.id, "dismissed", T1);
    const key = a.dedupeKey;
    expect(ledger.learning.wasJustDismissed("prospect_angle", key, "prospect:1")).toBe(true);
    expect(ledger.learning.wasJustDismissed("prospect_angle", key, "prospect:2")).toBe(false);
    expect(ledger.learning.wasJustDismissed("prospect_angle", "other", "prospect:1")).toBe(false);
    const b = insertAngle(1, "hook B", T1, "r2");
    ledger.learning.decide(b!.id, "approved", T2);
    expect(ledger.learning.wasJustDismissed("prospect_angle", key, "prospect:1")).toBe(false);
  });

  it("excludedPreferenceTexts collects dismissed proposals and disabled or rolled-back guidance", () => {
    const p = insertPreference("Never open with I hope this finds you well")!;
    ledger.learning.decide(p.id, "dismissed", T1);
    const g = ledger.learning.addGuidance({
      instruction: "Use 'Hey' not 'Hi'",
      source: "explicit",
    });
    ledger.learning.rollbackGuidance(g.id);
    expect(ledger.learning.excludedPreferenceTexts()).toEqual(
      expect.arrayContaining([
        normalizeLearnedText("Never open with I hope this finds you well"),
        normalizeLearnedText("Use 'Hey' not 'Hi'"),
      ]),
    );
  });
});

describe("guidance", () => {
  it("applies by channel and stage, unscoped rows everywhere, and fingerprints the set", () => {
    ledger.learning.addGuidance({ instruction: "Any", source: "style", now: T0 });
    ledger.learning.addGuidance({
      instruction: "Email replies only",
      source: "edits",
      channel: "email",
      stage: "reply",
      now: T1,
    });
    ledger.learning.addGuidance({
      instruction: "LinkedIn only",
      source: "explicit",
      channel: "linkedin",
      now: T2,
    });
    const emailReply = ledger.learning.guidance({ channel: "email", stage: "reply" });
    expect(emailReply.instructions.map((i) => i.instruction)).toEqual([
      "Any",
      "Email replies only",
    ]);
    expect(
      ledger.learning
        .guidance({ channel: "email", stage: "first_touch" })
        .instructions.map((i) => i.instruction),
    ).toEqual(["Any"]);
    expect(
      ledger.learning
        .guidance({ channel: "linkedin", stage: "reply" })
        .instructions.map((i) => i.instruction),
    ).toEqual(["Any", "LinkedIn only"]);
    expect(emailReply.key).toMatch(/^[0-9a-f]{12}$/);
    expect(emailReply.key).not.toBe(
      ledger.learning.guidance({ channel: "linkedin", stage: "reply" }).key,
    );
  });

  it("returns no key when nothing applies, and bumps the version on every change", () => {
    expect(ledger.learning.guidance({ channel: "email", stage: "reply" })).toEqual({
      version: 0,
      key: null,
      instructions: [],
    });
    const g = ledger.learning.addGuidance({ instruction: "Short", source: "style" });
    expect(ledger.learning.guidance().version).toBe(1);
    ledger.learning.setGuidanceEnabled(g.id, false);
    expect(ledger.learning.guidance()).toMatchObject({ version: 2, key: null, instructions: [] });
    ledger.learning.setGuidanceEnabled(g.id, true);
    expect(ledger.learning.guidance().version).toBe(3);
    expect(ledger.learning.rollbackGuidance(g.id)).toBe(true);
    expect(ledger.learning.rollbackGuidance(g.id)).toBe(false);
    expect(ledger.learning.guidance().version).toBe(4);
    expect(() => ledger.learning.setGuidanceEnabled(g.id, true)).toThrow(/rolled-back/);
    expect(ledger.learning.listGuidance()).toEqual([]);
    expect(ledger.learning.listGuidance(true)).toHaveLength(1);
  });

  it("caps enabled guidance at twelve, counting re-enables", () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_ENABLED_GUIDANCE; i++)
      ids.push(ledger.learning.addGuidance({ instruction: `Rule ${i}`, source: "style" }).id);
    expect(() => ledger.learning.addGuidance({ instruction: "One more", source: "style" })).toThrow(
      /12 active maximum/,
    );
    ledger.learning.setGuidanceEnabled(ids[0]!, false);
    const extra = ledger.learning.addGuidance({ instruction: "One more", source: "style" });
    expect(() => ledger.learning.setGuidanceEnabled(ids[0]!, true)).toThrow(/12 active maximum/);
    expect(ledger.learning.guidance().instructions).toHaveLength(MAX_ENABLED_GUIDANCE);
    expect(ledger.learning.guidance().instructions.some((i) => i.id === extra.id)).toBe(true);
  });
});

describe("job leases", () => {
  const opts = { cooldownMs: 86_400_000, leaseMs: 300_000 };

  it("grants one lease at a time and spends the cooldown from the attempt", () => {
    const token = ledger.learning.claimJob("preference", 1_000, opts)!;
    expect(token).toBeTruthy();
    expect(ledger.learning.claimJob("preference", 1_500, opts)).toBeNull();
    // Another kind is independent.
    expect(ledger.learning.claimJob("icp", 1_500, opts)).not.toBeNull();
    expect(ledger.learning.finishJob("preference", token, { watermark: 42, now: T1 })).toBe(true);
    expect(ledger.learning.jobState("preference")).toMatchObject({
      token: null,
      watermark: 42,
      refreshed_at: T1,
      error: null,
    });
    expect(ledger.learning.claimJob("preference", 1_000 + 60_000, opts)).toBeNull();
    expect(ledger.learning.claimJob("preference", 1_000 + 86_400_000, opts)).not.toBeNull();
  });

  it("renew extends only a live lease; fail records the reason and keeps the watermark", () => {
    const token = ledger.learning.claimJob("preference", 1_000, opts)!;
    expect(ledger.learning.renewJob("preference", token, 2_000, 300_000)).toBe(true);
    expect(ledger.learning.renewJob("preference", "stale", 2_000, 300_000)).toBe(false);
    expect(ledger.learning.renewJob("preference", token, 1_000 + 400_000, 300_000)).toBe(false);
    ledger.learning.failJob("preference", token, "boom");
    expect(ledger.learning.jobState("preference")).toMatchObject({
      token: null,
      error: "boom",
      watermark: 0,
    });
    expect(ledger.learning.finishJob("preference", token)).toBe(false);
  });
});

const draft = (body: string, sent = false) => ({
  subject: "Hi",
  body,
  flags: [],
  sent,
  receiptIds: [],
  dryRun: false,
});

describe("draftObservationsSince", () => {
  it("returns human sends after the watermark with their regenerated siblings, ignoring drain sends and rotations", () => {
    ledger.enqueueTarget({
      playName: "show-hn",
      payload: { title: "Ada ships" },
      dedupeKey: "a",
      source: "find:show-hn",
    });
    ledger.setQueueDraft({ id: 1, draft: draft("v1") });
    ledger.setQueueDraft({ id: 1, draft: draft("v2"), discardReason: "regenerate" });
    ledger.setQueueDraft({ id: 1, draft: draft("v3"), discardReason: "rotate" });
    ledger.setQueueDraft({ id: 1, draft: draft("v3", true), sentBy: "human" });
    // A drained row: never judged by the founder.
    ledger.enqueueTarget({
      playName: "show-hn",
      payload: { title: "Bot" },
      dedupeKey: "b",
      source: "find:show-hn",
    });
    ledger.setQueueDraft({ id: 2, draft: draft("m1") });
    ledger.setQueueDraft({ id: 2, draft: draft("m1", true), sentBy: "machine" });

    const obs = ledger.learning.draftObservationsSince(0);
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({
      playName: "show-hn",
      stepIndex: 0,
      stage: "first_touch",
      body: "v3",
      rejected: [{ body: "v1" }],
    });
    expect(obs[0]!.isNew).toBe(true);
    expect(ledger.learning.draftObservationsSince(obs[0]!.id)).toEqual([]);
    // A later send brings the earlier one along as context, flagged old.
    ledger.enqueueTarget({
      playName: "show-hn",
      payload: { title: "Later" },
      dedupeKey: "c",
      source: "find:show-hn",
    });
    ledger.setQueueDraft({ id: 3, draft: draft("l1") });
    ledger.setQueueDraft({ id: 3, draft: draft("l1", true), sentBy: "human" });
    const window = ledger.learning.draftObservationsSince(obs[0]!.id);
    expect(window.map((o) => [o.body, o.isNew])).toEqual([
      ["v3", false],
      ["l1", true],
    ]);
    expect(ledger.learning.draftObservationsSince(obs[0]!.id, 100, 0).map((o) => o.body)).toEqual([
      "l1",
    ]);
  });
});

describe("template drafts are not evidence", () => {
  it("skips a sent template's text in observations and in an area's new-send count", () => {
    const send = (key: string, body: string, writer?: "template" | "model") => {
      const id = ledger.enqueueTarget({
        playName: "luma-events",
        payload: { title: key },
        dedupeKey: key,
        source: "find:luma-events",
      })!;
      const env = { ...draft(body), ...(writer ? { writer } : {}) };
      ledger.setQueueDraft({ id, draft: env });
      ledger.setQueueDraft({ id, draft: { ...env, sent: true }, sentBy: "human" });
      return id;
    };
    const ids = [
      send("t", "Hi Ada, saw your talk.", "template"),
      send("m", "Ada, your talk on routing was sharp.", "model"),
      send("u", "An older send with no writer recorded."),
    ];
    expect(ids.map((queueId) => ledger.draftVersionsFor({ queueId })[0]!.writer)).toEqual([
      "template",
      "model",
      null,
    ]);
    expect(ledger.learning.draftObservationsSince(0).map((o) => o.body)).toEqual([
      "Ada, your talk on routing was sharp.",
      "An older send with no writer recorded.",
    ]);
    expect(ledger.learning.draftEvidenceSendsSince("email", "first_touch", T0)).toBe(2);
    expect(ledger.learning.draftEvidenceSendsSince("email", "follow_up", T0)).toBe(0);
  });
});

describe("expirePending", () => {
  const NOW = "2026-10-20T00:00:00.000Z";
  const WEEK_AGO = "2026-10-13T00:00:00.000Z";
  const RECENT = "2026-10-19T00:00:00.000Z";
  const sweep = (writer = "model") =>
    ledger.learning.expirePending({
      now: NOW,
      before: WEEK_AGO,
      templatedAreas: templatedLinkedInAreas({ linkedin: { writer } }),
    });
  const prospect = (email: string) => ledger.upsertProspect({ email, name: "Ada" });

  it("retires what waited past the cutoff as expired, once, and leaves newer rows", () => {
    const old = insertPreference("Open with the question")!;
    const fresh = ledger.learning.insert({
      kind: "icp",
      current: "a",
      proposed: "b",
      evidence: { refs: [] },
      evidenceSummary: "",
      baselineKey: "a",
      dedupeKey: "b",
      createdAt: RECENT,
    })!;
    expect(sweep()).toEqual({ expired: 1, "sequence-ended": 0, template: 0 });
    expect(ledger.learning.get(old.id)).toMatchObject({
      status: "stale",
      decidedAt: NOW,
      decided: { reason: "expired" },
    });
    expect(ledger.learning.get(fresh.id)?.status).toBe("pending");
    expect(sweep()).toEqual({ expired: 0, "sequence-ended": 0, template: 0 });
    // Retired is said no to: the text is not raised again.
    expect(ledger.learning.excludedPreferenceTexts()).toContain("open with the question");
  });

  it("retires a recent angle revision only once its prospect has nothing left to draft", () => {
    const active = prospect("active@x.dev");
    ledger.enrollCadence({ prospectId: active, playName: "p", nextDueAt: NOW });
    const replied = prospect("replied@x.dev");
    ledger.enrollCadence({ prospectId: replied, playName: "p", nextDueAt: NOW });
    ledger.setCadenceStatus({ prospectId: replied, playName: "p", status: "replied" });
    const queued = prospect("queued@x.dev");
    ledger.enqueueTarget({
      playName: "p",
      payload: { email: "Queued@x.dev" },
      dedupeKey: "queued",
      source: "find:p",
    });
    const ended = prospect("ended@x.dev");
    ledger.enrollCadence({ prospectId: ended, playName: "p", nextDueAt: NOW });
    ledger.setCadenceStatus({ prospectId: ended, playName: "p", status: "completed" });
    const angles = [active, replied, queued, ended].map(
      (id) => insertAngle(id, `hook ${id}`, RECENT)!,
    );
    expect(sweep()["sequence-ended"]).toBe(1);
    expect(angles.map((p) => ledger.learning.get(p.id)?.status)).toEqual([
      "pending",
      "pending",
      "pending",
      "stale",
    ]);
    expect(ledger.learning.get(angles[3]!.id)?.decided).toEqual({ reason: "sequence-ended" });
  });

  it("retires LinkedIn first-touch and follow-up preferences while LinkedIn copy is templates", () => {
    const at = (instruction: string, scope: LearningScope) =>
      ledger.learning.insert({
        kind: "preference",
        scope,
        current: null,
        proposed: { instruction, source: "style" },
        evidence: { refs: [] },
        evidenceSummary: "",
        baselineKey: "",
        dedupeKey: instruction,
        createdAt: RECENT,
      })!;
    const rows = [
      at("a", { channel: "linkedin", stage: "first_touch" }),
      at("b", { channel: "linkedin", stage: "follow_up" }),
      // LinkedIn replies are written by the model whatever the writer.
      at("c", { channel: "linkedin", stage: "reply" }),
      at("d", { channel: "email", stage: "first_touch" }),
    ];
    expect(sweep("model").template).toBe(0);
    // Only the last message is the model's: it reads follow-up guidance.
    expect(sweep("model-last").template).toBe(1);
    expect(rows.map((p) => ledger.learning.get(p.id)?.status)).toEqual([
      "stale",
      "pending",
      "pending",
      "pending",
    ]);
    expect(sweep("template").template).toBe(1);
    expect(rows.map((p) => ledger.learning.get(p.id)?.status)).toEqual([
      "stale",
      "stale",
      "pending",
      "pending",
    ]);
    expect(ledger.learning.get(rows[0]!.id)?.decided).toEqual({ reason: "template" });
  });
});

describe("preferenceTextsInArea", () => {
  it("collects the area's proposals in every status and its guidance, and nothing from other areas", () => {
    const scope: LearningScope = { channel: "email", stage: "reply" };
    const dismissed = insertPreference("Open with the question", scope)!;
    ledger.learning.decide(dismissed.id, "dismissed", T1);
    const edited = ledger.learning.insert({
      kind: "preference",
      scope,
      current: null,
      proposed: { instruction: "Sign off with a first name", source: "edits" },
      evidence: { refs: [{ type: "reply_send", id: "s2" }] },
      evidenceSummary: "",
      baselineKey: "",
      dedupeKey: "sign off",
      createdAt: T1,
    })!;
    ledger.learning.decide(edited.id, "approved", T2, { instruction: "Sign off with Avery" });
    ledger.learning.addGuidance({
      instruction: "Keep replies short",
      source: "edits",
      channel: "email",
      stage: "reply",
    });
    insertPreference("Elsewhere", { channel: "email", stage: "first_touch" });
    expect(
      ledger.learning.preferenceTextsInArea({ channel: "email", stage: "reply" }).toSorted(),
    ).toEqual(
      [
        "Keep replies short",
        "Open with the question",
        "Sign off with Avery",
        "Sign off with a first name",
      ].toSorted(),
    );
    expect(ledger.learning.preferenceAreaWatermark("pref:email:reply")).toBe(T2);
    expect(ledger.learning.preferenceAreaWatermark("pref:linkedin:reply")).toBeNull();
  });
});
